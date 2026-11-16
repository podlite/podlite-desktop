import { vi } from 'vitest'
import { Platform } from '../app/platform/types'

// a platform layer that touches nothing; tests replace the calls they look at
export const fakePlatform = (overrides: Partial<Platform> = {}): Platform => ({
  pathKind: 'posix',
  on: vi.fn(),
  off: vi.fn(),
  saveFile: vi.fn(),
  saveFileAs: vi.fn(),
  setWindowTitle: vi.fn(),
  openUrl: vi.fn(),
  showMessageBox: vi.fn(() => Promise.resolve({ response: 0 })),
  showSaveDialog: vi.fn(() => Promise.resolve({ canceled: true })),
  htmlToPdf: vi.fn(() => Promise.resolve(new Uint8Array())),
  readMediaAsDataUrl: vi.fn(() => Promise.resolve(null)),
  homeDir: () => '/home/user',
  cwd: () => '/work',
  driveCwd: () => undefined,
  pathForFile: () => undefined,
  readTextFile: () => {
    throw new Error('no file')
  },
  writeTextFile: vi.fn(),
  writeBinaryFile: vi.fn(),
  modifiedTime: () => {
    throw new Error('no file')
  },
  exists: () => false,
  makeDir: vi.fn(),
  listDir: () => [],
  ...overrides,
})
