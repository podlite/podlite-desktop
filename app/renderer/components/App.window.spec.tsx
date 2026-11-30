// block ids are random, and they would land in what is compared below
vi.mock('nanoid', () => ({ nanoid: () => 'id' }))

import React from 'react'
import { pathToFileURL } from 'node:url'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'
import { Platform, ShellListener } from '../../platform/types'
import { EditorView } from '@codemirror/view'

// jsdom measures nothing; the editor only asks to be told of size changes
;(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// nor does it lay out text: the editor measures a range and finds no box
Range.prototype.getClientRects ??= () => ([] as unknown) as DOMRectList
Range.prototype.getBoundingClientRect ??= () => new DOMRect()
// nor scroll: the editor scrolls its preview from a timer that can fire after a test on a slow machine
Element.prototype.scrollTo ??= () => {}

// the app is loaded while the file is collected: its first load through Vite takes as long as the machine makes it,
// and inside a test it would count against that test's limit
const { default: App } = await import('./App')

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
  // the editor's own document, as CodeMirror holds it
  const view = () => EditorView.findFromDOM(root.querySelector('.cm-editor') as HTMLElement)!
  const editorText = () => view().state.doc.toString()
  // a key typed by the user: a change of the editor's document, as typing makes it
  const type = async (more: string) => {
    await act(async () => {
      view().dispatch({ changes: { from: view().state.doc.length, insert: more }, userEvent: 'input.type' })
    })
    await settle()
  }
  return { platform, reads, send, preview, unmount, editorText, type }
}

// lets the promises and the React work they start run, and the editor's next frame, in which it reports a change;
// counts rounds and frames, not time
const settle = () =>
  act(async () => {
    for (let round = 0; round < 20; round++) await Promise.resolve()
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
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
  const chosen = (filePath = '/out/doc.pdf') => vi.fn(() => Promise.resolve({ canceled: false, filePath }))

  it.each([
    ['exportHtml', { writeTextFile: vi.fn(() => Promise.reject(new Error('EACCES'))) }, '/out/doc.html'],
    [
      'exportPdf',
      { exportPdf: vi.fn(() => Promise.reject(new Error('the engine never reported the end'))) },
      '/out/doc.pdf',
    ],
  ])('%s that fails says so once, with the name and the reason', async (channel, failing, target) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const showMessageBox = vi.fn(() => Promise.resolve({ response: 0 }))
    const w = await mountWindow({ showSaveDialog: chosen(target), showMessageBox, ...failing })
    try {
      await w.send(channel, {})
      await drain(() => showMessageBox.mock.calls.length > 0)
      await settle()
      expect(showMessageBox).toHaveBeenCalledTimes(1)
      const name = target.split('/').pop()
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: `Cannot export ${name}`,
          detail: expect.stringMatching(/EACCES|never reported/),
        }),
      )
      expect(error).toHaveBeenCalled()
    } finally {
      w.unmount()
      error.mockRestore()
    }
  })

  it('an export after one that failed goes through', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const showMessageBox = vi.fn(() => Promise.resolve({ response: 0 }))
    const writeTextFile = vi.fn()
    writeTextFile
      .mockImplementationOnce(() => Promise.reject(new Error('EACCES')))
      .mockImplementationOnce(() => Promise.resolve())
    const w = await mountWindow({ showSaveDialog: chosen('/out/doc.html'), showMessageBox, writeTextFile })
    try {
      await w.send('exportHtml', {})
      await drain(() => showMessageBox.mock.calls.length > 0)
      await w.send('exportHtml', {})
      await drain(() => writeTextFile.mock.calls.length > 1)
      await settle()
      expect(writeTextFile).toHaveBeenCalledTimes(2)
      expect(showMessageBox).toHaveBeenCalledTimes(1)
    } finally {
      w.unmount()
      error.mockRestore()
    }
  })

  it.each(['exportHtml', 'exportPdf'])('%s cancelled in its dialog writes nothing and says nothing', async channel => {
    const showMessageBox = vi.fn(() => Promise.resolve({ response: 0 }))
    const writeTextFile = vi.fn(() => Promise.resolve())
    const exportPdf = vi.fn(() => Promise.resolve())
    const w = await mountWindow({
      showSaveDialog: vi.fn(() => Promise.resolve({ canceled: true })),
      showMessageBox,
      writeTextFile,
      exportPdf,
    })
    try {
      await w.send(channel, {})
      await settle()
      await settle()
      expect(writeTextFile).not.toHaveBeenCalled()
      expect(exportPdf).not.toHaveBeenCalled()
      expect(showMessageBox).not.toHaveBeenCalled()
    } finally {
      w.unmount()
    }
  })

  it('exportPdf hands the page and the chosen path to the shell, which writes the file; the HTML export keeps its video', async () => {
    const exportPdf = vi.fn((_html: string, _path: string) => Promise.resolve())
    const writeTextFile = vi.fn((_path: string, _text: string) => Promise.resolve())
    const showSaveDialog = vi.fn()
    showSaveDialog
      .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.pdf' }))
      .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.html' }))
    const w = await mountWindow({ showSaveDialog, exportPdf, writeTextFile })
    try {
      await w.send('file', {
        content: '=for picture :src<media/clip.mp4>\n',
        filePath: '/n/doc.podlite',
        fileType: 'podlite',
        offerId: 1,
      })
      await settle()
      await w.send('exportPdf', {})
      await drain(() => exportPdf.mock.calls.length > 0)
      const [page, path] = exportPdf.mock.calls[0]
      expect(path).toBe('/out/doc.pdf')
      expect(page).not.toContain('<video')
      expect(page).toContain('clip.mp4')
      expect(page).not.toContain('/n/media')
      await w.send('exportHtml', {})
      await drain(() => writeTextFile.mock.calls.length > 0)
      expect(writeTextFile.mock.calls[0][1]).toContain('<video')
    } finally {
      w.unmount()
    }
  })
})

describe('the window document: saving and taking files', () => {
  const offer = (content: string, filePath: string, offerId: number) => ({
    content,
    filePath,
    fileType: 'podlite',
    offerId,
  })

  it('a CRLF file saved as another without an edit keeps its line endings', async () => {
    const saveFile = vi.fn(() => Promise.resolve({ status: 'canceled' as const }))
    const w = await mountWindow({ saveFile })
    try {
      await w.send('file', offer('a\r\nb\r\n', '/n/crlf.podlite', 1))
      await settle()
      await w.send('menu-file-save-as', {})
      await settle()
      expect(saveFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'a\r\nb\r\n', saveAs: true }))
    } finally {
      w.unmount()
    }
  })

  it('Reload puts the disk text in the editor even when it equals the text React holds', async () => {
    const answers = [1, 0]
    const showMessageBox = vi.fn(() => Promise.resolve({ response: answers.shift()! }))
    const w = await mountWindow({
      showMessageBox,
      documentOpened: vi.fn(() => Promise.resolve({ generation: 1, version: 0 })),
    })
    try {
      await w.send('file', offer('one', '/n/a.podlite', 1))
      await settle()
      await w.type(' mine')
      await w.send('file-changed-on-disk', { content: 'theirs', filePath: '/n/a.podlite', generation: 1, version: 1 })
      await settle()
      expect(w.editorText()).toBe('one mine')
      await w.send('file-changed-on-disk', { content: 'one', filePath: '/n/a.podlite', generation: 1, version: 2 })
      await settle()
      expect(w.editorText()).toBe('one')
      // the window's own change is not an edit: the title has no unsaved mark
      const titles = (w.platform.setWindowTitle as any).mock.calls.map(c => c[0])
      expect(titles[titles.length - 1]).toBe('a')
    } finally {
      w.unmount()
    }
  })

  it.each([
    ['cancelled', () => Promise.resolve({ status: 'canceled' as const })],
    ['failed', () => Promise.resolve({ status: 'failed' as const, message: 'ENOSPC' })],
    ['refused', () => Promise.reject(new Error('no shell'))],
  ])('a %s save before another file keeps the text and takes nothing', async (_name, answer) => {
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 1, version: 0 }))
    const showMessageBox = vi.fn(() => Promise.resolve({ response: 0 }))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const w = await mountWindow({ documentOpened })
    try {
      await w.send('file', offer('first', '/n/a.podlite', 1))
      await settle()
      w.platform.saveFile = vi.fn(answer) as any
      w.platform.showMessageBox = showMessageBox
      await w.type(' unsaved')
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      expect(showMessageBox).toHaveBeenCalledTimes(1)
      expect(w.editorText()).toBe('first unsaved')
      expect(documentOpened).toHaveBeenCalledTimes(1)
      expect(documentOpened).not.toHaveBeenCalledWith(2)
    } finally {
      w.unmount()
      error.mockRestore()
    }
  })

  it('a question that fails keeps the text and takes nothing', async () => {
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 1, version: 0 }))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const w = await mountWindow({ documentOpened })
    try {
      await w.send('file', offer('first', '/n/a.podlite', 1))
      await settle()
      w.platform.showMessageBox = vi.fn(() => Promise.reject(new Error('no dialog')))
      await w.type(' unsaved')
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      expect(w.editorText()).toBe('first unsaved')
      expect(documentOpened).not.toHaveBeenCalledWith(2)
    } finally {
      w.unmount()
      error.mockRestore()
    }
  })

  it('an offer not taken is given back to the shell: Cancel, and a save that fails', async () => {
    const documentDeclined = vi.fn()
    const w = await mountWindow({ documentDeclined })
    try {
      await w.send('file', offer('first', '/n/a.podlite', 1))
      await settle()
      await w.type(' unsaved')
      w.platform.showMessageBox = vi.fn(() => Promise.resolve({ response: 2 }))
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      w.platform.showMessageBox = vi.fn(() => Promise.resolve({ response: 0 }))
      w.platform.saveFile = vi.fn(() => Promise.resolve({ status: 'canceled' as const })) as any
      await w.send('file', offer('third', '/n/c.podlite', 3))
      await settle()
      expect(documentDeclined.mock.calls).toEqual([[2], [3]])
    } finally {
      w.unmount()
    }
  })

  it.each([
    ['a kept false mode beats the setting', { isPreviewMode: false, isHalfPreviewMode: false }, true, 'editor'],
    ['a kept half preview with the setting off', { isHalfPreviewMode: true }, false, 'half'],
    ['no kept mode takes the setting', { cursorOffset: 2 }, true, 'full'],
  ])('the view mode of a document taken: %s', async (_name, editorState, openInPreview, mode) => {
    const w = await mountWindow()
    try {
      await w.send('file', { ...offer('=head1 Mode', '/n/m.podlite', 1), editorState, openInPreview })
      await settle()
      const width = (document.querySelector('.podlite-editor-content') as HTMLElement | null)?.innerHTML ?? ''
      const preview = document.querySelector('[data-full-preview]')
      const shown = !preview ? 'editor' : preview.getAttribute('data-full-preview') === 'true' ? 'full' : 'half'
      expect([shown, width.length > 0]).toEqual([mode, true])
    } finally {
      w.unmount()
    }
  })

  it('a video read of the document left behind is stopped: another document comes, and the window goes', async () => {
    // a Linux shell: videos are read into memory; the first read of each document's own video stays open until it is
    // stopped, any other read answers at once (the new document's first drawing may still show the old text)
    const reads: { src: string; signal: AbortSignal }[] = []
    const open = new Set(['file:///n/v.mp4', 'file:///n/w.mp4'])
    const loadVideo = vi.fn((src: string, { signal }: { signal: AbortSignal; admit: (total: number) => boolean }) => {
      reads.push({ src, signal })
      if (!open.delete(src)) return Promise.resolve(null)
      return new Promise<Blob | null>(resolve => signal.addEventListener('abort', () => resolve(null)))
    })
    const w = await mountWindow({ loadVideo, mediaUrl: (u: string) => u })
    try {
      await w.send('file', { content: '=for picture :src<v.mp4>\n', filePath: '/n/a.podlite', fileType: 'podlite' })
      await w.send('view-preview-toggle', {})
      await settle()
      expect(reads.map(r => r.src)).toEqual(['file:///n/v.mp4'])
      await w.send('file', { content: '=for picture :src<w.mp4>\n', filePath: '/n/b.podlite', fileType: 'podlite' })
      await settle()
      expect(reads[0].signal.aborted).toBe(true)
      const wRead = reads.find(r => r.src === 'file:///n/w.mp4')!
      expect(wRead.signal.aborted).toBe(false)
      // React 17 runs the cleanup of passive effects after the unmount, in act
      await act(async () => w.unmount())
      expect(wRead.signal.aborted).toBe(true)
    } finally {
      if (document.querySelector('.cm-editor')) w.unmount()
    }
  })

  it('the snapshot sent when a document is taken is of that document, not of the one before', async () => {
    const sessionState = vi.fn()
    const w = await mountWindow({ sessionState })
    try {
      await w.send('file', { ...offer('first', '/n/a.podlite', 1), editorState: { cursorOffset: 4, scrollTop: 90 } })
      await settle()
      sessionState.mockClear()
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      const first = sessionState.mock.calls[0][0]
      expect(first.editorState.cursorOffset).not.toBe(4)
      expect(first.editorState.scrollTop).not.toBe(90)
    } finally {
      w.unmount()
    }
  })

  it('Cancel in the question about unsaved text takes nothing', async () => {
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 1, version: 0 }))
    const w = await mountWindow({ documentOpened })
    try {
      await w.send('file', offer('first', '/n/a.podlite', 1))
      await settle()
      w.platform.showMessageBox = vi.fn(() => Promise.resolve({ response: 2 }))
      await w.type(' unsaved')
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      expect(w.editorText()).toBe('first unsaved')
      expect(documentOpened).not.toHaveBeenCalledWith(2)
    } finally {
      w.unmount()
    }
  })
})

describe('the window: closing and quitting with unsaved text', () => {
  const offer = (content: string, filePath: string, offerId: number) => ({
    content,
    filePath,
    fileType: 'podlite',
    offerId,
  })
  const saved = { status: 'saved' as const, filePath: '/n/a.podlite', generation: 1, version: 1 }
  // a window holding a document with unsaved text, answering the question with the given buttons in turn
  const unsavedWindow = async (answers: number[], overrides: Partial<Platform> = {}) => {
    const showMessageBox = vi.fn(() => Promise.resolve({ response: answers.shift()! }))
    const w = await mountWindow({ showMessageBox, ...overrides })
    await w.send('file', offer('text', '/n/a.podlite', 1))
    await settle()
    await w.type(' unsaved')
    return w
  }
  const answers = (call: any) => call.mock.calls.map((c: any[]) => c.slice(1))
  const frozen = () => document.body.hasAttribute('inert')

  it('a window with nothing unsaved closes without a question', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('text', '/n/a.podlite', 1))
      await settle()
      await w.send('close-requested', { request: 1 })
      await settle()
      expect(w.platform.showMessageBox).not.toHaveBeenCalled()
      expect(answers(w.platform.closeReady)).toEqual([[true]])
    } finally {
      w.unmount()
    }
  })

  it.each([
    ['Save that saves', 0, { status: 'saved' }, true],
    ['Save cancelled', 0, { status: 'canceled' }, false],
    ['Save that fails', 0, { status: 'failed', message: 'disk full' }, false],
    ['Save of a stale document', 0, { status: 'stale' }, false],
    ['Discard', 1, null, true],
    ['Cancel', 2, null, false],
  ])('closing: %s', async (_name, button, result, ok) => {
    const saveFile = vi.fn(() => Promise.resolve(result?.status === 'saved' ? saved : result)) as any
    const w = await unsavedWindow([button], { saveFile })
    try {
      await w.send('close-requested', { request: 7 })
      await settle()
      expect(w.platform.closeReady).toHaveBeenCalledWith(7, ok)
      // a window that stays goes back to work; one that closes stays frozen until it is gone
      expect(frozen()).toBe(ok)
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })

  it('a save that leaves newer text unsaved does not let the window close', async () => {
    // text changes while the save runs (a change from outside the keyboard, which the freeze does not stop); the
    // editor reports it a frame later, before the save answers
    const saveFile = vi.fn(async () => {
      const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)!
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' newer' }, userEvent: 'input.type' })
      await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
      return saved
    }) as any
    const w = await unsavedWindow([0], { saveFile })
    try {
      await w.send('close-requested', { request: 1 })
      await settle()
      expect(w.platform.closeReady).toHaveBeenCalledWith(1, false)
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })

  it('after Cancel the next close asks again; while it decides the window takes no document and no save command', async () => {
    let release: (answer: { response: number }) => void = () => {}
    const showMessageBox = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve({ response: 2 }))
      .mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
    const documentDeclined = vi.fn()
    const saveFile = vi.fn(() => Promise.resolve(saved)) as any
    const w = await unsavedWindow([], { showMessageBox, documentDeclined, saveFile })
    try {
      await w.send('close-requested', { request: 1 })
      await settle()
      await w.send('close-requested', { request: 2 })
      await settle()
      expect(showMessageBox).toHaveBeenCalledTimes(2)
      expect(frozen()).toBe(true)
      await w.send('file', offer('other', '/n/b.podlite', 5))
      await w.send('menu-file-save', {})
      await settle()
      // passed over, not turned down: it stays with the shell for after the window thaws
      expect(documentDeclined).not.toHaveBeenCalledWith(5)
      expect(showMessageBox).toHaveBeenCalledTimes(2)
      expect(saveFile).not.toHaveBeenCalled()
      release({ response: 1 })
      await settle()
      expect(answers(w.platform.closeReady)).toEqual([[false], [true]])
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })

  it('a quit that stops while the window decides leaves the window at work whatever it answers', async () => {
    let release: (answer: { response: number }) => void = () => {}
    const showMessageBox = vi.fn(() => new Promise(resolve => (release = resolve)))
    const w = await unsavedWindow([], { showMessageBox } as any)
    try {
      await w.send('quit-requested', { attempt: 1 })
      await settle()
      await w.send('quit-blocked', { attempt: 1 })
      release({ response: 1 })
      await settle()
      expect(answers(w.platform.quitReady)).toEqual([[true, undefined]])
      expect(frozen()).toBe(false)
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })

  it('the quit question is answered for its attempt; a window that said yes waits frozen until the quit stops', async () => {
    const w = await unsavedWindow([1, 2])
    try {
      await w.send('quit-requested', { attempt: 3 })
      await settle()
      expect(answers(w.platform.quitReady)).toEqual([[true, undefined]])
      expect(frozen()).toBe(true)
      await w.send('quit-blocked', { attempt: 3 })
      expect(frozen()).toBe(false)
      await w.send('quit-requested', { attempt: 4 })
      await settle()
      expect(answers(w.platform.quitReady)[1]).toEqual([false, 'not saved'])
      expect(frozen()).toBe(false)
      expect(w.editorText()).toBe('text unsaved')
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })
})

describe('the window: the menu shortcuts it catches itself, and Delete', () => {
  const press = (key: string, code: string) =>
    new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true })

  it('the window listens for the shortcuts of the shell when the shell says so, and not otherwise', async () => {
    const commands = [{ id: 'menu-file-save', shift: false, key: 's' }]
    for (const on of [true, false]) {
      const menuCommand = vi.fn()
      const w = await mountWindow({ menuCommand, keyCommands: vi.fn(() => Promise.resolve({ on, commands })) })
      try {
        await settle()
        document.querySelector('.cm-content')!.dispatchEvent(press('s', 'KeyS'))
        expect(menuCommand.mock.calls).toEqual(on ? [['menu-file-save']] : [])
      } finally {
        w.unmount()
      }
    }
  })

  it('Delete deletes the selection of the editor', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', { content: 'one two', filePath: '/n/a.podlite', fileType: 'podlite', offerId: 1 })
      await settle()
      const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)!
      view.dispatch({ selection: { anchor: 3, head: 7 } })
      await w.send('edit-delete', {})
      await settle()
      expect(w.editorText()).toBe('one')
    } finally {
      w.unmount()
    }
  })
})

describe('the window: offers kept by the shell, and the start', () => {
  const offer = (content: string, filePath: string, offerId: number) => ({
    content,
    filePath,
    fileType: 'podlite',
    offerId,
  })

  it('an offer given at every take is answered once', async () => {
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 1, version: 0 }))
    const documentDeclined = vi.fn()
    const w = await mountWindow({ documentOpened, documentDeclined })
    try {
      await w.send('file', offer('one', '/n/a.podlite', 7))
      await settle()
      await w.send('file', offer('one', '/n/a.podlite', 7))
      await settle()
      expect(documentOpened.mock.calls).toEqual([[7]])
      // nor is the taken offer turned down the second time it comes
      expect(documentDeclined).not.toHaveBeenCalled()
    } finally {
      w.unmount()
    }
  })

  it('a frozen window passes an offer over and takes it after it thaws', async () => {
    const answers = [2]
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 2, version: 0 }))
    const documentDeclined = vi.fn()
    const w = await mountWindow({
      documentOpened,
      documentDeclined,
      showMessageBox: vi.fn(() => Promise.resolve({ response: answers.shift()! })),
    })
    try {
      await w.send('file', offer('first', '/n/a.podlite', 1))
      await settle()
      await w.type(' unsaved')
      let release: (a: { response: number }) => void = () => {}
      w.platform.showMessageBox = vi.fn(() => new Promise(resolve => (release = resolve))) as any
      await w.send('close-requested', { request: 1 })
      await settle()
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      expect(documentDeclined).not.toHaveBeenCalled()
      expect(documentOpened).not.toHaveBeenCalledWith(2)
      release({ response: 2 })
      await settle()
      expect(w.platform.retakeFiles).toHaveBeenCalled()
      // the take after thawing brings it again; the question about the unsaved text is asked then
      w.platform.showMessageBox = vi.fn(() => Promise.resolve({ response: 1 })) as any
      await w.send('file', offer('second', '/n/b.podlite', 2))
      await settle()
      expect(documentOpened).toHaveBeenCalledWith(2)
      expect(w.editorText()).toBe('second')
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })

  it('the page tries again to tell the shell it listens; when it cannot, it says so and stays frozen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pageReady = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(new Error('refused')))
      .mockImplementationOnce(() => Promise.resolve())
    const w = await mountWindow({ pageReady })
    try {
      await settle()
      expect(document.body.hasAttribute('inert')).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      await settle()
      expect(pageReady).toHaveBeenCalledTimes(2)
      expect(document.body.hasAttribute('inert')).toBe(false)
    } finally {
      w.unmount()
    }
    const never = vi.fn(() => Promise.reject(new Error('refused')))
    const v = await mountWindow({ pageReady: never })
    try {
      await settle()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000)
      })
      await settle()
      expect(never).toHaveBeenCalledTimes(4)
      expect(v.platform.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'This window cannot work' }),
      )
      expect(document.body.hasAttribute('inert')).toBe(true)
    } finally {
      v.unmount()
      vi.useRealTimers()
      error.mockRestore()
      document.body.removeAttribute('inert')
    }
  })

  it('the page stays frozen until the shell knows it listens; a stopped quit does not thaw it', async () => {
    let ready: () => void = () => {}
    const documentOpened = vi.fn(() => Promise.resolve({ generation: 1, version: 0 }))
    const w = await mountWindow({ documentOpened, pageReady: vi.fn(() => new Promise<void>(r => (ready = r))) })
    try {
      await settle()
      expect(document.body.hasAttribute('inert')).toBe(true)
      await w.send('file', offer('one', '/n/a.podlite', 3))
      await w.send('quit-requested', { attempt: 1 })
      await w.send('quit-blocked', { attempt: 1 })
      await settle()
      expect(document.body.hasAttribute('inert')).toBe(true)
      expect(documentOpened).not.toHaveBeenCalled()
      ready()
      await settle()
      expect(document.body.hasAttribute('inert')).toBe(false)
    } finally {
      w.unmount()
      document.body.removeAttribute('inert')
    }
  })
})

describe('the window: a file keeps its line endings when it is edited', () => {
  const offer = (content: string, offerId = 1, filePath = '/n/doc.podlite') => ({
    content,
    filePath,
    fileType: 'podlite',
    offerId,
  })
  // what the window would write: the text it hands to a Save As (cancelled, so nothing else changes)
  const saved = async (w: { send: (channel: string, payload?: unknown) => Promise<void>; platform: Platform }) => {
    await w.send('menu-file-save-as', {})
    const calls = (w.platform.saveFile as any).mock.calls
    return calls[calls.length - 1][0].content as string
  }
  const view = () => EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)!
  const unsaved = () => (window as any).__podliteHasUnsavedChanges
  // a check that finds the kept text out of step with the editor says so on the console: here that is a failure (other
  // errors, such as React's warnings while an export draws, are not this check's)
  let error: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    error = vi.spyOn(console, 'error')
  })
  afterEach(() => {
    expect(error.mock.calls.filter(call => String(call[0]).startsWith('Line endings:'))).toEqual([])
    error.mockRestore()
  })

  it('a CRLF file stays CRLF with the typed text', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('=head1 A\r\n\r\n=para b\r\n'))
      await settle()
      await w.type('\n=para typed')
      expect(await saved(w)).toBe('=head1 A\r\n\r\n=para b\r\n\r\n=para typed')
      // Save, not only Save As, hands over the same bytes
      await w.send('menu-file-save', {})
      expect(w.platform.saveFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: '=head1 A\r\n\r\n=para b\r\n\r\n=para typed', saveAs: false }),
      )
    } finally {
      w.unmount()
    }
  })

  it('a file with mixed line endings keeps the ones not touched, byte for byte', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('one\ntwo\r\nthree\rfour'))
      await settle()
      await act(async () => {
        view().dispatch({ changes: { from: 4, insert: 'TWO ' }, userEvent: 'input.type' })
      })
      await settle()
      expect(await saved(w)).toBe('one\nTWO two\r\nthree\rfour')
    } finally {
      w.unmount()
    }
  })

  it('an edit counts at once, before the frame in which the editor reports it', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('a\r\nb'))
      await settle()
      await act(async () => {
        view().dispatch({ changes: { from: 3, insert: 'x' }, userEvent: 'input.type' })
        view().dispatch({ changes: { from: 4, insert: 'y' }, userEvent: 'input.type' })
      })
      expect(unsaved()).toBe(true)
      expect(await saved(w)).toBe('a\r\nbxy')
    } finally {
      w.unmount()
    }
  })

  it('a disk change right after an edit, before its frame, asks instead of taking the disk text', async () => {
    const showMessageBox = vi.fn(() => Promise.resolve({ response: 1 }))
    const w = await mountWindow({
      showMessageBox,
      documentOpened: vi.fn(() => Promise.resolve({ generation: 1, version: 0 })),
    })
    try {
      await w.send('file', offer('one\r\n', 1, '/n/a.podlite'))
      await settle()
      await act(async () => {
        view().dispatch({ changes: { from: 4, insert: 'mine' }, userEvent: 'input.type' })
      })
      await w.send('file-changed-on-disk', { content: 'theirs', filePath: '/n/a.podlite', generation: 1, version: 1 })
      await settle()
      expect(showMessageBox).toHaveBeenCalledTimes(1)
      expect(w.editorText()).toBe('one\nmine')
      expect(await saved(w)).toBe('one\r\nmine')
    } finally {
      w.unmount()
    }
  })

  it('a load and an edit in one update, in either order, each take their part', async () => {
    const { Loaded } = await import('../utils/line-endings')
    const w = await mountWindow()
    try {
      await w.send('file', offer('o\r\nld'))
      await settle()
      await act(async () => {
        const load = view().state.update({
          changes: { from: 0, to: 4, insert: 'a\nb' },
          annotations: Loaded.of('a\r\nb'),
        })
        const typed = load.state.update({ changes: { from: 3, insert: 'x' }, userEvent: 'input.type' })
        view().dispatch([load, typed])
      })
      expect(unsaved()).toBe(true)
      expect(await saved(w)).toBe('a\r\nbx')
      await act(async () => {
        const typed = view().state.update({ changes: { from: 0, insert: 'y' }, userEvent: 'input.type' })
        const load = typed.state.update({
          changes: { from: 0, to: typed.state.doc.length, insert: 'c\nd' },
          annotations: Loaded.of('c\rd'),
        })
        view().dispatch([typed, load])
      })
      expect(await saved(w)).toBe('c\rd')
      // that load is the last one now: the text of the file loaded first is an edit, laid with the lone CR of this one
      await act(async () => {
        view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: 'o\nld' } })
      })
      expect(await saved(w)).toBe('o\rld')
    } finally {
      w.unmount()
    }
  })

  it('a file read again that differs only in its line endings is saved with the new ones, and is not unsaved', async () => {
    const w = await mountWindow({ documentOpened: vi.fn(() => Promise.resolve({ generation: 1, version: 0 })) })
    try {
      await w.send('file', offer('a\nb', 1, '/n/a.podlite'))
      await settle()
      await w.send('file-changed-on-disk', { content: 'a\r\nb', filePath: '/n/a.podlite', generation: 1, version: 1 })
      await settle()
      expect(unsaved()).toBe(false)
      expect(await saved(w)).toBe('a\r\nb')
    } finally {
      w.unmount()
    }
  })

  it('a late copy of the loaded text laid over the whole document keeps the bytes of the load', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('a\r\nb\nc'))
      await settle()
      await w.type('x')
      // what the editor's sync of its value prop does when it runs after newer typing
      await act(async () => {
        view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: 'a\nb\nc' } })
      })
      await settle()
      expect(w.editorText()).toBe('a\nb\nc')
      expect(await saved(w)).toBe('a\r\nb\nc')
    } finally {
      w.unmount()
    }
  })

  it('a CRLF file saved as another without an edit keeps its bytes, and so does one with mixed endings', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('a\r\nb\nc\r'))
      await settle()
      expect(await saved(w)).toBe('a\r\nb\nc\r')
    } finally {
      w.unmount()
    }
  })

  it('pasted CRLF text takes the line ending of the file', async () => {
    const w = await mountWindow()
    try {
      await w.send('file', offer('a\nb'))
      await settle()
      await act(async () => {
        view().focus()
        view().dispatch({ selection: { anchor: 1 } })
        const paste = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(paste, 'clipboardData', {
          value: {
            getData: (type: string) => (type === 'text/plain' ? 'p\r\nq' : ''),
            types: ['text/plain'],
            files: [],
            items: [],
          },
        })
        view().contentDOM.dispatchEvent(paste)
      })
      await settle()
      expect(w.editorText()).toBe('ap\nq\nb')
      expect(await saved(w)).toBe('ap\nq\nb')
    } finally {
      w.unmount()
    }
  })

  it('undo and redo keep the line endings of the file', async () => {
    const { undo, redo, isolateHistory } = await import('@codemirror/commands')
    const w = await mountWindow()
    // each typing its own step of the history (typing close in time would join it, and the load, into one)
    const typeStep = async (from: number, insert: string) => {
      await act(async () => {
        view().dispatch({ changes: { from, insert }, userEvent: 'input.type', annotations: isolateHistory.of('full') })
      })
      await settle()
    }
    try {
      await w.send('file', offer('a\r\nb'))
      await settle()
      await typeStep(3, 'x')
      await typeStep(4, '\nc')
      expect(await saved(w)).toBe('a\r\nbx\r\nc')
      await act(async () => {
        undo(view())
      })
      expect(await saved(w)).toBe('a\r\nbx')
      await act(async () => {
        redo(view())
      })
      expect(await saved(w)).toBe('a\r\nbx\r\nc')
    } finally {
      w.unmount()
    }
  })

  it('after a Save As that went through, the next edit keeps the line endings', async () => {
    const saveFile = vi.fn(() =>
      Promise.resolve({ status: 'saved' as const, filePath: '/n/b.podlite', generation: 1, version: 1 }),
    )
    const w = await mountWindow({ saveFile })
    try {
      await w.send('file', offer('a\r\nb'))
      await settle()
      await w.type('x')
      await w.send('menu-file-save-as', {})
      await settle()
      await w.type('\ny')
      expect(await saved(w)).toBe('a\r\nbx\r\ny')
    } finally {
      w.unmount()
    }
  })

  it('a new document gets LF', async () => {
    const w = await mountWindow()
    try {
      await w.type('a\nb')
      expect(await saved(w)).toBe('a\nb')
    } finally {
      w.unmount()
    }
  })

  it.each([
    ['CRLF', '=para one\r\n\r\n=para two\r\n'],
    ['lone CR', '=para one\r\r=para two\r'],
  ])(
    'the export of a %s file, before and after an edit, is the export of the same text with LF',
    async (_name, text) => {
      const exported = async (content: string, edit: boolean) => {
        const exportPdf = vi.fn((_html: string, _path: string) => Promise.resolve())
        const writeTextFile = vi.fn((_path: string, _text: string) => Promise.resolve())
        const showSaveDialog = vi.fn()
        showSaveDialog
          .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.pdf' }))
          .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.html' }))
        const w = await mountWindow({ showSaveDialog, exportPdf, writeTextFile })
        try {
          await w.send('file', offer(content))
          await settle()
          if (edit) await w.type('\n=para three')
          await w.send('exportPdf', {})
          await drain(() => exportPdf.mock.calls.length > 0)
          await w.send('exportHtml', {})
          await drain(() => writeTextFile.mock.calls.length > 0)
          return [exportPdf.mock.calls[0][0], writeTextFile.mock.calls[0][1]]
        } finally {
          w.unmount()
        }
      }
      const lf = text.replace(/\r\n?/g, '\n')
      for (const edit of [false, true]) expect(await exported(text, edit)).toEqual(await exported(lf, edit))
    },
  )
})

describe('the window: the addresses that leave it are real file URLs', () => {
  // jsdom loads no picture; an engine marks a picture that failed to load complete, and the export goes on
  const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')!
  beforeAll(() =>
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true }),
  )
  afterAll(() => Object.defineProperty(HTMLImageElement.prototype, 'complete', complete))
  const text = [
    '=Image media/x%20y#1.png',
    '',
    '=Image media/clip%20one#2.mp4',
    '',
    '=for Image :link<file:b.podlite>',
    'media/pic.png',
    '',
    '=para L<c|file:c.podlite> L<abs|file:/notes/a%20b.podlite#part>',
    '',
  ].join('\n')
  const kinds = [
    ['POSIX', 'posix', '/notes/a.podlite', '/notes/media/', false],
    ['Windows', 'win32', 'C:\\notes\\a.podlite', 'C:\\notes\\media\\', true],
  ] as const
  // the file: attributes of a page, in order: [tag, attribute, value] (the page's own footer links to the web)
  const addresses = (html: string) =>
    Array.from(new DOMParser().parseFromString(html, 'text/html').querySelectorAll('[src], [href]'))
      .map(e => [
        e.tagName.toLowerCase(),
        e.hasAttribute('src') ? 'src' : 'href',
        e.getAttribute('src') ?? e.getAttribute('href'),
      ])
      .filter(([, , value]) => value?.startsWith('file:'))

  const exported = async (pathKind: 'posix' | 'win32', filePath: string) => {
    const exportPdf = vi.fn((_html: string, _path: string) => Promise.resolve())
    const writeTextFile = vi.fn((_path: string, _text: string) => Promise.resolve())
    const showSaveDialog = vi.fn()
    showSaveDialog
      .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.html' }))
      .mockReturnValueOnce(Promise.resolve({ canceled: false, filePath: '/out/doc.pdf' }))
    const w = await mountWindow({ pathKind, showSaveDialog, exportPdf, writeTextFile })
    try {
      await w.send('file', { content: text, filePath, fileType: 'podlite', offerId: 1 })
      await settle()
      await w.send('exportHtml', {})
      await drain(() => writeTextFile.mock.calls.length > 0)
      await w.send('exportPdf', {})
      await drain(() => exportPdf.mock.calls.length > 0)
      return { html: writeTextFile.mock.calls[0][1], pdf: exportPdf.mock.calls[0][0] }
    } finally {
      w.unmount()
    }
  }

  it.each(kinds)(
    '%s: the exported page and the PDF page carry file URLs; the PDF names the video as it is',
    async (_name, kind, filePath, media, windows) => {
      const { html, pdf } = await exported(kind, filePath)
      const url = (name: string) => pathToFileURL(`${media}${name}`, { windows }).href
      const doc = (name: string) => pathToFileURL(`${media.slice(0, -'media/'.length)}${name}`, { windows }).href
      expect(addresses(html)).toEqual([
        ['img', 'src', url('x%20y#1.png')],
        ['source', 'src', url('clip%20one#2.mp4')],
        ['a', 'href', doc('b.podlite')],
        ['img', 'src', url('pic.png')],
        ['a', 'href', doc('c.podlite')],
        ['a', 'href', 'file:/notes/a%20b.podlite#part'],
      ])
      expect(addresses(pdf)).toEqual([
        ['img', 'src', url('x%20y#1.png')],
        ['a', 'href', doc('b.podlite')],
        ['img', 'src', url('pic.png')],
        ['a', 'href', doc('c.podlite')],
        ['a', 'href', 'file:/notes/a%20b.podlite#part'],
      ])
      expect(pdf).toContain('clip%20one#2.mp4')
    },
  )

  it('a click on the link of a picture opens its file next to the document; an absolute address goes as written', async () => {
    const openUrl = vi.fn()
    const w = await mountWindow({ openUrl })
    try {
      await w.send('file', { content: text, filePath: '/notes/a.podlite', fileType: 'podlite', offerId: 1 })
      await w.send('view-preview-toggle', {})
      await settle()
      const click = (selector: string) =>
        act(async () => {
          document
            .querySelector(`.content ${selector}`)!
            .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        })
      await click('a[href="file:b.podlite"]')
      await click('a[href="file:/notes/a%20b.podlite#part"]')
      expect(openUrl.mock.calls).toEqual([['file:///notes/b.podlite'], ['file:/notes/a%20b.podlite#part']])
    } finally {
      w.unmount()
    }
  })
})

describe('the window: a picture pasted or dropped into the editor', () => {
  // jsdom's File has no arrayBuffer
  const imageFile = (name: string) =>
    Object.assign(new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' }), {
      arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
    })
  // what an engine hands the page: the file both as an item and in the list of files
  const transfer = (file: File) => ({
    getData: () => '',
    types: ['Files'],
    files: [file],
    items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
  })
  const view = () => EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
  const give = async (kind: 'paste' | 'drop', file: File) => {
    await act(async () => {
      view().focus()
      view().dispatch({ selection: { anchor: view().state.doc.length } })
      const event = new Event(kind, { bubbles: true, cancelable: true })
      Object.defineProperty(event, kind === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer(file) })
      view().contentDOM.dispatchEvent(event)
    })
    await settle()
  }
  // the shell answers each picture read with a data URL naming the path it was asked for
  const reader = () => vi.fn((path: string) => Promise.resolve(`data:image/png;base64,${btoa(path)}`))
  const dataUrlOf = (path: string) => `data:image/png;base64,${btoa(path)}`
  const shown = () => ({
    srcs: Array.from(document.querySelectorAll('.content img')).map(img => img.getAttribute('src')),
    captions: Array.from(document.querySelectorAll('.content .caption')).map(c => c.textContent?.trim()),
  })
  // the text a paste or a drop at the end of a saved document leaves in the editor
  const written = async (kind: 'paste' | 'drop', file: File, filePath: string, overrides: Partial<Platform> = {}) => {
    const w = await mountWindow(overrides)
    try {
      await w.send('file', { content: 'text\n', filePath, fileType: 'podlite', offerId: 1 })
      await settle()
      await give(kind, file)
      return w.editorText()
    } finally {
      w.unmount()
    }
  }
  // a document's preview: what the shell was asked to read and what was drawn
  const previewOf = async (content: string, filePath: string, overrides: Partial<Platform> = {}) => {
    const readMediaAsDataUrl = reader()
    const w = await mountWindow({ readMediaAsDataUrl, ...overrides })
    try {
      await w.send('file', { content, filePath, fileType: 'podlite', offerId: 1 })
      await w.send('view-preview-toggle', {})
      await settle()
      return { reads: readMediaAsDataUrl.mock.calls.map(([path]) => path), ...shown(), text: w.preview() }
    } finally {
      w.unmount()
    }
  }

  // the shell saves each picture under a name of its own, not the one asked for
  const savedAs = (name: string) => ({ saveMedia: vi.fn(() => Promise.resolve(name)) })

  it.each<['paste' | 'drop', string, string, string]>([
    ['paste', '', 'shot-7.png', '=for picture :src<media/shot-7.png>'],
    ['drop', 'photo.png', 'photo-2.png', '=for picture :src<media/photo-2.png>'],
    ['drop', 'a b.png', 'a b-2.png', "=for picture :src('media/a b-2.png')"],
  ])(
    'a %s writes the picture the shell saved with :src, and the preview draws that file',
    async (kind, name, saved, directive) => {
      const text = await written(kind, imageFile(name), '/notes/a.podlite', savedAs(saved))
      expect(text).toBe(`text\n${directive}\n`)
      const preview = await previewOf(text, '/notes/a.podlite')
      expect(preview.reads).toEqual([`/notes/media/${saved}`])
      expect(preview.srcs).toEqual([dataUrlOf(`/notes/media/${saved}`)])
    },
  )

  it('a pasted picture the shell keeps under the asked name is named in the date and time format', async () => {
    const text = await written('paste', imageFile(''), '/notes/a.podlite')
    expect(text).toMatch(/^text\n=for picture :src<media\/\d{4}-\d\d-\d\d-\d{6}-screenshot\.png>\n$/)
  })

  it('the preview of the same editor draws a dropped picture once the editor hands it its text', async () => {
    // only the editor's poll of its text is held: the test runs the live one once, in place of the 300 ms tick
    const polls = new Map<number, () => void>()
    const setInterval = window.setInterval
    const clearInterval = window.clearInterval
    let next = -1
    const spy = vi
      .spyOn(window, 'setInterval')
      .mockImplementation((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
        if (ms !== 300 || typeof fn !== 'function') return setInterval(fn, ms, ...rest)
        polls.set(next, () => fn())
        return next--
      })
    const clearSpy = vi.spyOn(window, 'clearInterval').mockImplementation((id?: number) => {
      if (id !== undefined && polls.has(id)) polls.delete(id)
      else clearInterval(id)
    })
    let w: Awaited<ReturnType<typeof mountWindow>> | undefined
    try {
      w = await mountWindow({ readMediaAsDataUrl: reader(), ...savedAs('photo.png') })
      await w.send('file', { content: 'text\n', filePath: '/notes/a.podlite', fileType: 'podlite', offerId: 1 })
      await w.send('view-preview-toggle', {})
      await settle()
      await give('drop', imageFile('photo.png'))
      expect(shown().srcs).toEqual([])
      expect(polls.size).toBe(1)
      await act(async () => {
        polls.forEach(poll => poll())
      })
      await settle()
      expect(shown().srcs).toEqual([dataUrlOf('/notes/media/photo.png')])
    } finally {
      try {
        w?.unmount()
      } finally {
        spy.mockRestore()
        clearSpy.mockRestore()
      }
    }
  })

  it('the page handed to the shell for a PDF holds the picture of :src', async () => {
    const exportPdf = vi.fn((_html: string, _path: string) => Promise.resolve())
    const showSaveDialog = vi.fn(() => Promise.resolve({ canceled: false, filePath: '/out/a.pdf' }))
    const readMediaAsDataUrl = reader()
    // jsdom loads no picture; an engine marks a loaded one complete, and the export goes on
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')!
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true })
    const w = await mountWindow({ exportPdf, showSaveDialog, readMediaAsDataUrl })
    try {
      await w.send('file', {
        content: '=for picture :src<media/photo.png>\n',
        filePath: '/notes/a.podlite',
        fileType: 'podlite',
        offerId: 1,
      })
      await settle()
      await w.send('exportPdf', {})
      await drain(() => exportPdf.mock.calls.length > 0)
      expect(exportPdf.mock.calls[0][0]).toContain(`src="${dataUrlOf('/notes/media/photo.png')}"`)
    } finally {
      w.unmount()
      Object.defineProperty(HTMLImageElement.prototype, 'complete', complete)
    }
  })

  it('a document restored in preview draws the picture of :src', async () => {
    const readMediaAsDataUrl = reader()
    const w = await mountWindow({ readMediaAsDataUrl })
    try {
      await w.send('file', {
        content: '=for picture :src<media/photo.png>\n',
        filePath: '/notes/a.podlite',
        fileType: 'podlite',
        editorState: { isPreviewMode: true },
        offerId: 1,
      })
      await settle()
      expect(shown().srcs).toEqual([dataUrlOf('/notes/media/photo.png')])
    } finally {
      w.unmount()
    }
  })

  it('on Windows a dropped picture keeps the system separator for now, and the preview draws it next to the document', async () => {
    const text = await written('drop', imageFile('photo.png'), 'C:\\notes\\a.podlite', { pathKind: 'win32' })
    expect(text).toBe('text\n=for picture :src<media\\photo.png>\n')
    const preview = await previewOf(text, 'C:\\notes\\a.podlite', { pathKind: 'win32' })
    expect(preview.reads).toEqual(['C:\\notes\\media\\photo.png'])
    expect(preview.srcs).toEqual([dataUrlOf('C:\\notes\\media\\photo.png')])
  })

  it('a picture written in the old form, with its path as the first line, is a caption and no picture', async () => {
    const preview = await previewOf('=picture media/photo.png\n', '/notes/a.podlite')
    expect(preview.srcs).toEqual([])
    expect(preview.reads).toEqual([])
    expect(preview.captions).toEqual(['media/photo.png'])
  })

  it('a picture of data:Key is drawn from its =data block, with no read by the shell', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAYAAACAcVaiAAAAS0lEQVR4AWPOPfjpvWZSW4db' +
      'ZLk+kwTHP24HUQYGfi4WTiZVAcYfDtIMDCJc/38xK6TWth37wcrw7cufF8yeeWUGrL8Z33Ey' +
      '/t0HAMBnF2nt5sNRAAAAAElFTkSuQmCC'
    const doc = [
      '=begin data :key<Logo> :filename<Logo.png> :mime-type<image/png>',
      '= :encoding<base64>',
      png.slice(0, 72),
      png.slice(72, 144),
      png.slice(144),
      '=end data',
      '',
      '=for picture :src<data:Logo>',
      '',
    ].join('\n')
    const preview = await previewOf(doc, '/notes/a.podlite')
    expect(preview.reads).toEqual([])
    expect(preview.srcs).toEqual([`data:image/png;base64,${png}`])
  })
})
