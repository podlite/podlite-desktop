jest.mock('electron-is-dev', () => false)
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  statSync: jest.fn(),
  readFileSync: jest.fn(),
  watch: jest.fn(() => ({ on: jest.fn(), close: jest.fn() })),
}))
jest.mock('electron', () => {
  const { EventEmitter } = require('events')
  const created = []
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      send: jest.fn(),
      executeJavaScript: jest.fn(),
      isDevToolsOpened: () => false,
    })
    loadURL = jest.fn()
    isDestroyed = () => false
    close = jest.fn()
    constructor() {
      super()
      created.push(this)
    }
  }
  return { BrowserWindow, created, dialog: { showMessageBox: jest.fn() }, ipcMain: new EventEmitter() }
})

import { Window } from './window'

const fs = jest.requireMock('fs')
const electron = jest.requireMock('electron')

const failure = (code: string) => Object.assign(new Error(`${code}: operation failed`), { code })
const fileStat = { isDirectory: () => false }

const lastWindow = () => electron.created[electron.created.length - 1]
const sent = (channel: string) =>
  lastWindow().webContents.send.mock.calls.filter(([name]: [string]) => name === channel)

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  electron.dialog.showMessageBox.mockResolvedValue({ response: 0 })
})

describe('opening a file', () => {
  it('sends the file content to the window', () => {
    fs.statSync.mockReturnValue(fileStat)
    fs.readFileSync.mockReturnValue('=para text')
    const win = new Window({ id: 1 })
    win.loadFile('/docs/a.podlite')
    expect(sent('file')).toEqual([
      ['file', expect.objectContaining({ content: '=para text', filePath: '/docs/a.podlite' })],
    ])
    expect(win.filePath).toBe('/docs/a.podlite')
  })

  it.each(['ETIMEDOUT', 'EPERM'])('shows a message instead of throwing when reading fails with %s', code => {
    fs.statSync.mockReturnValue(fileStat)
    fs.readFileSync.mockImplementation(() => {
      throw failure(code)
    })
    const win = new Window({ id: 1, filePath: '/docs/old.podlite' })
    expect(() => win.loadFile('/docs/a.podlite')).not.toThrow()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(
      lastWindow(),
      expect.objectContaining({ type: 'error', message: 'Cannot open a.podlite' }),
    )
    expect(sent('file')).toEqual([])
    expect(win.filePath).toBe('/docs/old.podlite')
  })

  it('tells how to get an online-only file when reading times out', () => {
    fs.statSync.mockReturnValue(fileStat)
    fs.readFileSync.mockImplementation(() => {
      throw failure('ETIMEDOUT')
    })
    new Window({ id: 1 }).loadFile('/docs/a.podlite')
    expect(electron.dialog.showMessageBox.mock.calls[0][1].detail).toContain('download it and open it again')
  })

  it('shows a message when the file cannot be inspected', () => {
    fs.statSync.mockImplementation(() => {
      throw failure('EPERM')
    })
    new Window({ id: 1 }).loadFile('/docs/a.podlite')
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(sent('file')).toEqual([])
  })

  it('skips a file that no longer exists without a message', () => {
    fs.statSync.mockImplementation(() => {
      throw failure('ENOENT')
    })
    new Window({ id: 1 }).loadFile('/docs/a.podlite')
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(sent('file')).toEqual([])
  })

  it('does not open a directory', () => {
    fs.statSync.mockReturnValue({ isDirectory: () => true })
    new Window({ id: 1 }).loadFile('/docs')
    expect(fs.readFileSync).not.toHaveBeenCalled()
    expect(sent('file')).toEqual([])
  })

  it('opens an empty document for an empty path', () => {
    new Window({ id: 1 }).loadFile('')
    expect(sent('file')).toEqual([['file', { content: '', filePath: '', fileType: 'podlite' }]])
  })

  it('shows a message when a Markdown import cannot be read', () => {
    fs.readFileSync.mockImplementation(() => {
      throw failure('EPERM')
    })
    new Window({ id: 1, type: 'importMarkdown', filePath: '/docs/b.md' })
    expect(() => lastWindow().webContents.emit('did-finish-load')).not.toThrow()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(
      lastWindow(),
      expect.objectContaining({ message: 'Cannot open b.md' }),
    )
    expect(sent('importMarkdown')).toEqual([])
  })
})

describe('closing a window with unsaved text', () => {
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const closeEvent = () => ({ preventDefault: jest.fn() })
  const listeners = () => [
    electron.ipcMain.listenerCount('file-saved-confirmation'),
    electron.ipcMain.listenerCount('file-save-failed'),
  ]

  let saveRequested: Promise<void>
  const openUntitled = (answer: number) => {
    new Window({ id: 1 })
    const win = lastWindow()
    win.webContents.executeJavaScript.mockImplementation((code: string) =>
      Promise.resolve(code.includes('HasUnsavedChanges') ? true : ''),
    )
    electron.dialog.showMessageBox.mockResolvedValue({ response: answer })
    saveRequested = new Promise(resolve =>
      win.webContents.send.mockImplementation((channel: string) => channel === 'menu-file-save' && resolve()),
    )
    return win
  }

  beforeEach(() => electron.ipcMain.removeAllListeners())

  it('ignores a save made in another window', async () => {
    const win = openUntitled(0)
    win.emit('close', closeEvent())
    await saveRequested
    electron.ipcMain.emit('file-saved-confirmation', { sender: {} }, { filePath: '/docs/other.podlite' })
    await flush()
    expect(win.close).not.toHaveBeenCalled()
    expect(listeners()).toEqual([1, 1])
  })

  it('closes after its own save', async () => {
    const win = openUntitled(0)
    win.emit('close', closeEvent())
    await saveRequested
    electron.ipcMain.emit('file-saved-confirmation', { sender: win.webContents }, { filePath: '/docs/new.podlite' })
    await flush()
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(listeners()).toEqual([0, 0])
  })

  it('stays open when its save is cancelled or fails', async () => {
    const win = openUntitled(0)
    win.emit('close', closeEvent())
    await saveRequested
    electron.ipcMain.emit('file-save-failed', { sender: win.webContents }, { filePath: '' })
    await flush()
    expect(win.close).not.toHaveBeenCalled()
    expect(listeners()).toEqual([0, 0])
  })

  it('asks once when close is repeated while waiting for the save', async () => {
    const win = openUntitled(0)
    win.emit('close', closeEvent())
    await saveRequested
    win.emit('close', closeEvent())
    win.emit('close', closeEvent())
    await flush()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(1)
    electron.ipcMain.emit('file-saved-confirmation', { sender: win.webContents }, { filePath: '/docs/new.podlite' })
    await flush()
    expect(win.close).toHaveBeenCalledTimes(1)
  })

  it('stays open on Cancel and asks again on the next close', async () => {
    const win = openUntitled(2)
    win.emit('close', closeEvent())
    await flush()
    expect(win.close).not.toHaveBeenCalled()
    expect(sent('menu-file-save')).toEqual([])
    win.emit('close', closeEvent())
    await flush()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('closes without saving on Discard', async () => {
    const win = openUntitled(1)
    win.emit('close', closeEvent())
    await flush()
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(sent('menu-file-save')).toEqual([])
  })

  it('closes without asking when nothing is unsaved', async () => {
    new Window({ id: 1 })
    const win = lastWindow()
    win.webContents.executeJavaScript.mockResolvedValue(false)
    win.emit('close', closeEvent())
    await flush()
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(win.close).toHaveBeenCalledTimes(1)
  })
})
