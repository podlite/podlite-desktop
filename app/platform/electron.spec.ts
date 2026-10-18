import { createElectronPlatform } from './electron'
import { Platform } from './types'

const fakeModules = () => {
  const ipcRenderer = {
    on: jest.fn(),
    removeListener: jest.fn(),
    send: jest.fn(),
    invoke: jest.fn((_channel: string, _payload?: unknown) => Promise.resolve('reply')),
  }
  const fs = {
    readFileSync: jest.fn(() => 'text'),
    writeFileSync: jest.fn(),
    statSync: jest.fn(() => ({ mtimeMs: 42 })),
    existsSync: jest.fn(() => true),
    mkdirSync: jest.fn(),
    readdirSync: jest.fn(() => [{ name: 'a.podlite', isDirectory: () => false, isFile: () => true }]),
  }
  const modules = {
    electron: { ipcRenderer, webUtils: { getPathForFile: () => '/dropped/a.png' } },
    fs,
    os: { homedir: () => '/home/alice' },
    process: { platform: 'darwin', cwd: () => '/work', env: { '=D:': 'D:\\dwork' } },
  }
  return { ipcRenderer, fs, requireModule: jest.fn((name: string) => modules[name]) }
}

describe('the Electron platform layer', () => {
  it('sends each window action to its channel', async () => {
    const { ipcRenderer, requireModule } = fakeModules()
    const platform: Platform = createElectronPlatform(requireModule)
    platform.saveFile({ content: 'x', filePath: '/a.podlite' })
    platform.saveFileAs({ content: 'x' })
    platform.setWindowTitle('a *')
    platform.openUrl('https://podlite.org')
    await platform.showMessageBox({ message: 'm' })
    await platform.showSaveDialog({ title: 'Save as' })
    await platform.readMediaAsDataUrl('/a.png')
    await platform.htmlToPdf('<p/>', {
      landscape: false,
      pageSize: 'A4',
      printBackground: true,
      printSelectionOnly: false,
      marginsType: 0,
    })
    expect(ipcRenderer.send.mock.calls).toEqual([
      ['save-file', { content: 'x', filePath: '/a.podlite' }],
      ['save-file-as', { content: 'x' }],
      ['set-title', 'a *'],
      ['on-open-url', 'https://podlite.org'],
    ])
    expect(ipcRenderer.invoke.mock.calls.map(call => call[0])).toEqual([
      'show-message-box',
      'show-save-dialog',
      'read-media-as-base64',
      'html-to-pdf',
    ])
    expect(ipcRenderer.invoke.mock.calls[0][1]).toEqual({ message: 'm' })
    expect(ipcRenderer.invoke.mock.calls[1][1]).toEqual({ title: 'Save as' })
    expect(ipcRenderer.invoke.mock.calls[2][1]).toBe('/a.png')
    expect(ipcRenderer.invoke.mock.calls[3][1]).toEqual({
      htmlData: '<p/>',
      pdfOptions: {
        landscape: false,
        pageSize: 'A4',
        printBackground: true,
        printSelectionOnly: false,
        marginsType: 0,
      },
    })
  })

  it('removes the same listener it added', () => {
    const { ipcRenderer, requireModule } = fakeModules()
    const platform = createElectronPlatform(requireModule)
    const listener = () => {}
    platform.on('file', listener)
    platform.off('file', listener)
    expect(ipcRenderer.on).toHaveBeenCalledWith('file', listener)
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('file', listener)
  })

  it('calls the file system with the arguments the interface used before', () => {
    const { fs, requireModule } = fakeModules()
    const platform = createElectronPlatform(requireModule)
    expect(platform.readTextFile('/a.podlite')).toBe('text')
    expect(platform.modifiedTime('/a.podlite')).toBe(42)
    expect(platform.exists('/a.podlite')).toBe(true)
    expect(platform.listDir('/kb')).toEqual([{ name: 'a.podlite', isDirectory: false, isFile: true }])
    platform.makeDir('/kb/media')
    platform.writeTextFile('/kb/a.html', '<p/>')
    const bytes = new Uint8Array([1, 2])
    platform.writeBinaryFile('/kb/media/a.png', bytes)
    expect(fs.statSync).toHaveBeenCalledWith('/a.podlite')
    expect(fs.existsSync).toHaveBeenCalledWith('/a.podlite')
    expect(fs.writeFileSync).toHaveBeenCalledWith('/kb/media/a.png', bytes)
    expect(fs.readFileSync).toHaveBeenCalledWith('/a.podlite', 'utf8')
    expect(fs.mkdirSync).toHaveBeenCalledWith('/kb/media', { recursive: true })
    expect(fs.readdirSync).toHaveBeenCalledWith('/kb', { withFileTypes: true })
    expect(fs.writeFileSync).toHaveBeenCalledWith('/kb/a.html', '<p/>')
  })

  it('passes the reply of a request back unchanged', async () => {
    const { requireModule } = fakeModules()
    expect(await createElectronPlatform(requireModule).readMediaAsDataUrl('/a.png')).toBe('reply')
  })

  it('gives no path for a dropped file when Electron cannot tell it', () => {
    const { requireModule } = fakeModules()
    const throwing = jest.fn((name: string) =>
      name === 'electron'
        ? {
            ipcRenderer: {},
            webUtils: {
              getPathForFile: () => {
                throw new Error('no path')
              },
            },
          }
        : requireModule(name),
    )
    expect(createElectronPlatform(throwing).pathForFile(new File([], 'a.png'))).toBeUndefined()
  })

  it('names the system kind from the process platform', () => {
    const { requireModule } = fakeModules()
    const windows = jest.fn((name: string) =>
      name === 'process' ? { platform: 'win32', cwd: () => 'C:\\work', env: {} } : requireModule(name),
    )
    expect(createElectronPlatform(windows).pathKind).toBe('win32')
  })

  it('reports the system, folders and dropped file paths', () => {
    const { requireModule } = fakeModules()
    const platform = createElectronPlatform(requireModule)
    expect(platform.pathKind).toBe('posix')
    expect(platform.homeDir()).toBe('/home/alice')
    expect(platform.cwd()).toBe('/work')
    expect(platform.driveCwd('D:')).toBe('D:\\dwork')
    expect(platform.pathForFile(new File([], 'a.png'))).toBe('/dropped/a.png')
  })
})
