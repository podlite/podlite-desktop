import { describe, it, expect, vi, afterEach } from 'vitest'
import { createTauriPlatform, loadVideoByRanges, startTauriPlatform, TauriApi, webKitGtkOf } from './tauri'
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
    convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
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
    ['writeBinaryFile', (p: any) => p.writeBinaryFile('/a', new Uint8Array())],
    ['makeDir', (p: any) => p.makeDir('/a')],
  ])('%s is refused with a message naming it', async (name, call) => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    await expect(call(platform)).rejects.toThrow(`${name}: not in the Tauri shell yet`)
  })

  it('reading a file and a folder go to the shell commands', async () => {
    const entries = [{ name: 'a.podlite', isDirectory: false, isFile: true }]
    const t = fakeTauri({ read_text: '=para x', list_dir: entries, exists: true })
    const platform = createTauriPlatform(t.api, start)
    expect(await platform.readTextFile('/n/a.podlite')).toBe('=para x')
    expect(t.api.invoke).toHaveBeenCalledWith('read_text', { path: '/n/a.podlite' })
    expect(await platform.listDir('/n')).toEqual(entries)
    expect(t.api.invoke).toHaveBeenCalledWith('list_dir', { path: '/n' })
    expect(await platform.exists('/n/a.podlite')).toBe(true)
    await expect(createTauriPlatform(fakeTauri().api, start).readTextFile('/x')).rejects.toThrow('no read_text')
  })

  it('a watch waits until the change channel is heard, then asks the shell', async () => {
    const t = fakeTauri({ watch_includes: null })
    const platform = createTauriPlatform(t.api, start)
    platform.on('include-target-changed', () => {})
    let done = false
    const watching = platform.watchIncludes(1, [{ path: '/n', recursive: true }]).then(() => (done = true))
    await Promise.resolve()
    await Promise.resolve()
    expect(t.api.invoke).not.toHaveBeenCalledWith('watch_includes', expect.anything())
    expect(done).toBe(false)
    await t.answerListens()
    await watching
    expect(t.api.invoke).toHaveBeenCalledWith('watch_includes', {
      generation: 1,
      roots: [{ path: '/n', recursive: true }],
    })
  })

  // a Tauri whose take_files waits until the test answers it
  const heldFiles = () => {
    const t = fakeTauri()
    const asks: Array<(files: unknown[]) => void> = []
    t.api.invoke = vi.fn((command: string) =>
      command === 'take_files'
        ? new Promise(resolve => asks.push(resolve))
        : command === 'page_ready'
        ? Promise.resolve(undefined)
        : Promise.reject(new Error(`no ${command}`)),
    ) as TauriApi['invoke']
    return { ...t, asks }
  }
  const flush = async () => {
    for (let round = 0; round < 10; round++) await Promise.resolve()
  }
  const doc = { content: '=para x', filePath: '/n/a.podlite', fileType: 'podlite' }

  it('no take on subscribing: the first take comes once every subscription is confirmed and the shell was told', async () => {
    const t = heldFiles()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    platform.on('quit-requested', vi.fn())
    await flush()
    expect(t.asks).toHaveLength(0)
    const ready = platform.pageReady()
    await flush()
    expect(t.api.invoke).not.toHaveBeenCalledWith('page_ready')
    await t.answerListens()
    await flush()
    await t.answerListens()
    await ready
    expect(t.api.invoke).toHaveBeenCalledWith('page_ready')
    expect(t.asks).toHaveLength(1)
    t.asks[0]([doc])
    await flush()
    expect(listener.mock.calls).toEqual([[{}, doc]])
  })

  it('the shell telling that more came brings a take; takes go one at a time', async () => {
    const t = heldFiles()
    const platform = createTauriPlatform(t.api, start)
    const listener = vi.fn()
    platform.on('file', listener)
    const ready = platform.pageReady()
    await t.answerListens()
    await flush()
    await t.answerListens()
    await ready
    t.handlers.get('files-available')({ payload: {} })
    platform.retakeFiles()
    await flush()
    expect(t.asks).toHaveLength(1)
    t.asks[0]([])
    await flush()
    expect(t.asks).toHaveLength(2)
    t.asks[1]([doc])
    await flush()
    expect(t.asks).toHaveLength(3)
    t.asks[2]([doc])
    await flush()
    // the same offer twice: the window passes over the one it has answered
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('the page cannot say it listens when a subscription or the shell refuses', async () => {
    const t = fakeTauri()
    t.api.listen = vi.fn(() => Promise.reject(new Error('no'))) as TauriApi['listen']
    const refusedListen = createTauriPlatform(t.api, start)
    refusedListen.on('quit-requested', vi.fn())
    await expect(refusedListen.pageReady()).rejects.toThrow('quit-requested')
    const u = fakeTauri()
    const refusedReady = createTauriPlatform(u.api, start)
    const ready = refusedReady.pageReady()
    await flush()
    await u.answerListens()
    await expect(ready).rejects.toThrow('no page_ready')
  })

  it('takes asked for while a retry waits make no second retry, and the message comes once', async () => {
    vi.useFakeTimers()
    try {
      const t = fakeTauri()
      t.api.invoke = vi.fn((command: string) =>
        command === 'take_files' ? Promise.reject(new Error('lost')) : Promise.resolve(undefined),
      ) as TauriApi['invoke']
      const platform = createTauriPlatform(t.api, start)
      const ready = platform.pageReady()
      await flush()
      await t.answerListens()
      await ready
      await flush()
      platform.retakeFiles()
      platform.retakeFiles()
      await flush()
      await vi.advanceTimersByTimeAsync(60000)
      await flush()
      const takes = (t.api.invoke as any).mock.calls.filter((c: unknown[]) => c[0] === 'take_files').length
      const messages = (t.api.invoke as any).mock.calls.filter((c: unknown[]) => c[0] === 'show_message_box').length
      // the first take and the two asked for fail, and at most one retry waits at a time
      expect(takes).toBeLessThanOrEqual(5)
      expect(messages).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a take that fails is tried again on its own; constant failure stops after three tries and tells the window', async () => {
    vi.useFakeTimers()
    try {
      let fail = 1
      const t = fakeTauri()
      const listener = vi.fn()
      t.api.invoke = vi.fn((command: string) => {
        if (command === 'take_files') return fail-- > 0 ? Promise.reject(new Error('lost')) : Promise.resolve([doc])
        return Promise.resolve(undefined)
      }) as TauriApi['invoke']
      const platform = createTauriPlatform(t.api, start)
      platform.on('file', listener)
      const ready = platform.pageReady()
      await t.answerListens()
      await flush()
      await t.answerListens()
      await ready
      await flush()
      expect(listener).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000)
      await flush()
      expect(listener.mock.calls).toEqual([[{}, doc]])
      // constant failure: three tries more, then the message
      fail = 100
      platform.retakeFiles()
      await flush()
      await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000)
      await flush()
      const takes = (t.api.invoke as any).mock.calls.filter((c: unknown[]) => c[0] === 'take_files')
      expect(takes).toHaveLength(2 + 4)
      const messages = (t.api.invoke as any).mock.calls.filter((c: unknown[]) => c[0] === 'show_message_box')
      expect(messages).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a save and the taking of a document go to the shell commands and answer what they answer', async () => {
    const t = fakeTauri({
      save_file: { status: 'saved', filePath: '/n/a.podlite', generation: 2, version: 1 },
      document_opened: { generation: 3, version: 0 },
    })
    const platform = createTauriPlatform(t.api, start)
    const request = { content: 'x', filePath: '/n/a.podlite', saveAs: false, generation: 2 }
    expect(await platform.saveFile(request)).toEqual({
      status: 'saved',
      filePath: '/n/a.podlite',
      generation: 2,
      version: 1,
    })
    expect(t.api.invoke).toHaveBeenCalledWith('save_file', request)
    expect(await platform.documentOpened(7)).toEqual({ generation: 3, version: 0 })
    expect(t.api.invoke).toHaveBeenCalledWith('document_opened', { offerId: 7 })
  })

  it('the taking of a document waits until changes on disk are heard', async () => {
    const t = fakeTauri({ document_opened: { generation: 1, version: 0 } })
    const platform = createTauriPlatform(t.api, start)
    platform.on('file-changed-on-disk', () => {})
    let done = false
    const taking = platform.documentOpened(1).then(() => (done = true))
    await Promise.resolve()
    await Promise.resolve()
    expect(t.api.invoke).not.toHaveBeenCalledWith('document_opened', expect.anything())
    expect(done).toBe(false)
    await t.answerListens()
    await taking
    expect(t.api.invoke).toHaveBeenCalledWith('document_opened', { offerId: 1 })
  })

  it('a question and a save dialog go to the shell; a shell that cannot show them answers cancel', async () => {
    const t = fakeTauri({
      show_message_box: { response: 1 },
      show_save_dialog: { canceled: false, filePath: '/n/x.html' },
    })
    const platform = createTauriPlatform(t.api, start)
    const options = { message: 'm', buttons: ['Reload', 'Keep mine'], defaultId: 1, cancelId: 1 }
    expect(await platform.showMessageBox(options)).toEqual({ response: 1 })
    expect(t.api.invoke).toHaveBeenCalledWith('show_message_box', { options })
    expect(await platform.showSaveDialog({ title: 'Export' })).toEqual({ canceled: false, filePath: '/n/x.html' })
    const none = createTauriPlatform(fakeTauri().api, start)
    expect(await none.showMessageBox({ message: 'm', buttons: ['Save', 'Discard', 'Cancel'], cancelId: 2 })).toEqual({
      response: 2,
    })
    expect(await none.showSaveDialog({})).toEqual({ canceled: true })
  })

  it('a declined offer and a session snapshot go to the shell commands', async () => {
    const t = fakeTauri({ document_declined: null, session_state: true })
    const platform = createTauriPlatform(t.api, start)
    platform.documentDeclined(4)
    platform.sessionState({ generation: 2, seq: 7, editorState: { cursorOffset: 3 } })
    expect(t.api.invoke).toHaveBeenCalledWith('document_declined', { offerId: 4 })
    expect(t.api.invoke).toHaveBeenCalledWith('session_state', {
      generation: 2,
      seq: 7,
      editorState: { cursorOffset: 3 },
    })
  })

  it('a watch the shell refuses is rejected', async () => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    await expect(platform.watchIncludes(2, [])).rejects.toThrow('no watch_includes')
  })

  it('a video address keeps its raw path: nothing is URI-decoded before the asset protocol', () => {
    const t = fakeTauri()
    const seen: string[] = []
    const platform = createTauriPlatform(
      { ...t.api, convertFileSrc: (p: string) => (seen.push(p), `asset:${p}`) },
      start,
    )
    expect(platform.mediaUrl('file:///n/a b é 100% x%20y.mp4')).toBe('asset:/n/a b é 100% x%20y.mp4')
    expect(seen).toEqual(['/n/a b é 100% x%20y.mp4'])
    expect(platform.mediaUrl('https://x.org/a.mp4')).toBe('https://x.org/a.mp4')
    // a Windows path too, with a drive or a share
    expect(platform.mediaUrl('file://C:\\n\\a b #1 x%20y.mp4')).toBe('asset:C:\\n\\a b #1 x%20y.mp4')
    expect(platform.mediaUrl('file://\\\\server\\share\\v.mp4')).toBe('asset:\\\\server\\share\\v.mp4')
  })

  it('the exports go to the shell commands: the HTML text to write_export, the PDF page and its path to export_pdf', async () => {
    const t = fakeTauri({ write_export: null, export_pdf: null })
    const platform = createTauriPlatform(t.api, start)
    await platform.writeTextFile('/out/a.html', '<p>x</p>')
    expect(t.api.invoke).toHaveBeenCalledWith('write_export', { path: '/out/a.html', text: '<p>x</p>' })
    await platform.exportPdf('<p>x</p>', '/out/a.pdf')
    expect(t.api.invoke).toHaveBeenCalledWith('export_pdf', { html: '<p>x</p>', path: '/out/a.pdf' })
  })

  it('a picture is saved and found in media through the shell commands, its bytes as a list', async () => {
    const t = fakeTauri({ save_media: 'p-2.png', find_in_media: null })
    const platform = createTauriPlatform(t.api, start)
    expect(await platform.saveMedia('/n/media', 'p.png', new Uint8Array([7, 8]))).toBe('p-2.png')
    expect(t.api.invoke).toHaveBeenCalledWith('save_media', { dir: '/n/media', name: 'p.png', bytes: [7, 8] })
    expect(await platform.findInMedia('/n/media', 'p.png', new Uint8Array([7]))).toBeNull()
  })

  it('the answers that need no shell', async () => {
    const platform = createTauriPlatform(fakeTauri().api, start)
    expect(platform.homeDir()).toBe('/home/user')
    expect(platform.cwd()).toBe('/work')
    expect(platform.driveCwd('C:')).toBeUndefined()
    expect(await platform.showSaveDialog({})).toEqual({ canceled: true })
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

// A local video read by bounded range requests into a Blob (plan D-87, R3): a shell of our own answers the ranges
describe('a video read by ranges', () => {
  const R = 1024000
  afterEach(() => vi.unstubAllGlobals())
  type Answer = { status?: number; range?: string | null; body?: number; type?: string }
  // the file: size bytes, each byte its offset modulo 251; answer(i, asked) may change what the i-th request gets
  const shell = (size: number, answer: (i: number, from: number, to: number) => Answer = () => ({})) => {
    const asked: { url: string; range: string }[] = []
    const fetch = vi.fn(async (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
      if (init.signal.aborted) throw new DOMException('aborted', 'AbortError')
      const range = init.headers.Range
      asked.push({ url, range })
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range)!.map(Number)
      const end = Math.min(b, size - 1)
      const o = answer(asked.length - 1, a, end)
      const length = o.body ?? end - a + 1
      const bytes = Uint8Array.from({ length }, (_, k) => (a + k) % 251)
      return {
        status: o.status ?? 206,
        headers: new Headers({
          ...(o.range === null ? {} : { 'content-range': o.range ?? `bytes ${a}-${end}/${size}` }),
          'content-type': o.type ?? 'video/mp4',
        }),
        blob: async () => new Blob([bytes]),
      }
    })
    vi.stubGlobal('fetch', fetch)
    return { fetch, asked }
  }
  const api = { convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}` }
  const run = (admit = (_: number) => true, signal = new AbortController().signal) =>
    loadVideoByRanges(api)('file:///n/big film.mp4', { signal, admit })

  it('asks the asset address part after part, bounded, and puts the parts together in order', async () => {
    const size = 2 * R + 5
    const { asked } = shell(size)
    const admit = vi.fn(() => true)
    const blob = await run(admit)
    expect(asked.map(a => a.url)).toEqual(Array(3).fill('asset://localhost/%2Fn%2Fbig%20film.mp4'))
    expect(asked.map(a => a.range)).toEqual([
      `bytes=0-${R - 1}`,
      `bytes=${R}-${2 * R - 1}`,
      `bytes=${2 * R}-${3 * R - 1}`,
    ])
    expect(admit).toHaveBeenCalledWith(size)
    expect(blob!.size).toBe(size)
    expect(blob!.type).toBe('video/mp4')
    // jsdom's Blob has no arrayBuffer
    const buffer = await new Promise<ArrayBuffer>(resolve => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.readAsArrayBuffer(blob!)
    })
    const bytes = new Uint8Array(buffer)
    expect([bytes[0], bytes[R], bytes[size - 1]]).toEqual([0, R % 251, (size - 1) % 251])
  })

  it('admit hears the size before any body is read; refused, nothing more is asked', async () => {
    const { asked } = shell(3 * R)
    let bodies = 0
    const realFetch = globalThis.fetch as ReturnType<typeof vi.fn>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (...args: Parameters<typeof fetch>) => {
        const r = await realFetch(...args)
        return { ...r, blob: () => (bodies++, r.blob()) }
      }),
    )
    expect(await run(() => false)).toBeNull()
    expect(asked).toHaveLength(1)
    expect(bodies).toBe(0)
  })

  it('a refusal or a missing file of the shell is null, however good its headers look; nothing else is read', async () => {
    for (const status of [403, 404, 200]) {
      const { asked } = shell(10, () => ({ status }))
      expect(await run()).toBeNull()
      expect(asked).toHaveLength(1)
    }
  })

  it('a Content-Range outside the asked part, impossible, or of another size is null, even with a body of its length', async () => {
    const bad: Answer[] = [
      { range: null },
      { range: `bytes 1-${R}/${3 * R}` },
      { range: `bytes 0-${R}/${3 * R}`, body: R + 1 },
      { range: 'bytes 0-1023/1', body: 1024 },
      { range: 'bytes 5-4/10', body: 0 },
      { range: 'bytes 0-9/99999999999999999999', body: 10 },
    ]
    for (const o of bad) {
      shell(3 * R, i => (i === 0 ? o : {}))
      const admit = vi.fn(() => true)
      expect(await run(admit)).toBeNull()
      // nothing impossible is admitted: the reservation never stands for bytes it does not cover
      expect(admit).not.toHaveBeenCalled()
    }
    // a body shorter than its Content-Range
    shell(3 * R, i => (i === 0 ? { body: 7 } : {}))
    expect(await run()).toBeNull()
    // parts of the wrong length that add up to the right size
    shell(2 * R, (i, from, to) => (i === 0 ? { body: R - 1 } : { body: R + 1, range: `bytes ${from}-${to}/${2 * R}` }))
    expect(await run()).toBeNull()
    // an empty part that would ask for the same bytes again and again
    let asks = 0
    shell(3 * R, (i, from) => {
      if (++asks > 5) throw new Error('asked again and again')
      return i === 1 ? { range: `bytes ${from}-${from - 1}/${3 * R}`, body: 0 } : {}
    })
    expect(await run()).toBeNull()
    expect(asks).toBe(2)
    // the size changes between parts
    shell(3 * R, (i, from, to) => (i === 1 ? { range: `bytes ${from}-${to}/${3 * R + 1}` } : {}))
    expect(await run()).toBeNull()
  })

  it('cancelled before the first answer or between parts: null, and nothing asked after it', async () => {
    const before = new AbortController()
    before.abort()
    const one = shell(3 * R)
    expect(await run(undefined, before.signal)).toBeNull()
    expect(one.asked).toHaveLength(0)
    const during = new AbortController()
    const two = shell(3 * R, i => (i === 0 && during.abort(), {}))
    expect(await run(undefined, during.signal)).toBeNull()
    expect(two.asked).toHaveLength(1)
  })

  it('only the Linux engine gets the loader; the video address stays synchronous everywhere', () => {
    expect(webKitGtkOf('Mozilla/5.0 (X11; Ubuntu; Linux aarch64) AppleWebKit/605.1.15 (KHTML, like Gecko)')).toBe(true)
    expect(webKitGtkOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe(false)
    expect(webKitGtkOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0')).toBe(false)
    const t = fakeTauri()
    const linux = createTauriPlatform(t.api, { ...start, webKitGtk: true })
    expect(typeof linux.loadVideo).toBe('function')
    expect(linux.mediaUrl('file:///n/a.mp4')).toBe(t.api.convertFileSrc('/n/a.mp4'))
    expect(createTauriPlatform(t.api, start).loadVideo).toBeUndefined()
    // the clipboard's picture, read by the shell, for the same engine only
    expect(createTauriPlatform(t.api, start).readClipboardImage).toBeUndefined()
  })

  it('the Linux engine reads a pasted picture through the shell command; a refusal is no picture', async () => {
    const t = fakeTauri({ read_clipboard_image: 'data:image/png;base64,AA' })
    const linux = createTauriPlatform(t.api, { ...start, webKitGtk: true })
    expect(await linux.readClipboardImage!()).toBe('data:image/png;base64,AA')
    expect(t.api.invoke).toHaveBeenCalledWith('read_clipboard_image')
    const failing = createTauriPlatform(
      {
        ...t.api,
        invoke: vi.fn(async () => {
          throw new Error('no')
        }) as any,
      },
      { ...start, webKitGtk: true },
    )
    expect(await failing.readClipboardImage!()).toBeNull()
  })

  it('start sets the loader from the user agent', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get')
    agent.mockReturnValue('Mozilla/5.0 (X11; Ubuntu; Linux aarch64) AppleWebKit/605.1.15')
    await startTauriPlatform(fakeTauri({ home_dir: '/h', cwd: '/c' }).api)
    expect(typeof getPlatform().loadVideo).toBe('function')
    agent.mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')
    await startTauriPlatform(fakeTauri({ home_dir: '/h', cwd: '/c' }).api)
    expect(getPlatform().loadVideo).toBeUndefined()
    agent.mockRestore()
  })
})
