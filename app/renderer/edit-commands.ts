import { redo, selectAll, undo } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'

// Undo, Redo and Select All of the Edit menu on Linux (plan D-87, S10): the system's ready-made items do nothing there,
// so the shell sends them to the window. They act where the person was editing: the editor, by its own history and
// selection (the web engine's history is not the editor's), or a field of the page such as the find panel's, by the
// engine's command for that field as its keys do; anywhere else nothing changes.

export type EditName = 'undo' | 'redo' | 'selectAll'

export type EditDeps = {
  view: () => EditorView | null
  active: () => Element | null
  // the engine's editing command for the focused field (document.execCommand)
  exec: (command: 'undo' | 'redo') => void
}

export const runEdit = (name: EditName, deps: EditDeps): 'editor' | 'field' | 'none' => {
  const view = deps.view()
  const active = deps.active()
  if (view && active && view.contentDOM.contains(active)) {
    ;({ undo, redo, selectAll }[name](view))
    return 'editor'
  }
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    if (name === 'selectAll') active.select()
    else deps.exec(name)
    return 'field'
  }
  return 'none'
}

// A paste, a cut, an undo or a redo in a field of the find panel by the menu brings no key up, and the panel takes its
// query on key up or change (CodeMirror's search panel): the field is told it changed. Typing is left to the panel's own
// keys. (Measured on Linux: an Undo from the menu gave the field its old query and left the old matches, plan D-87.)
const told = new Set(['insertFromPaste', 'deleteByCut', 'historyUndo', 'historyRedo'])
export const findFieldChanged = (event: Event): HTMLInputElement | null => {
  const target = event.target
  const kind = (event as InputEvent).inputType ?? ''
  if (!(target instanceof HTMLInputElement) || !target.closest('.cm-search')) return null
  return told.has(kind) ? target : null
}
