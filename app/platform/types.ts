export type DirEntry = { name: string; isDirectory: boolean; isFile: boolean }

export type MessageBoxOptions = {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning'
  buttons?: string[]
  defaultId?: number
  cancelId?: number
  message: string
  detail?: string
}

export type SaveDialogOptions = { defaultPath?: string; buttonLabel?: string; title?: string }

export type PdfOptions = {
  landscape: boolean
  pageSize: string
  printBackground: boolean
  printSelectionOnly: boolean
  marginsType: number
}

export type ShellListener<T = unknown> = (event: unknown, payload: T) => void

// a folder the shell watches for the preview: its changes come back as include-target-changed
export type WatchRoot = { path: string; recursive: boolean }

// what the interface may ask of the shell; a file call answers later, so the preview keeps what it has read
// in an include store (renderer/documents.ts)
export type Platform = {
  on<T>(channel: string, listener: ShellListener<T>): void
  off<T>(channel: string, listener: ShellListener<T>): void
  saveFile(request: { content: string; filePath: string }): void
  saveFileAs(request: { content: string }): void
  setWindowTitle(title: string): void
  openUrl(url: string): void
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>
  showSaveDialog(options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>
  htmlToPdf(html: string, options: PdfOptions): Promise<Uint8Array>
  readMediaAsDataUrl(path: string): Promise<string | null>
  homeDir(): string
  cwd(): string
  driveCwd(drive: string): string | undefined
  pathKind: 'posix' | 'win32'
  pathForFile(file: File): string | undefined
  readTextFile(path: string): Promise<string>
  writeTextFile(path: string, text: string): Promise<void>
  writeBinaryFile(path: string, bytes: Uint8Array): Promise<void>
  exists(path: string): Promise<boolean>
  makeDir(path: string): Promise<void>
  listDir(path: string): Promise<DirEntry[]>
  // Watches the roots for one document. A larger generation drops every earlier root, the current one adds,
  // a smaller one is refused. Resolves once the shell watches them and the interface hears what they send.
  watchIncludes(generation: number, roots: WatchRoot[]): Promise<void>
}
