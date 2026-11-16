import {
  onIncludeTargetChanged,
  makeExpandPaths,
  makeIncludeReader,
  pathToOpen,
  resolveFileLink,
  saveAsset,
  IncludeCache,
} from './documents'
import { makePaths } from './paths'

const posix = makePaths('posix', () => '/work')
const win32 = makePaths('win32', () => 'D:\\work')

const memoryFiles = (initial: Record<string, string>) => {
  const files = new Map(Object.entries(initial).map(([p, text]) => [p, { text, mtime: 1 }]))
  const dirs = new Set<string>()
  const reads: string[] = []
  const written = new Map<string, Uint8Array>()
  return {
    files,
    dirs,
    reads,
    written,
    modifiedTime: (p: string) => {
      const f = files.get(p)
      if (!f) throw new Error(`ENOENT: ${p}`)
      return f.mtime
    },
    readTextFile: (p: string) => {
      reads.push(p)
      const f = files.get(p)
      if (!f) throw new Error(`ENOENT: ${p}`)
      return f.text
    },
    listDir: (dir: string) => {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`
      const names = new Map<string, boolean>()
      for (const p of files.keys()) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        names.set(slash === -1 ? rest : rest.slice(0, slash), slash !== -1)
      }
      return Array.from(names, ([name, isDirectory]) => ({ name, isDirectory, isFile: !isDirectory }))
    },
    exists: (p: string) => files.has(p) || written.has(p),
    makeDir: (p: string) => {
      dirs.add(p)
    },
    writeBinaryFile: (p: string, bytes: Uint8Array) => {
      written.set(p, bytes)
    },
    pathForFile: (_file: File): string | undefined => undefined,
    showMessageBox: jest.fn(() => Promise.resolve({ response: 0 })),
  }
}

const emptyCache = (): IncludeCache => new Map()

const imageFile = (name: string, type = 'image/png') =>
  Object.assign(new Blob([new Uint8Array([1, 2, 3])], { type }), {
    name,
    lastModified: 0,
    arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
  })

describe('file links', () => {
  it('resolves a relative link against the document folder', () => {
    expect(resolveFileLink(posix, 'file:b.podlite', '/notes/a.podlite', '/home/alice')).toBe('file:///notes/b.podlite')
  })
  it('resolves a relative link for a Windows document', () => {
    expect(resolveFileLink(win32, 'file:sub/b.podlite', 'C:\\notes\\a.podlite', null)).toBe(
      'file://C:\\notes\\sub\\b.podlite',
    )
  })
  it('expands ~ to the home folder when one is given', () => {
    expect(resolveFileLink(posix, 'file:~/x.podlite', '/notes/a.podlite', '/home/alice')).toBe(
      'file:///home/alice/x.podlite',
    )
  })
  it('leaves ~ alone when no home folder is given', () => {
    expect(resolveFileLink(posix, 'file:~/x.podlite', '/notes/a.podlite', null)).toBe('file:~/x.podlite')
  })
  it('leaves absolute and non-file links alone', () => {
    expect(resolveFileLink(posix, 'file:/etc/hosts', '/notes/a.podlite', null)).toBe('file:/etc/hosts')
    expect(resolveFileLink(posix, 'https://podlite.org', '/notes/a.podlite', null)).toBe('https://podlite.org')
  })
  it('turns an image path into a file url next to the document', () => {
    expect(pathToOpen(posix, 'media/a.png', '/notes/a.podlite')).toEqual({
      isRemote: false,
      path: 'file:///notes/media/a.png',
    })
    expect(pathToOpen(posix, 'https://x.org/a.png', '/notes/a.podlite')).toEqual({
      isRemote: true,
      path: 'https://x.org/a.png',
    })
  })
})

describe('reading an included file', () => {
  it('reads once and serves the cached text while the file is unchanged', () => {
    const files = memoryFiles({ '/notes/inc.podlite': '=para one' })
    const read = makeIncludeReader(posix, files, emptyCache())
    expect(read('inc.podlite', '/notes')).toBe('=para one')
    expect(read('inc.podlite', '/notes')).toBe('=para one')
    expect(files.reads).toEqual(['/notes/inc.podlite'])
  })
  it('reads again after the file changed', () => {
    const files = memoryFiles({ '/notes/inc.podlite': '=para one' })
    const read = makeIncludeReader(posix, files, emptyCache())
    read('/notes/inc.podlite')
    files.files.set('/notes/inc.podlite', { text: '=para two', mtime: 2 })
    expect(read('/notes/inc.podlite')).toBe('=para two')
  })
  it('gives null for a file that cannot be read', () => {
    const read = makeIncludeReader(posix, memoryFiles({}), emptyCache())
    expect(read('missing.podlite', '/notes')).toBeNull()
  })
})

describe('a changed file on disk', () => {
  it('drops the cached text of an include target and every pattern result', () => {
    const cache: IncludeCache = new Map([['/notes/inc.podlite', { source: 'x', mtime: 1 }]])
    const patterns = new Map([['/notes|*.podlite', ['/notes/inc.podlite']]])
    expect(onIncludeTargetChanged(posix, cache, patterns, '/notes/./inc.podlite')).toBe(true)
    expect(cache.size).toBe(0)
    expect(patterns.size).toBe(0)
  })
  it('drops pattern results for a new file that was never read', () => {
    const cache: IncludeCache = new Map([['/notes/inc.podlite', { source: 'x', mtime: 1 }]])
    const patterns = new Map([['/notes|*.podlite', ['/notes/inc.podlite']]])
    expect(onIncludeTargetChanged(posix, cache, patterns, '/notes/new.podlite')).toBe(true)
    expect(cache.size).toBe(1)
    expect(patterns.size).toBe(0)
  })
  it('ignores a file that cannot be included', () => {
    const cache: IncludeCache = new Map([['/notes/inc.podlite', { source: 'x', mtime: 1 }]])
    const patterns = new Map([['/notes|*.podlite', ['/notes/inc.podlite']]])
    expect(onIncludeTargetChanged(posix, cache, patterns, '/notes/photo.png')).toBe(false)
    expect(cache.size).toBe(1)
    expect(patterns.size).toBe(1)
  })
})

describe('expanding an include pattern', () => {
  const files = memoryFiles({
    '/kb/2026/04/a.podlite': '',
    '/kb/2026/04/b.md': '',
    '/kb/2026/05/c.podlite': '',
    '/kb/2026/05/.hidden.podlite': '',
  })
  it('matches files in one folder', () => {
    expect(makeExpandPaths(posix, files, new Map())('2026/04/*.podlite', '/kb')).toEqual(['/kb/2026/04/a.podlite'])
  })
  it('matches files in nested folders and skips hidden ones', () => {
    expect(makeExpandPaths(posix, files, new Map())('**/*.podlite', '/kb').sort()).toEqual([
      '/kb/2026/04/a.podlite',
      '/kb/2026/05/c.podlite',
    ])
  })
  it('serves a repeated pattern from the cache', () => {
    const cache = new Map<string, string[]>()
    const listDir = jest.fn(files.listDir)
    const expand = makeExpandPaths(posix, { listDir }, cache)
    expand('2026/04/*.podlite', '/kb')
    const calls = listDir.mock.calls.length
    expand('2026/04/*.podlite', '/kb')
    expect(listDir.mock.calls.length).toBe(calls)
  })
})

describe('saving a pasted or dropped image', () => {
  const now = new Date(2026, 10, 11, 9, 5, 7)
  it('asks to save the document first when it has no path', async () => {
    const files = memoryFiles({})
    expect(await saveAsset(posix, files, imageFile('a.png'), 'paste', '', now)).toBeNull()
    expect(files.showMessageBox).toHaveBeenCalledTimes(1)
    expect(files.written.size).toBe(0)
  })
  it('names a pasted image by the time', async () => {
    const files = memoryFiles({})
    expect(await saveAsset(posix, files, imageFile('', 'image/jpeg'), 'paste', '/notes/a.podlite', now)).toBe(
      'media/2026-11-11-090507-screenshot.jpg',
    )
    expect(Array.from(files.written.keys())).toEqual(['/notes/media/2026-11-11-090507-screenshot.jpg'])
    expect(files.dirs.has('/notes/media')).toBe(true)
  })
  it('keeps a dropped file name and avoids a taken one', async () => {
    const files = memoryFiles({ '/notes/media/photo.png': '' })
    expect(await saveAsset(posix, files, imageFile('photo.png'), 'drop', '/notes/a.podlite', now)).toBe(
      'media/photo-2.png',
    )
  })
  it('links a dropped file that already lies in media without copying it', async () => {
    const files = memoryFiles({})
    files.pathForFile = () => '/notes/media/old.png'
    expect(await saveAsset(posix, files, imageFile('old.png'), 'drop', '/notes/a.podlite', now)).toBe('media/old.png')
    expect(files.written.size).toBe(0)
  })
})
