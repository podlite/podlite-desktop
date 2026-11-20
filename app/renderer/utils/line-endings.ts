// A file keeps its line endings when it is edited. CodeMirror holds the text with LF and counts every line ending as one
// character; the window keeps the file's own bytes (the source) and lays each edit of the editor onto them: what the
// user did not touch stays byte for byte, in a file with mixed endings too, and text the user puts in takes the file's
// first line ending. A new document has none, so it gets LF.
import { Annotation, ChangeSet, Text } from '@codemirror/state'

// a transaction that puts a file's text in the editor as the file's own, not as an edit; it carries the bytes read
export const Loaded = Annotation.define<string>()

export const toLF = (text: string) => text.replace(/\r\n?/g, '\n')

// the file's bytes and the same text with LF, kept together so an edit does not normalize the whole text again
export interface Kept {
  source: string
  shown: string
}
export const kept = (source: string): Kept => ({ source, shown: toLF(source) })

// the first line ending of a text, in the order they come (not the most frequent one); LF when it has none
export const separator = (source: string) => source.match(/\r\n|\r|\n/)?.[0] ?? '\n'

// The source after one edit. Only the positions before the edit (fromA, toA) are used. Both positions count UTF-16 code
// units, as string indices and CodeMirror do: a CRLF is two units of the source and one of the editor, anything else one
// of each, so the way to a position jumps from one CRLF to the next. A lone CR left right before an LF where two pieces
// meet would join it into one CRLF and a line would go, so a CR goes between them (that one line ending becomes CRLF).
export const withEdit = (source: string, changes: ChangeSet): string => {
  const sep = separator(source)
  const out: string[] = []
  let at = 0
  let pos = 0
  let copied = 0
  const reach = (target: number) => {
    for (;;) {
      const crlf = source.indexOf('\r\n', at)
      const crlfPos = crlf < 0 ? Infinity : crlf - (at - pos)
      if (crlfPos >= target) {
        at += target - pos
        pos = target
        return at
      }
      at = crlf + 2
      pos = crlfPos + 1
    }
  }
  const push = (piece: string) => {
    if (!piece) return
    if (out.length > 0 && out[out.length - 1].endsWith('\r') && piece.startsWith('\n')) out.push('\r')
    out.push(piece)
  }
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const from = reach(fromA)
    const to = reach(toA)
    push(source.slice(copied, from))
    push(inserted.sliceString(0, inserted.length, sep))
    copied = to
  })
  push(source.slice(copied))
  return out.join('')
}

// One edit of the editor laid onto the kept text, checked against the editor's text before and after. When either check
// fails the kept text no longer says what the editor shows: the result is the editor's text (LF, as before line endings
// were kept), so what is saved is what is seen, and the error says which check failed. An edit after which the editor
// shows exactly the last text loaded takes that load's bytes: a late copy of the loaded text laid over the whole
// document, or a user who edits back to it, does not rewrite its line endings.
export const applyEdit = (
  now: Kept,
  loaded: Kept,
  before: Text,
  changes: ChangeSet,
  after: Text,
  edit: (source: string, changes: ChangeSet) => string = withEdit,
): Kept & { error?: string } => {
  const shown = after.toString()
  if (now.shown !== before.toString())
    return { source: shown, shown, error: 'the text kept for the file did not match the editor before an edit' }
  if (shown === loaded.shown) return { ...loaded }
  const next = edit(now.source, changes)
  if (toLF(next) !== shown)
    return { source: shown, shown, error: 'an edit laid onto the text kept for the file did not match the editor' }
  return { source: next, shown }
}
