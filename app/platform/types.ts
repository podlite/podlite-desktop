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

// what the interface may ask of the shell; file calls are synchronous only while the preview reads includes synchronously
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
  readTextFile(path: string): string
  writeTextFile(path: string, text: string): void
  writeBinaryFile(path: string, bytes: Uint8Array): void
  modifiedTime(path: string): number
  exists(path: string): boolean
  makeDir(path: string): void
  listDir(path: string): DirEntry[]
}
