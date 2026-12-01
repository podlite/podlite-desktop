import { windowTitle } from './title'
import { makePaths } from './paths'

const posix = makePaths('posix', () => '/work')

describe('the window title', () => {
  it('is the name without its extension, or [new], with a star while there are unsaved edits', () => {
    expect(windowTitle(posix, '/n/notes.podlite', false)).toBe('notes')
    expect(windowTitle(posix, '/n/notes.podlite', true)).toBe('notes *')
    expect(windowTitle(posix, '', false)).toBe('[new]')
    expect(windowTitle(posix, '', true)).toBe('[new] *')
  })
})
