import { commandFor, KeyCommand, listenForShortcuts } from './menu-keys'

// the shell's table as it sends it on Windows (menu_spec.rs key_commands)
const commands: KeyCommand[] = [
  { id: 'file-new', shift: false, key: 'n' },
  { id: 'file-open', shift: false, key: 'o' },
  { id: 'menu-file-save', shift: false, key: 's' },
  { id: 'menu-file-save-as', shift: true, key: 's' },
  { id: 'file-close-window', shift: false, key: 'w' },
  { id: 'view-preview-toggle', shift: false, key: '\\' },
  { id: 'view-halfpreview-toggle', shift: false, key: '.' },
]
const press = (key: string, code: string, more: Partial<KeyboardEventInit> = {}) =>
  new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true, ...more })

describe('the window shortcuts where the menu does not get the keys', () => {
  it.each([
    ['Ctrl+S', press('s', 'KeyS'), 'menu-file-save'],
    ['Ctrl+Shift+S', press('S', 'KeyS', { shiftKey: true }), 'menu-file-save-as'],
    ['Ctrl+\\', press('\\', 'Backslash'), 'view-preview-toggle'],
    ['Ctrl+.', press('.', 'Period'), 'view-halfpreview-toggle'],
    ['AZERTY Ctrl+Z (the physical W) is not Close Window', press('z', 'KeyW'), undefined],
    ['AZERTY Ctrl+W (the physical Z) is Close Window', press('w', 'KeyZ'), 'file-close-window'],
    ['Dvorak: the period on the physical E toggles half preview', press('.', 'KeyE'), 'view-halfpreview-toggle'],
    ['Dvorak: v on the physical period is nothing', press('v', 'Period'), undefined],
    ['a non-Latin layout: Ctrl+ы on the physical S saves', press('ы', 'KeyS'), 'menu-file-save'], // check-tests: layout input
    [
      'a non-Latin layout: Ctrl+ю on the physical period toggles half preview', // check-tests: layout input
      press('ю', 'Period'), // check-tests: layout input
      'view-halfpreview-toggle',
    ],
    ['the editor search Ctrl+F is not the handler’s', press('f', 'KeyF'), undefined],
    ['Ctrl+Alt+\\ is another shortcut', press('\\', 'Backslash', { altKey: true }), undefined],
    ['Ctrl+Meta+S is another shortcut', press('s', 'KeyS', { metaKey: true }), undefined],
    ['Ctrl+Shift+N is another shortcut', press('N', 'KeyN', { shiftKey: true }), undefined],
    ['a held key repeats nothing', press('n', 'KeyN', { repeat: true }), undefined],
    ['a key in an input method composition', press('s', 'KeyS', { isComposing: true }), undefined],
    ['S without Ctrl', press('s', 'KeyS', { ctrlKey: false }), undefined],
  ])('%s', (_name, event, id) => {
    expect(commandFor(event, commands)).toBe(id)
  })

  it('listens after the page: a key an element took is left alone; a taken shortcut is sent once and kept from the page', () => {
    const menuCommand = vi.fn()
    let frozen = false
    const stop = listenForShortcuts(window, { menuCommand }, commands, () => frozen)
    const editor = document.body.appendChild(document.createElement('div'))
    editor.addEventListener('keydown', e => {
      if (e.key === 'o') e.preventDefault()
    })
    try {
      editor.dispatchEvent(press('o', 'KeyO'))
      expect(menuCommand).not.toHaveBeenCalled()
      const save = press('s', 'KeyS')
      editor.dispatchEvent(save)
      expect(menuCommand.mock.calls).toEqual([['menu-file-save']])
      expect(save.defaultPrevented).toBe(true)
      frozen = true
      editor.dispatchEvent(press('s', 'KeyS'))
      expect(menuCommand).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      editor.remove()
    }
    window.dispatchEvent(press('s', 'KeyS'))
    expect(menuCommand).toHaveBeenCalledTimes(1)
  })
})
