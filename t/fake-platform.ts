import { vi } from 'vitest'
import { Platform } from '../app/platform/types'

// a platform layer that touches nothing; tests replace the calls they look at
export const fakePlatform = (overrides: Partial<Platform> = {}): Platform => ({
  pathKind: 'posix',
  on: vi.fn(),
  off: vi.fn(),
  saveFile: vi.fn(() => Promise.resolve({ status: 'canceled' as const })),
  documentOpened: vi.fn(() => Promise.resolve({ generation: 1, version: 0 })),
  documentDeclined: vi.fn(),
  sessionState: vi.fn(),
  closeReady: vi.fn(),
  quitReady: vi.fn(),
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
  readTextFile: () => Promise.reject(new Error('no file')),
  writeTextFile: vi.fn(() => Promise.resolve()),
  writeBinaryFile: vi.fn(() => Promise.resolve()),
  exists: () => Promise.resolve(false),
  makeDir: vi.fn(() => Promise.resolve()),
  listDir: () => Promise.resolve([]),
  watchIncludes: vi.fn(() => Promise.resolve()),
  ...overrides,
})
