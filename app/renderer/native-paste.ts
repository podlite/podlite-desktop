// A picture pasted into the editor on Linux (plan D-87, R4; the owner's choice «Б», 27.11): WebKitGTK gives the page an
// empty paste event for a picture. When a paste a person made (a trusted event) in the editor comes with nothing in it,
// the shell reads the clipboard's picture (src-tauri/src/clipboard.rs), and the editor gets it as a paste of its own:
// its handler stores it in media/ under a name by the time (saveAsset). A paste with anything in it is left to the
// editor as it is; nothing is read for a paste elsewhere or one the page made itself.

export type PasteDeps = {
  editor: () => { contentDOM: HTMLElement } | null
  read: () => Promise<string | null>
  document: () => string
  // hands the picture to the editor's content as a paste
  give: (contentDOM: HTMLElement, picture: File) => void
}

const bytesOf = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), c => c.charCodeAt(0))

// true when the paste is taken over (the event is stopped, the shell asked)
export const takeEmptyPaste = (event: ClipboardEvent, deps: PasteDeps): boolean => {
  const editor = deps.editor()
  const target = event.target
  if (!event.isTrusted || !editor || !(target instanceof Node) || !editor.contentDOM.contains(target)) return false
  if ((event.clipboardData?.types.length ?? 0) > 0) return false
  event.preventDefault()
  event.stopImmediatePropagation()
  const document = deps.document()
  void deps.read().then(
    dataUrl => {
      if (!dataUrl || deps.editor() !== editor || deps.document() !== document) return
      deps.give(editor.contentDOM, new File([bytesOf(dataUrl)], 'image.png', { type: 'image/png' }))
    },
    () => {},
  )
  return true
}

// the paste the editor's own handler takes, as the page would have got it
export const giveAsPaste = (contentDOM: HTMLElement, picture: File) => {
  const data = new DataTransfer()
  data.items.add(picture)
  contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}
