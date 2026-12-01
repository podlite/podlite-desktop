import { describe, expect, it } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makePaths } from './paths'
import { fileUrl } from './file-url'

// Node itself is the reference: the address must be the one url.pathToFileURL gives for the same kind of system
const posix = makePaths('posix', () => '/work')
const win32 = makePaths('win32', () => 'C:\\work')

const posixPaths = [
  '/notes/a.podlite',
  '/notes/a b#?%.png',
  '/notes/[x]~|^"<>`{}.png',
  '/notes/tab\there\nline\rend',
  '/notes/\u03b4\u03bf\u03ba\u03b9\u03bc\u03ae \u00e9 \u20ac \u{1F600}.png',
  "/notes/!$&'()*+,;=:@-._.png",
  '/notes/back\\slash',
  '/notes/a%20b/100%.mp4',
  '/notes/sub/',
  '/notes/a/../b/./c//d',
]
const win32Paths = [
  'C:\\notes\\a b\\x.png',
  'c:\\notes\\x.png',
  'C:/notes/mixed\\x.png',
  'D:\\notes\\[x]~|#?%.png',
  'C:\\notes\\a%20b\\\u00fc.mp4',
  'C:\\notes\\sub\\',
  'C:\\notes\\a\\..\\b\\.\\c',
  '\\\\server\\share\\notes\\a b.png',
  '\\\\SERVER\\Share\\a',
  '\\\\m\u00fcller\\share\\a.png',
  '\\\\server\\share\\a\\..\\b',
  '\\\\?\\C:\\notes\\a.png',
  '\\\\?\\UNC\\server\\share\\a.png',
]

describe('the address of a path is the one Node gives', () => {
  it.each(posixPaths)('POSIX %j', path => {
    const url = fileUrl(posix, path)
    expect(url).toBe(pathToFileURL(path, { windows: false }).href)
    expect(fileURLToPath(url!, { windows: false })).toBe(
      fileURLToPath(pathToFileURL(path, { windows: false }), { windows: false }),
    )
  })
  it.each(win32Paths)('Windows %j', path => {
    const url = fileUrl(win32, path)
    expect(url).toBe(pathToFileURL(path, { windows: true }).href)
    expect(fileURLToPath(url!, { windows: true })).toBe(
      fileURLToPath(pathToFileURL(path, { windows: true }), { windows: true }),
    )
  })
  it('writes a literal %20 in a name so that it reads back as %20', () => {
    expect(fileUrl(posix, '/n/a%20b.png')).toBe('file:///n/a%2520b.png')
    expect(fileURLToPath(fileUrl(win32, 'C:\\n\\a%20b.png')!, { windows: true })).toBe('C:\\n\\a%20b.png')
  })
})

describe('the root of a drive, and the POSIX root', () => {
  // Node gives file:///C:// for C:\, which reads back as C:\\ (two separators); the root keeps one
  it.each(['C:\\', 'C:/', 'c:\\'])('%j', path => {
    const url = fileUrl(win32, path)!
    expect(url).toBe(`file:///${path[0]}:/`)
    expect(fileURLToPath(url, { windows: true })).toBe(`${path[0]}:\\`)
  })
  // Node on a Windows machine gives file://// for the POSIX root: it compares the last character with its own separator
  it('"/"', () => expect(fileUrl(posix, '/')).toBe('file:///'))
})

describe('no address for what is not an absolute path of a file', () => {
  it.each([
    [posix, ''],
    [posix, 'notes/a.podlite'],
    [posix, './a'],
    [win32, ''],
    [win32, 'notes\\a.podlite'],
    [win32, 'C:notes\\a'],
    [win32, '\\notes\\a'],
    [win32, '\\\\?\\Volume{x}\\a'],
    [win32, '\\\\.\\C:\\a'],
  ])('%#: %j', (paths, path) => expect(fileUrl(paths, path)).toBeNull())
})
