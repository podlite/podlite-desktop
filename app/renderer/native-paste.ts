// A picture pasted into the editor on Linux (plan D-87, R4; the owner's choice «Б», 27.11): WebKitGTK gives the page no
// file for a picture — an empty paste for a picture alone, only text/html for a picture copied with text, as a browser
// copies an image (measured 27.11, probes/d87/clip-mixed.c). When a paste a person made (a trusted event) in the editor
// comes with no file and no plain text, the shell reads the clipboard's picture (src-tauri/src/clipboard.rs) and the
// editor gets it as a paste of its own: its handler stores it in media/ under a name by the time (saveAsset), as on
// macOS and Windows; with no picture there, the editor gets what the paste held. A paste with a file or plain text is
// left to the editor as it is; nothing is read for a paste elsewhere or one the page made itself.

export type PasteDeps = {
  editor: () => { contentDOM: HTMLElement } | null
  read: () => Promise<string | null>
  document: () => string
  // the editor's text as it is now (its document object): any change while the shell reads, an edit or a reload from
  // disk at the same path, makes the picture go nowhere
  version: () => unknown
  // hands the picture, or what the paste held, to the editor's content as a paste
  give: (contentDOM: HTMLElement, data: File | Record<string, string>) => void
}

const bytesOf = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), c => c.charCodeAt(0))

// true when the paste is taken over (the event is stopped, the shell asked)
export const takeEmptyPaste = (event: ClipboardEvent, deps: PasteDeps): boolean => {
  const editor = deps.editor()
  const target = event.target
  if (!event.isTrusted || !editor || !(target instanceof Node) || !editor.contentDOM.contains(target)) return false
  const held = event.clipboardData
  if (held && (held.files.length > 0 || held.types.includes('text/plain'))) return false
  // what the paste held, kept now: the event's data is gone once it has passed
  const strings: Record<string, string> = {}
  for (const type of held?.types ?? []) if (type !== 'Files') strings[type] = held!.getData(type)
  event.preventDefault()
  event.stopImmediatePropagation()
  const document = deps.document()
  const version = deps.version()
  void deps.read().then(
    dataUrl => {
      if (deps.editor() !== editor || deps.document() !== document || deps.version() !== version) return
      if (dataUrl) deps.give(editor.contentDOM, new File([bytesOf(dataUrl)], 'image.png', { type: 'image/png' }))
      else if (Object.keys(strings).length) deps.give(editor.contentDOM, strings)
    },
    () => {},
  )
  return true
}

// the paste the editor's own handlers take, as the page would have got it
export const giveAsPaste = (contentDOM: HTMLElement, held: File | Record<string, string>) => {
  const data = new DataTransfer()
  if (held instanceof File) data.items.add(held)
  else for (const [type, value] of Object.entries(held)) data.setData(type, value)
  contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}
