// block ids are random, and they would land in what is compared below
vi.mock('nanoid', () => ({ nanoid: () => 'id' }))

import React from 'react'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'
import { Platform, ShellListener } from '../../platform/types'

// jsdom measures nothing; the editor only asks to be told of size changes
;(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// nor does it lay out text: the editor measures a range and finds no box
Range.prototype.getClientRects ??= () => ([] as unknown) as DOMRectList
Range.prototype.getBoundingClientRect ??= () => new DOMRect()

// the whole window with a shell whose include reads wait until the test answers them
const mountWindow = async (overrides: Partial<Platform> = {}) => {
  const listeners = new Map<string, Set<ShellListener<any>>>()
  const reads = new Map<string, (text: string) => void>()
  const platform = fakePlatform({
    on: vi.fn((channel: string, listener: ShellListener<any>) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel)!.add(listener)
    }),
    off: vi.fn((channel: string, listener: ShellListener<any>) => {
      listeners.get(channel)?.delete(listener)
    }),
    readTextFile: vi.fn(
      (path: string) => new Promise<string>(resolve => reads.set(path, resolve)),
    ),
    ...overrides,
  })
  setPlatform(platform)
  const { default: App } = await import('./App')
  const root = document.body.appendChild(document.createElement('div'))
  await act(async () => {
    ReactDOM.render(<App />, root)
  })
  const send = async (channel: string, payload?: unknown) =>
    act(async () => {
      listeners.get(channel)?.forEach(listener => listener({}, payload))
    })
  const preview = () => root.querySelector('.content')?.textContent ?? ''
  const unmount = () => {
    ReactDOM.unmountComponentAtNode(root)
    root.remove()
  }
  return { platform, reads, send, preview, unmount }
}

// lets the promises and the React work they start run; counts rounds, not time
const settle = () =>
  act(async () => {
    for (let round = 0; round < 20; round++) await Promise.resolve()
  })

describe('the window preview and included files', () => {
  it('waits for an include without calling it missing, and draws it when the shell answers', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', {
        content: '=para before\n\n=include file:./part.podlite\n\n=para after\n',
        filePath: '/notes/main.podlite',
        fileType: 'podlite',
      })
      await w.send('view-preview-toggle', {})
      await settle()
      expect(w.platform.readTextFile).toHaveBeenCalledWith('/notes/part.podlite')
      expect(w.preview()).toContain('before')
      expect(w.preview()).not.toContain('not resolved')
      expect(w.preview()).not.toContain('included text')
      // nothing else happens in the window: only the answer can draw the preview again
      w.reads.get('/notes/part.podlite')!('=para included text')
      await settle()
      expect(w.preview()).toContain('included text')
      expect(w.preview()).toContain('after')
    } finally {
      w.unmount()
    }
  })

  it('draws a changed include again after the shell says it changed', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', {
        content: '=include file:./part.podlite\n',
        filePath: '/notes/main.podlite',
        fileType: 'podlite',
      })
      await w.send('view-preview-toggle', {})
      await settle()
      w.reads.get('/notes/part.podlite')!('=para first text')
      await settle()
      expect(w.preview()).toContain('first text')
      await w.send('include-target-changed', { absPaths: ['/notes/part.podlite'] })
      await settle()
      w.reads.get('/notes/part.podlite')!('=para second text')
      await settle()
      expect(w.preview()).toContain('second text')
      expect(w.preview()).not.toContain('first text')
    } finally {
      w.unmount()
    }
  })
})

// lets timers and the React work they start run, a bounded number of times: the bound counts work, not time
const drain = async (done: () => boolean) => {
  for (let round = 0; round < 200 && !done(); round++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

describe('the window export', () => {
  it.each([
    ['exportHtml', 'Error writing HTML:'],
    ['exportPdf', 'Error writing PDF:'],
  ])('%s takes a refused write: the error is reported, nothing is left unhandled', async (channel, report) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const w = await mountWindow({
      showSaveDialog: vi.fn(() => Promise.resolve({ canceled: false, filePath: '/out/doc' })),
      htmlToPdf: vi.fn(() => Promise.resolve(new Uint8Array([1]))),
      writeTextFile: vi.fn(() => Promise.reject(new Error('EACCES'))),
      writeBinaryFile: vi.fn(() => Promise.reject(new Error('EACCES'))),
    })
    try {
      await w.send(channel, {})
      await drain(() => error.mock.calls.some(c => c[0] === report))
      expect(error).toHaveBeenCalledWith(report, expect.objectContaining({ message: 'EACCES' }))
    } finally {
      w.unmount()
      error.mockRestore()
    }
  })
})
