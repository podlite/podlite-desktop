jest.mock('electron', () => ({
  app: {
    getPath: () => require('path').join(require('os').tmpdir(), 'podlite-desktop-app-spec'),
    once: jest.fn(),
  },
  dialog: {},
  BrowserWindow: class {},
}))
jest.mock('./window', () => {
  const { EventEmitter } = require('events')
  class Window {
    id: number
    filePath: string
    browserWindow = Object.assign(new EventEmitter(), {
      webContents: { executeJavaScript: () => Promise.resolve(undefined) },
      getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      isMaximized: () => false,
      isFullScreen: () => false,
    })
    constructor(options) {
      this.id = options.id
      this.filePath = options.filePath
    }
    isExist() {
      return true
    }
  }
  return { Window }
})

import { App } from './app'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

jest.spyOn(console, 'log').mockImplementation(() => {})

afterAll(() => fs.rmSync(path.join(os.tmpdir(), 'podlite-desktop-app-spec'), { recursive: true, force: true }))

describe('window registry', () => {
  it('keeps a window whose close was cancelled', async () => {
    const app = new App()
    await app.createWindow({ id: 1 }, true)
    app.windowsPull.all()[0].browserWindow.emit('close')
    expect(app.windowsPull.all()).toHaveLength(1)
  })

  it('forgets a closed window and saves the session without it', async () => {
    const app = new App()
    const stored = new Promise<{ windows: Array<{ id: number }> }>(resolve =>
      jest.spyOn(app, 'store').mockImplementation((_name, state) => {
        resolve(state)
        return Promise.resolve(0)
      }),
    )
    await app.createWindow({ id: 1, filePath: '/docs/a.podlite' }, true)
    await app.createWindow({ id: 2, filePath: '/docs/b.podlite' }, true)
    const first = app.windowsPull.all().find(w => w.id === 1).browserWindow
    first.emit('close')
    first.emit('closed')
    expect(app.windowsPull.all().map(w => w.id)).toEqual([2])
    expect((await stored).windows.map(w => w.id)).toEqual([2])
  })

  it('keeps closing windows in the session while the app quits', async () => {
    const app = new App()
    await app.createWindow({ id: 1 }, true)
    app.quitting = true
    const win = app.windowsPull.all()[0].browserWindow
    win.emit('close')
    win.emit('closed')
    expect(app.windowsPull.all()).toHaveLength(1)
  })
})
