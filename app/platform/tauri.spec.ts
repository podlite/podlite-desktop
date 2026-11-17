import { describe, it, expect, vi } from 'vitest'
import { createTauriPlatform, startTauriPlatform, TauriApi } from './tauri'
import { getPlatform } from '../renderer/platform'

// a Tauri that answers listen when the test says so
const fakeTauri = (answers: Record<string, unknown> = {}) => {
  // the handlers that are subscribed now, by event; each unlisten removes its own handler only
  const subscribed = new Map<string, Set<(event: { payload: unknown }) => void>>()
  const handlers = {
    get: (event: string) => (payload: { payload: unknown }) => subscribed.get(event)?.forEach(h => h(payload)),
    has: (event: string) => (subscribed.get(event)?.size ?? 0) > 0,
  }
  const unlistened: string[] = []
  const pending: Array<() => void> = []
  const api: TauriApi = {
    invoke: vi.fn((command: string) =>
      command in answers ? Promise.resolve(answers[command]) : Promise.reject(new Error(`no ${command}`)),
    ) as TauriApi['invoke'],
    listen: vi.fn(
      (event: string, handler: (e: { payload: unknown }) => void) =>
        new Promise<() => void>(resolve =>
          pending.push(() => {
            if (!subscribed.has(event)) subscribed.set(event, new Set())
            subscribed.get(event)!.add(handler)
            resolve(() => {
              subscribed.get(event)?.delete(handler)
              unlistened.push(event)
            })
          }),
        ),
    ) as TauriApi['listen'],
  }
  const answerListens = async () => {
    pending.splice(0).forEach(answer => answer())
    await Promise.resolve()
    await Promise.resolve()
  }
  return { api, handlers, unlistened, answerListens }
}
const start = { homeDir: '/home/user', cwd: '/work', pathKind: 'posix' as const }

describe('the Tauri platform layer', () => {
  it('a shell event reaches the listener as an event object and its payload', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    await t.answerListens()
    t.handlers.get('file')!({ payload: { content: 'text' } })
    expect(listener).toHaveBeenCalledWith({}, { content: 'text' })
    // the interface checks the event object with Object.hasOwnProperty, which throws on undefined
    expect(() => Object.hasOwnProperty.call(listener.mock.calls[0][0], 'preventDefault')).not.toThrow()
  })

  it('off after listen has answered removes the subscription', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    await t.answerListens()
    platform.off('file', listener)
    expect(t.unlistened).toEqual(['file'])
  })

  it('off before listen has answered removes it as soon as it answers', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    platform.off('file', listener)
    expect(t.unlistened).toEqual([])
    await t.answerListens()
    expect(t.unlistened).toEqual(['file'])
    expect(t.handlers.has('file')).toBe(false)
  })

  it('the same listener on again after off gets a new subscription', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    platform.off('file', listener)
    platform.on('file', listener)
    await t.answerListens()
    t.handlers.get('file')!({ payload: 1 })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('one listener on two channels: off of one leaves the other', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('first', listener)
    platform.on('second', listener)
    await t.answerListens()
    platform.off('first', listener)
    expect(t.unlistened).toEqual(['first'])
    t.handlers.get('second')!({ payload: 2 })
    t.handlers.get('first')!({ payload: 1 })
    expect(listener.mock.calls.map(c => c[1])).toEqual([2])
  })

  it('the same listener added twice on one channel takes two offs, as with an event emitter', async () => {
    const t = fakeTauri()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('same', listener)
    platform.on('same', listener)
    await t.answerListens()
    platform.off('same', listener)
    t.handlers.get('same')!({ payload: 'once' })
    expect(listener).toHaveBeenCalledTimes(1)
    platform.off('same', listener)
    t.handlers.get('same')!({ payload: 'never' })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(t.unlistened).toEqual(['same', 'same'])
  })

  // what each call does while the shell cannot do it yet
  it.each([
    ['readTextFile', 'throws', (p: any) => p.readTextFile('/a')],
    ['writeTextFile', 'throws', (p: any) => p.writeTextFile('/a', 'x')],
    ['writeBinaryFile', 'throws', (p: any) => p.writeBinaryFile('/a', new Uint8Array())],
    ['modifiedTime', 'throws', (p: any) => p.modifiedTime('/a')],
    ['makeDir', 'throws', (p: any) => p.makeDir('/a')],
  ])('%s %s with a message naming it', (name, _kind, call) => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    expect(() => call(platform)).toThrow(`${name}: not in the Tauri shell yet`)
  })

  it('the answers that need no shell', async () => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    expect(platform.exists('/a')).toBe(false)
    expect(platform.listDir('/a')).toEqual([])
    expect(platform.homeDir()).toBe('/home/user')
    expect(platform.cwd()).toBe('/work')
    expect(platform.driveCwd('C:')).toBeUndefined()
    expect(await platform.showSaveDialog({})).toEqual({ canceled: true })
    await expect(platform.htmlToPdf('<p>', {} as any)).rejects.toThrow('htmlToPdf: not in the Tauri shell yet')
  })

  it('a question is answered as cancelled: the cancel button, else the last one', async () => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    expect(
      await platform.showMessageBox({ message: 'm', buttons: ['Save', 'Discard', 'Cancel'], cancelId: 2 }),
    ).toEqual({
      response: 2,
    })
    expect(await platform.showMessageBox({ message: 'm', buttons: ['OK'] })).toEqual({ response: 0 })
  })

  it('a call the shell refuses never throws and never leaves an unhandled rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const platform = createTauriPlatform(fakeTauri().api, start)
      expect(() => platform.openUrl('https://example.org')).not.toThrow()
      expect(() => platform.setWindowTitle('t')).not.toThrow()
      expect(() => platform.saveFile({ content: 'x', filePath: '/a' })).not.toThrow()
      expect(await platform.readMediaAsDataUrl('/a.png')).toBeNull()
      await Promise.resolve()
    } finally {
      warn.mockRestore()
    }
  })

  it('the title and a picture go to the shell commands', async () => {
    const t = fakeTauri({ set_title: null, read_media_as_data_url: 'data:image/png;base64,AA' })
    const platform = createTauriPlatform(t.api, start)
    platform.setWindowTitle('doc *')
    expect(t.api.invoke).toHaveBeenCalledWith('set_title', { title: 'doc *' })
    expect(await platform.readMediaAsDataUrl('/a.png')).toBe('data:image/png;base64,AA')
  })

  it('start asks the shell for the home and working directories, then sets the platform', async () => {
    const t = fakeTauri({ home_dir: '/Users/me', cwd: '/Users/me/docs' })
    await startTauriPlatform(t.api)
    expect(getPlatform().homeDir()).toBe('/Users/me')
    expect(getPlatform().cwd()).toBe('/Users/me/docs')
  })
})
