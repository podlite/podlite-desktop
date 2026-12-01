import { history } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { findFieldChanged, runEdit, EditDeps } from './edit-commands'

// CodeMirror measures its text through ranges, which jsdom does not lay out (as App.window.spec.tsx)
Range.prototype.getClientRects ??= () => ([] as unknown) as DOMRectList
Range.prototype.getBoundingClientRect ??= () => new DOMRect()

describe('Undo, Redo and Select All of the Linux Edit menu', () => {
  afterEach(() => (document.body.innerHTML = ''))
  const editor = () => {
    const view = new EditorView({
      state: EditorState.create({ doc: 'one', extensions: [history()] }),
      parent: document.body,
    })
    view.dispatch({ changes: { from: 3, insert: ' two' } })
    return view
  }
  const deps = (view: EditorView | null, active: Element | null): EditDeps & { exec: ReturnType<typeof vi.fn> } => ({
    view: () => view,
    active: () => active,
    exec: vi.fn(),
  })

  it('in the editor: its own history and its whole text', () => {
    const view = editor()
    const d = deps(view, view.contentDOM)
    expect(runEdit('undo', d)).toBe('editor')
    expect(view.state.doc.toString()).toBe('one')
    runEdit('redo', d)
    expect(view.state.doc.toString()).toBe('one two')
    runEdit('selectAll', d)
    expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([0, 7])
    expect(d.exec).not.toHaveBeenCalled()
  })

  it('in a field of the page: the field is selected, its history is the engine command; the editor untouched', () => {
    const view = editor()
    const field = document.body.appendChild(document.createElement('input'))
    field.value = 'needle'
    const d = deps(view, field)
    expect(runEdit('selectAll', d)).toBe('field')
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 6])
    runEdit('undo', d)
    runEdit('redo', d)
    expect(d.exec.mock.calls).toEqual([['undo'], ['redo']])
    expect(view.state.doc.toString()).toBe('one two')
  })

  it('anywhere else (a button, the preview, nothing focused): nothing changes', () => {
    const view = editor()
    const button = document.body.appendChild(document.createElement('button'))
    for (const active of [button, null]) {
      const d = deps(view, active)
      expect(runEdit('undo', d)).toBe('none')
      expect(runEdit('selectAll', d)).toBe('none')
      expect(d.exec).not.toHaveBeenCalled()
    }
    expect(view.state.doc.toString()).toBe('one two')
    expect(view.state.selection.main.empty).toBe(true)
  })

  it('a paste, a cut, an undo or a redo in the find panel tells its field; typing, other fields and the editor do not', () => {
    const panel = document.body.appendChild(document.createElement('div'))
    panel.className = 'cm-search'
    const field = panel.appendChild(document.createElement('input'))
    const other = document.body.appendChild(document.createElement('input'))
    const input = (target: Element, inputType: string) => {
      const e = new Event('input', { bubbles: true })
      Object.defineProperty(e, 'inputType', { value: inputType })
      Object.defineProperty(e, 'target', { value: target })
      return e
    }
    expect(findFieldChanged(input(field, 'insertFromPaste'))).toBe(field)
    expect(findFieldChanged(input(field, 'deleteByCut'))).toBe(field)
    expect(findFieldChanged(input(field, 'historyUndo'))).toBe(field)
    expect(findFieldChanged(input(field, 'historyRedo'))).toBe(field)
    expect(findFieldChanged(input(field, 'deleteContentBackward'))).toBeNull()
    expect(findFieldChanged(input(field, 'insertText'))).toBeNull()
    expect(findFieldChanged(input(other, 'insertFromPaste'))).toBeNull()
    expect(findFieldChanged(input(other, 'historyUndo'))).toBeNull()
    expect(findFieldChanged(input(document.body, 'insertFromPaste'))).toBeNull()
  })
})
