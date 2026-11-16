import { Platform } from '../app/platform/types'

// a platform layer that touches nothing; tests replace the calls they look at
export const fakePlatform = (overrides: Partial<Platform> = {}): Platform => ({
  pathKind: 'posix',
  on: jest.fn(),
  off: jest.fn(),
  saveFile: jest.fn(),
  saveFileAs: jest.fn(),
  setWindowTitle: jest.fn(),
  openUrl: jest.fn(),
  showMessageBox: jest.fn(() => Promise.resolve({ response: 0 })),
  showSaveDialog: jest.fn(() => Promise.resolve({ canceled: true })),
  htmlToPdf: jest.fn(() => Promise.resolve(new Uint8Array())),
  readMediaAsDataUrl: jest.fn(() => Promise.resolve(null)),
  homeDir: () => '/home/user',
  cwd: () => '/work',
  driveCwd: () => undefined,
  pathForFile: () => undefined,
  readTextFile: () => {
    throw new Error('no file')
  },
  writeTextFile: jest.fn(),
  writeBinaryFile: jest.fn(),
  modifiedTime: () => {
    throw new Error('no file')
  },
  exists: () => false,
  makeDir: jest.fn(),
  listDir: () => [],
  ...overrides,
})
