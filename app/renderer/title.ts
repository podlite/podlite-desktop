import { Paths } from './paths'

// the window's title: the document's name without its extension, or [new], and a star while there are unsaved edits
export const windowTitle = (paths: Paths, filePath: string, dirty: boolean): string =>
  `${filePath ? paths.stem(filePath) : '[new]'}${dirty ? ' *' : ''}`
