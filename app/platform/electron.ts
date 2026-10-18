import { setPlatform } from '../renderer/platform'
import { DirEntry, Platform, ShellListener } from './types'

type RequireModule = {
  (name: 'electron'): typeof import('electron')
  (name: 'fs'): typeof import('fs')
  (name: 'os'): typeof import('os')
  (name: 'process'): NodeJS.Process
}

export const createElectronPlatform = (requireModule: RequireModule): Platform => {
  const { ipcRenderer, webUtils } = requireModule('electron')
  const fs = requireModule('fs')
  const os = requireModule('os')
  const proc = requireModule('process')
  const home = os.homedir()
  return {
    pathKind: proc.platform === 'win32' ? 'win32' : 'posix',
    on: <T>(channel: string, listener: ShellListener<T>) => {
      ipcRenderer.on(channel, listener)
    },
    off: <T>(channel: string, listener: ShellListener<T>) => {
      ipcRenderer.removeListener(channel, listener)
    },
    saveFile: request => ipcRenderer.send('save-file', request),
    saveFileAs: request => ipcRenderer.send('save-file-as', request),
    setWindowTitle: title => ipcRenderer.send('set-title', title),
    openUrl: url => ipcRenderer.send('on-open-url', url),
    showMessageBox: options => ipcRenderer.invoke('show-message-box', options),
    showSaveDialog: options => ipcRenderer.invoke('show-save-dialog', options),
    htmlToPdf: (htmlData, pdfOptions) => ipcRenderer.invoke('html-to-pdf', { htmlData, pdfOptions }),
    readMediaAsDataUrl: path => ipcRenderer.invoke('read-media-as-base64', path),
    homeDir: () => home,
    cwd: () => proc.cwd(),
    driveCwd: drive => proc.env[`=${drive}`],
    pathForFile: file => {
      try {
        return webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : undefined
      } catch {
        return undefined
      }
    },
    readTextFile: path => fs.readFileSync(path, 'utf8'),
    writeTextFile: (path, text) => fs.writeFileSync(path, text),
    writeBinaryFile: (path, bytes) => fs.writeFileSync(path, bytes),
    modifiedTime: path => fs.statSync(path).mtimeMs,
    exists: path => fs.existsSync(path),
    makeDir: path => fs.mkdirSync(path, { recursive: true }),
    listDir: (path): DirEntry[] =>
      fs
        .readdirSync(path, { withFileTypes: true })
        .map(entry => ({ name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile() })),
  }
}

declare const window: Window & { require: RequireModule }

export const startElectronPlatform = () => setPlatform(createElectronPlatform(window.require))
