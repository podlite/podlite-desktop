// @vitest-environment node
import { execFileSync } from 'child_process'
import * as nodePath from 'path'
import { makePaths } from './paths'

const POSIX = [
  '',
  '.',
  '/',
  '/a',
  '/a/b/',
  '/a//b/./c/..',
  '/../a',
  'a',
  'a/b',
  'a/../..',
  './a/b/',
  '/Users/alice/notes/day.podlite',
  '/home/bob/.config/podlite.json',
  '/tmp/archive.tar.gz',
  'media/photo.png',
  './',
  'a/../',
  '//a',
  '//',
]
const WIN32 = [
  'C:',
  'C:\\',
  'C:/',
  'C:a\\b',
  'C:\\Users\\alice\\notes\\day.podlite',
  'C:/Users/alice/notes/./day.podlite',
  'C:\\a\\..\\..\\b',
  'C:\\a\\b\\',
  'c:\\a/b\\c',
  '\\\\server\\share',
  '\\\\server\\share\\',
  '\\\\server\\share\\docs\\a.podlite',
  '//server/share/docs/../b.md',
  'D:\\.hidden',
  'D:\\archive.tar.gz',
  '.\\',
  'a\\..\\',
  '\\\\a',
  '\\\\.\\x\\y',
  '\\\\?\\C:\\a',
  '\\\\?\\x\\..\\y',
  '//./x/y',
  'C:.\\',
]

const kinds: Array<[string, string[], typeof nodePath.posix, ReturnType<typeof makePaths>]> = [
  ['POSIX', POSIX, nodePath.posix, makePaths('posix', () => process.cwd())],
  ['Windows', WIN32, nodePath.win32, makePaths('win32', () => 'D:\\work')],
]

describe.each(kinds)('%s paths agree with Node', (_name, samples, ref, paths) => {
  it.each(samples)('normalize %p', p => expect(paths.normalize(p)).toBe(ref.normalize(p)))
  it.each(samples)('dirname %p', p => expect(paths.dirname(p)).toBe(ref.dirname(p)))
  it.each(samples)('basename %p', p => expect(paths.basename(p)).toBe(ref.basename(p)))
  it.each(samples)('extname %p', p => expect(paths.extname(p)).toBe(ref.extname(p)))
  it.each(samples)('isAbsolute %p', p => expect(paths.isAbsolute(p)).toBe(ref.isAbsolute(p)))
  it.each(samples)('root %p', p => expect(paths.root(p)).toBe(ref.parse(p).root))
  it.each(samples)('basename without a suffix that is the whole name or its end %p', p => {
    expect(paths.basename(p, p)).toBe(ref.basename(p, p))
    expect(paths.basename(p, '.podlite')).toBe(ref.basename(p, '.podlite'))
  })
  it.each(samples)('join with a relative tail %p', p =>
    expect(paths.join(p, 'x', '../y.podlite')).toBe(ref.join(p, 'x', '../y.podlite')),
  )
})

const absolutePairs: Array<[string, string, typeof nodePath.posix]> = [
  ['/Users/alice/notes', 'media/a.png', nodePath.posix],
  ['/Users/alice/notes', '../b.podlite', nodePath.posix],
  ['/Users/alice/notes', '/etc/hosts', nodePath.posix],
  ['C:\\Users\\alice\\notes', 'media\\a.png', nodePath.win32],
  ['C:\\Users\\alice\\notes', '../b.podlite', nodePath.win32],
  ['C:\\Users\\alice\\notes', 'D:\\other', nodePath.win32],
  ['\\\\server\\share\\docs', 'sub/a.md', nodePath.win32],
]

// every combination of three parts, so edge cases are not left to the choice of samples
const TOKENS: Array<[string, string[]]> = [
  ['posix', ['', '/', 'a', '.', '..', '//', 'b.c', '.d', ':', ' ']],
  ['win32', ['', '\\', '/', 'a', '.', '..', 'C:', 'c:', '\\\\', 'b.c', 'x\\y', '.C:', ':', '?', ' ']],
]

describe.each(TOKENS)('%s paths agree with Node on every combination of parts', (kind, tokens) => {
  const ref = kind === 'win32' ? nodePath.win32 : nodePath.posix
  const paths = makePaths(kind === 'win32' ? 'win32' : 'posix', () => (kind === 'win32' ? 'C:\\work' : '/work'))
  const inputs = new Set<string>()
  for (const a of tokens) for (const b of tokens) for (const c of tokens) inputs.add(a + b + c)
  const mismatches = (check: (p: string) => [unknown, unknown]) =>
    Array.from(inputs).filter(p => {
      const [ours, node] = check(p)
      return ours !== node
    })
  it('normalize', () => expect(mismatches(p => [paths.normalize(p), ref.normalize(p)])).toEqual([]))
  it('dirname', () => expect(mismatches(p => [paths.dirname(p), ref.dirname(p)])).toEqual([]))
  it('basename', () => expect(mismatches(p => [paths.basename(p), ref.basename(p)])).toEqual([]))
  it('basename with a suffix', () =>
    expect(
      mismatches(p => [
        ['foo', 'c', '.c'].map(ext => paths.basename(p, ext)).join('|'),
        ['foo', 'c', '.c'].map(ext => ref.basename(p, ext)).join('|'),
      ]),
    ).toEqual([]))
  it('extname', () => expect(mismatches(p => [paths.extname(p), ref.extname(p)])).toEqual([]))
  it('isAbsolute', () => expect(mismatches(p => [paths.isAbsolute(p), ref.isAbsolute(p)])).toEqual([]))
  it('root', () => expect(mismatches(p => [paths.root(p), ref.parse(p).root])).toEqual([]))
  it('join', () => expect(mismatches(p => [paths.join(p, 'x'), ref.join(p, 'x')])).toEqual([]))
})

// the working directory as Node's POSIX functions see it: on Windows that is the current folder without its drive and
// with forward slashes, not process.cwd() itself
const posixCwd = () => nodePath.posix.resolve()
const pathsOf = (ref: typeof nodePath.posix) =>
  ref === nodePath.win32 ? makePaths('win32', () => 'D:\\work') : makePaths('posix', posixCwd)

describe('resolve and relative agree with Node for absolute bases', () => {
  it.each(absolutePairs)('resolve %p %p', (base, rel, ref) =>
    expect(pathsOf(ref).resolve(base, rel)).toBe(ref.resolve(base, rel)),
  )
  it.each(absolutePairs)('relative %p %p', (base, rel, ref) => {
    const target = ref.resolve(base, rel)
    expect(pathsOf(ref).relative(base, target)).toBe(ref.relative(base, target))
  })
})

describe('resolve agrees with Node, working directory included', () => {
  const posix = makePaths('posix', posixCwd)
  it.each([
    [['a']],
    [['../b']],
    [['']],
    [['.']],
    [['a/./b/']],
    [['/docs', 'a', '../b']],
    [['/docs', '/etc', 'x']],
  ])('POSIX %p', parts => expect(posix.resolve(...parts)).toBe(nodePath.posix.resolve(...parts)))

  const windowsCases: string[][] = [
    ['a'],
    ['..\\b'],
    ['\\a'],
    ['C:b'],
    ['D:b'],
    ['E:b'],
    ['C:\\x', '..\\y'],
    ['C:\\x', 'D:z'],
    ['D:\\docs', 'D:foo'],
    ['D:\\docs', '\\foo'],
    ['D:\\docs', 'sub/../a.podlite'],
    ['\\\\server\\share\\docs', '..\\..\\x'],
    ['\\\\server\\share', 'C:y'],
    ['//server/share/a', 'b'],
    ['c:b'],
    ['C:\\a', 'D:\\b', 'c'],
    ['C:\\a', '\\b', 'c'],
    ['d:\\docs', 'D:x'],
    ['', 'C:', ''],
  ]
  // Node reads the working directory of a Windows host; a child process with cwd replaced
  // gives the reference on any host
  const nodeWin32Resolve = (cases: string[][]): string[] =>
    JSON.parse(
      execFileSync(process.execPath, [
        '-e',
        'process.cwd = () => "C:\\\\work"; const p = require("path").win32;' +
          'console.log(JSON.stringify(JSON.parse(process.argv[1]).map(c => p.resolve(...c))))',
        JSON.stringify(cases),
      ]).toString(),
    )

  describe('Windows', () => {
    const win32 = makePaths('win32', () => 'C:\\work')
    const expected = nodeWin32Resolve(windowsCases)
    it.each(windowsCases.map((parts, i) => [parts, expected[i]]))('%p', (parts, want) =>
      expect(win32.resolve(...parts)).toBe(want),
    )
    it('takes the remembered folder of another drive when the shell knows it', () => {
      const withDrives = makePaths(
        'win32',
        () => 'C:\\work',
        // the environment of Windows reads names without case
        drive => (drive.toUpperCase() === 'D:' ? 'D:\\dwork' : undefined),
      )
      expect(withDrives.resolve('D:b')).toBe('D:\\dwork\\b')
      expect(withDrives.resolve('d:b')).toBe('d:\\dwork\\b')
      expect(withDrives.resolve('E:b')).toBe('E:\\b')
    })
    it('falls back to the working directory, then to the drive root, as Node does', () => {
      const wrongDrive = makePaths(
        'win32',
        () => 'C:\\work',
        () => 'E:\\x',
      )
      const emptySaved = makePaths(
        'win32',
        () => 'D:\\here',
        () => '',
      )
      expect(wrongDrive.resolve('D:b')).toBe('D:\\b')
      expect(emptySaved.resolve('D:b')).toBe('D:\\here\\b')
    })
  })
})

describe('helpers Node has no direct match for', () => {
  const posix = makePaths('posix', () => '/work')
  const win32 = makePaths('win32', () => 'D:\\work')
  it('tells whether a path lies inside a folder, comparing text as is', () => {
    expect(posix.isInside('/docs/media', '/docs/media/a.png')).toBe(true)
    expect(posix.isInside('/docs/media', '/docs/media')).toBe(true)
    expect(posix.isInside('/docs/media', '/docs/media2/a.png')).toBe(false)
    expect(win32.isInside('C:\\docs\\media', 'C:\\docs\\media\\a.png')).toBe(true)
    expect(win32.isInside('C:\\docs\\media', 'c:\\docs\\media\\a.png')).toBe(false)
  })
  it('names the file without its extension', () => {
    expect(win32.stem('C:\\notes\\day.podlite')).toBe('day')
    expect(posix.stem('/notes/.hidden')).toBe('.hidden')
  })
})
