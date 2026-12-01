import type { VideoLoader } from '../renderer/utils/image-src'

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

export type ShellListener<T = unknown> = (event: unknown, payload: T) => void

// how a save went; only 'saved' means the file holds the text. 'stale': the window had left the document meanwhile
export type SaveResult =
  | { status: 'saved'; filePath: string; generation: number; version: number; watching?: boolean }
  | { status: 'canceled' }
  | { status: 'failed'; message: string }
  | { status: 'stale' }

// The open document changed on disk. generation numbers the document the shell held then; version orders the states
// of that document, saves and changes alike, so a change seen before a save is known to be older than it.
export type DiskChange = { content: string; filePath: string; generation: number; version: number }

// the window took an offered document: its generation and version, and a change made on disk since the file was read
// watching false: the shell could not watch the file, and changes made outside will not be seen
export type Opened = { generation: number; version: number; changed?: DiskChange; watching?: boolean }

// a folder the shell watches for the preview: its changes come back as include-target-changed
export type WatchRoot = { path: string; recursive: boolean }

// what the interface may ask of the shell; a file call answers later, so the preview keeps what it has read
// in an include store (renderer/documents.ts)
export type Platform = {
  on<T>(channel: string, listener: ShellListener<T>): void
  off<T>(channel: string, listener: ShellListener<T>): void
  // without a path, or with saveAs, the shell asks where; generation is the document the window holds
  saveFile(request: { content: string; filePath: string; saveAs: boolean; generation: number }): Promise<SaveResult>
  documentOpened(offerId: number): Promise<Opened>
  // the window did not take an offered document (Cancel, a failed save): the file is free for another window
  documentDeclined(offerId: number): void
  // the page subscribed to every event of the shell: the shell may now ask it before a close, and it takes its documents
  pageReady(): Promise<void>
  // takes the documents the shell holds for the window again (after the window was frozen and passed them over)
  retakeFiles(): void
  // a menu command caught by the window's own key handler (where the menu does not get the keys)
  menuCommand(id: string): void
  // the shortcuts the window catches itself, and whether it does on this system
  keyCommands(): Promise<{ on: boolean; commands: { id: string; shift: boolean; key: string }[] }>
  // the window's answer about closing it (to close-requested): yes lets it close
  closeReady(request: number, ok: boolean): void
  // the window's answer to the quit question of one attempt (to quit-requested)
  quitReady(attempt: number, ok: boolean, reason?: string): void
  // what the window's editor shows now, for the session; generation is the document it shows it for
  sessionState(snapshot: { generation: number; seq: number; editorState: unknown }): void
  setWindowTitle(title: string): void
  openUrl(url: string): void
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>
  showSaveDialog(options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>
  // the shell prints the export page into a PDF with an A4 page and writes it to path (plan D-84)
  exportPdf(html: string, path: string): Promise<void>
  readMediaAsDataUrl(path: string): Promise<string | null>
  // the address the preview plays a local video from (file:// with the raw path in, the asset protocol out)
  mediaUrl(fileUrl: string): string
  // where the engine cannot play the asset protocol (WebKitGTK on Linux, plan D-87 R3): reads a local video into a Blob
  // through that address, asking admit with its size first; null when refused or failed
  loadVideo?: VideoLoader
  // where the engine gives a page an empty paste event for a picture (WebKitGTK, plan D-87 R4): the clipboard's picture
  // as a PNG data address, or null when it holds none
  readClipboardImage?: () => Promise<string | null>
  // writes a picture into media/ under a name not taken; gives back the name used
  saveMedia(dir: string, name: string, bytes: Uint8Array): Promise<string>
  // the path of a file in media/ (any depth) with this name and these bytes, or null
  findInMedia(dir: string, name: string, bytes: Uint8Array): Promise<string | null>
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
