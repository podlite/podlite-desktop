import { App } from './app'
import update from './update'
import log from 'electron-log'
import { protocol, shell } from 'electron'
import { fileURLToPath } from 'url'

const fs = require('fs')
const path = require('path')
const { BrowserWindow, app, ipcMain, dialog } = require('electron')
const setMainMenu = require('./menu').default

// // Handle creating/removing shortcuts on Windows when installing/uninstalling.
// if (squirrelStartup) {
//   app.quit();
// }

// https://github.com/electron/electron/issues/15958

if (!process.mas) {
  const gotTheLock = app.requestSingleInstanceLock()
  if (!gotTheLock) {
    app.quit()
  }
}

app.commandLine.appendArgument('enable-transparent-visuals')
app.commandLine.appendArgument('disable-gpu')
app.disableHardwareAcceleration()

const writeOrReport = (win, filePath: string, content: string): boolean => {
  try {
    fs.writeFileSync(filePath, content)
    return true
  } catch (error) {
    log.warn('cannot save file:', filePath, error.message)
    dialog
      .showMessageBox(win, { type: 'error', message: `Cannot save ${path.basename(filePath)}`, detail: error.message })
      .catch(() => {})
    return false
  }
}

ipcMain.on('save-file', async (event, { content, filePath }) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  // Mark window as saving to suppress file watcher self-trigger
  const appWindow = mainApp.windowsPull.getWinByBrowserWindow(win)
  if (appWindow) appWindow.markSaving()

  let targetPath = filePath
  if (!targetPath) {
    const saveDialogResult = await dialog.showSaveDialog(win, {})
    if (saveDialogResult.canceled) {
      ipcMain.emit('file-save-failed', event, { filePath })
      return
    }
    targetPath = saveDialogResult.filePath
  }
  if (!writeOrReport(win, targetPath, content)) {
    ipcMain.emit('file-save-failed', event, { filePath: targetPath })
    return
  }
  event.returnValue = 'pong'
  win.webContents.send('file-saved', { filePath: targetPath })
  // Send confirmation for window close handler
  ipcMain.emit('file-saved-confirmation', event, { filePath: targetPath })
})

// save windows in new filename
ipcMain.on('save-file-as', async (event, { content, filePath }) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const saveDialogResult = await dialog.showSaveDialog(win, { title: 'Save as' })
  if (saveDialogResult.canceled) {
    return
  }
  if (!writeOrReport(win, saveDialogResult.filePath, content)) return
  win.webContents.send('file-saved', { filePath: saveDialogResult.filePath })
})

ipcMain.on('open-dev', event => {
  const win = BrowserWindow.fromWebContents(event.sender)
  win.webContents.openDevTools({ mode: 'detach' })
})
ipcMain.on('set-title', (event, title) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  win.setTitle(title)
})
ipcMain.on('on-open-url', async (event, url: string) => {
  try {
    await shell.openExternal(url)
  } catch (e) {
    console.error('Failed to open URL:', url, e)
  }
})

ipcMain.on('close-window', event => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win) {
    win.close()
  }
})

ipcMain.on('log', (event, message) => {
  console.log(message)
})

const MEDIA_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

ipcMain.handle('read-media-as-base64', async (_event, absPath: string) => {
  try {
    const ext = absPath.split('.').pop()?.toLowerCase() || ''
    const mime = MEDIA_MIME[ext] || 'application/octet-stream'
    const buffer = await fs.promises.readFile(absPath)
    return `data:${mime};base64,${buffer.toString('base64')}`
  } catch (err) {
    log.warn('read-media-as-base64 failed:', absPath, (err as Error).message)
    return null
  }
})

// Handle show-save-dialog IPC call
ipcMain.handle('show-save-dialog', async (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  return await dialog.showSaveDialog(win, options)
})

// Handle show-message-box IPC call
ipcMain.handle('show-message-box', async (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  return await dialog.showMessageBox(win, options)
})

// Handle HTML to PDF conversion
ipcMain.handle('html-to-pdf', async (_event, { htmlData, pdfOptions }) => {
  let pdfWindow = null
  try {
    const htmlEncoded = encodeURIComponent(htmlData)
    pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: false, // Required for loading local resources (e.g. images)
      },
    })

    // Set up event listeners BEFORE loading the URL
    await new Promise((resolve, reject) => {
      pdfWindow.webContents.once('did-finish-load', () => {
        resolve(null)
      })
      pdfWindow.webContents.once('did-fail-load', (_event: any, errorCode: number, errorDescription: string) => {
        reject(new Error(`Failed to load HTML: ${errorDescription} (${errorCode})`))
      })
      // Now load the URL
      pdfWindow.loadURL(`data:text/html;charset=UTF-8,${htmlEncoded}`)
    })
    // Generate PDF
    const buffer = await pdfWindow.webContents.printToPDF(pdfOptions)
    return buffer
  } catch (error) {
    log.error('Error generating PDF:', error)
    throw error
  } finally {
    // Clean up the window
    if (pdfWindow && !pdfWindow.isDestroyed()) {
      pdfWindow.close()
    }
  }
})

app.on('save-file', () => console.log('app.save-file'))

app.on('window-all-closed', () => {
  // This is a Window's specific UX pattern
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
const mainApp = new App()

let initOpenFileQueue = []
// Attempt to bind file opening #2
app.on('will-finish-launching', () => {
  // Event fired When someone drags files onto the icon while your app is running
  app.on('open-file', (event, file) => {
    if (app.isReady() === false) {
      initOpenFileQueue.push(file)
    } else {
      mainApp.openFile({ id: 0, filePath: file })
    }
    event.preventDefault()
  })
})

if (process.platform === 'win32') {
  const filePath = process.argv[1]
  if (filePath) initOpenFileQueue.push(filePath)
}

app.on('second-instance', (event, argv) => {
  if (argv[3]) {
    mainApp.openFile({ id: 0, filePath: argv[3] })
  } else {
    log.info('no argv[3]')
    // TODO::
    // lastFocusedWin().focus();
  }
})
const installExtensions = async () => {
  // require('electron-debug')({
  //   showDevTools: true
  // });

  const installer = require('electron-devtools-installer')
  const forceDownload = Boolean(process.env.UPGRADE_EXTENSIONS)
  const extensions = ['REACT_DEVELOPER_TOOLS', 'REDUX_DEVTOOLS']

  for (const name of extensions) {
    try {
      await installer.default(installer[name], forceDownload) // eslint-disable-line babel/no-await-in-loop
    } catch (err) {}
  }
}
app.on('ready', async () => {
  console.log({ 'process.env.NODE_ENV': process.env.NODE_ENV })
  if (process.env.NODE_ENV === 'development') {
    // Install Dev Extensions
    console.log('installExtensions')
    // await installExtensions();
  }

  protocol.registerFileProtocol('file', (request, callback) => {
    // fileURLToPath handles percent-encoding and the POSIX/Windows path forms
    // correctly. The previous `replace('file:///', '')` stripped the leading
    // slash for absolute URLs (preview rendered `<img src="file:///…">` as a
    // relative path and the image went missing).
    try {
      callback(fileURLToPath(request.url))
    } catch (e) {
      log.error('file:// resolve failed', request.url, e)
      callback({ error: -2 } as any)
    }
  })

  setMainMenu(mainApp)
  // When files are queued (launched-with-file / dragged-onto-icon),
  // skip creation of a default blank window — the queued files take the slot.
  // Session-restore from app.json still proceeds so existing user windows are not lost.
  mainApp.run(initOpenFileQueue.length > 0).then(() => {
    // Rebuild menu after state is loaded (openInPreview may have changed)
    setMainMenu(mainApp)
  })
  if (initOpenFileQueue.length) {
    initOpenFileQueue.forEach(file => mainApp.openFile({ id: 0, filePath: file }, true))
  } else {
    console.log('openFileDialog(undefined, true)')
    //  openFileInReader(undefined, undefined, true)
    // openFileDialog(undefined, true)
  }
  update()
})

app.on('web-contents-created', (_event, contents) => {
  const openUrlExternally = async (urlToOpen: string) => {
    try {
      const protocol = new URL(urlToOpen).protocol
      if (protocol === 'http:' || protocol === 'https:' || protocol === 'file:') {
        await shell.openExternal(urlToOpen)
      }
    } catch (e) {
      console.error('Failed to open URL:', urlToOpen, e)
    }
  }

  // Replaces deprecated 'new-window' event removed in Electron 22
  contents.setWindowOpenHandler(({ url }) => {
    openUrlExternally(url)
    return { action: 'deny' }
  })

  contents.on('will-navigate', (event, url) => {
    event.preventDefault()
    openUrlExternally(url)
  })
})

app.once('before-quit', async () => {
  if (mainApp) {
    await mainApp.stop()
  }
})
