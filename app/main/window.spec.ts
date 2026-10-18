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
