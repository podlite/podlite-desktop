// Files dropped on the window on Linux (plan D-87, R4): WebKitGTK gives the page no files from a drop (WebKit bug
// 323277), so the shell passes their paths and the point of release (src-tauri/src/drop.rs). The page reads each file,
// and the editor under that point gets them as a drop of its own: its picture handler stores pictures in media/
// (saveAsset, the picture at the caret, as on macOS and Windows), CodeMirror puts a text file's text at the point.
// Nothing happens over the preview or anywhere but the editor, nor when the document or the editor changed, or the
// point left the editor, while the files were read.

export type Dropped = { paths: string[]; x: number; y: number }

// the editor's handlers choose by type: the pictures its drop handler takes (imagePaste.js: PNG, JPEG, GIF, WebP, SVG)
// by their type; any other file is read as text by CodeMirror
const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
}
export const typeOf = (name: string) => TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? ''

const bytesOf = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), c => c.charCodeAt(0))

export type DropTarget = { contentDOM: HTMLElement }

export type DropDeps = {
  at: (x: number, y: number) => Element | null
  editor: () => DropTarget | null
  read: (path: string) => Promise<string | null>
  document: () => string
  // the editor's text as it is now (its document object): changed while the files were read — nothing is given
  version: () => unknown
  name: (path: string) => string
  // hands the files to the editor's content as a drop at the point
  give: (target: DropTarget, files: File[], x: number, y: number) => void
}

const inside = (deps: DropDeps, target: DropTarget, x: number, y: number) => {
  const under = deps.at(x, y)
  return !!under && target.contentDOM.isConnected && target.contentDOM.contains(under)
}

// true when the editor got the files
export const passDrop = async ({ paths, x, y }: Dropped, deps: DropDeps): Promise<boolean> => {
  const target = deps.editor()
  if (!target || !inside(deps, target, x, y)) return false
  const document = deps.document()
  const version = deps.version()
  const files: File[] = []
  for (const path of paths) {
    const dataUrl = await deps.read(path).catch(() => null)
    if (!dataUrl) continue
    const name = deps.name(path)
    files.push(new File([bytesOf(dataUrl)], name, { type: typeOf(name) }))
  }
  if (
    !files.length ||
    deps.editor() !== target ||
    deps.document() !== document ||
    deps.version() !== version ||
    !inside(deps, target, x, y)
  )
    return false
  deps.give(target, files, x, y)
  return true
}

// the drop the editor's own handlers take, as the page would have got it
export const giveAsDrop = (target: DropTarget, files: File[], x: number, y: number) => {
  const data = new DataTransfer()
  for (const file of files) data.items.add(file)
  target.contentDOM.dispatchEvent(
    new DragEvent('drop', { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }),
  )
}
