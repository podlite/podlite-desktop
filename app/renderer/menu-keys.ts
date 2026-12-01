// The window's own key handler for the menu's shortcuts (plan D-81): on the systems where the menu does not get a key
// press while the web view holds the focus (Windows, probe D-72), the window catches the shortcuts of the shell's
// table and sends their command. It listens after the editor, takes only the table's commands with exactly their
// modifiers, and leaves every other key — the editor's search, undo, a key the editor already took — alone.
import { Platform } from '../platform/types'

export type KeyCommand = { id: string; shift: boolean; key: string }
type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat' | 'isComposing' | 'defaultPrevented'
>

// A Latin letter, a digit or a shortcut sign is compared as typed, as a Windows accelerator's virtual key is (AZERTY
// gives Ctrl+Z for Undo, not Close Window; Dvorak gives the period where QWERTY has E), with no second look at the
// physical key; any other character (a non-Latin layout) is compared by the physical key.
const keyOf = (e: KeyEventLike): string | undefined => {
  if (/^[a-z0-9.\\]$/i.test(e.key)) return e.key.toLowerCase()
  const code = e.code
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase()
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (code === 'Period') return '.'
  if (code === 'Backslash') return '\\'
  return undefined
}

export const commandFor = (e: KeyEventLike, commands: KeyCommand[]): string | undefined => {
  if (e.defaultPrevented || e.repeat || e.isComposing) return undefined
  // Ctrl alone, as the shortcuts are on the systems the handler runs on; any other modifier is another shortcut
  if (!e.ctrlKey || e.metaKey || e.altKey) return undefined
  const key = keyOf(e)
  return commands.find(c => c.key === key && c.shift === e.shiftKey)?.id
}

// listens on the window, after the page's own handlers; gives back the way to stop listening
export const listenForShortcuts = (
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  platform: Pick<Platform, 'menuCommand'>,
  commands: KeyCommand[],
  frozen: () => boolean,
): (() => void) => {
  const onKey = (e: KeyboardEvent) => {
    if (frozen()) return
    const id = commandFor(e, commands)
    if (!id) return
    e.preventDefault()
    platform.menuCommand(id)
  }
  target.addEventListener('keydown', onKey)
  return () => target.removeEventListener('keydown', onKey)
}
