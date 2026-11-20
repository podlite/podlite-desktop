import { fileURLToPath } from 'node:url'
import { DirEntry, WatchRoot } from '../platform/types'
import { IncludeShell, makeIncludeStore, pathToOpen, resolveFileLink, saveAsset } from './documents'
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
    readTextFile: async (p: string) => {
      reads.push(p)
      const f = files.get(p)
      if (!f) throw new Error(`ENOENT: ${p}`)
      return f.text
    },
    listDir: async (dir: string) => {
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
    exists: async (p: string) => files.has(p) || written.has(p),
    makeDir: async (p: string) => {
      dirs.add(p)
    },
    writeBinaryFile: async (p: string, bytes: Uint8Array) => {
      written.set(p, bytes)
    },
    pathForFile: (_file: File): string | undefined => undefined,
    showMessageBox: vi.fn(() => Promise.resolve({ response: 0 })),
  }
}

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
      'file:///C:/notes/sub/b.podlite',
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
  it('reads the author text as a URL against the folder, file: kept in front', () => {
    const at = (url: string, home: string | null = '/home/al') => resolveFileLink(posix, url, '/notes/a.podlite', home)
    // where the shell opens it: the path of the address, without a query or a fragment
    const opens = (url: string) => fileURLToPath(url, { windows: false })
    expect(at('file:../c.podlite')).toBe('file:///c.podlite')
    expect(at('file:a:b')).toBe('file:///notes/a:b')
    expect(at('file:~/a:b')).toBe('file:///home/al/a:b')
    expect(at('file:~')).toBe('file:///home/al/')
    // on POSIX C: is an ordinary folder name
    expect(at('file:C:/x')).toBe('file:///notes/C:/x')
    expect(at('file:~/C:/x')).toBe('file:///home/al/C:/x')
    // the author's %20 is a space, %2520 a literal %20; the text is not encoded again
    expect(opens(at('file:a%20b.podlite'))).toBe('/notes/a b.podlite')
    expect(opens(at('file:a%2520b.podlite'))).toBe('/notes/a%20b.podlite')
    expect(opens(at('file:x y.podlite'))).toBe('/notes/x y.podlite')
    // URL rules: # and ? end the path, %2e%2e is a .. segment
    expect(opens(at('file:a#b/../c'))).toBe('/notes/a')
    expect(opens(at('file:a?q#f'))).toBe('/notes/a')
    expect(opens(at('file:a/%2e%2e/../b'))).toBe('/b')
    // a text a URL cannot read is left as written, without an exception
    expect(at('file:\\\\bad host\\share\\x')).toBe('file:\\\\bad host\\share\\x')
  })
  it('makes the address of the folder from its path, whatever the folder is called', () => {
    expect(resolveFileLink(posix, 'file:b', '/no%20tes #1/a.podlite', null)).toBe('file:///no%2520tes%20%231/b')
    expect(resolveFileLink(win32, 'file:b', '\\\\?\\C:\\notes\\a.podlite', null)).toBe('file:///C:/notes/b')
    expect(resolveFileLink(win32, 'file:sub\\b.podlite', 'C:\\no tes\\a.podlite', null)).toBe(
      'file:///C:/no%20tes/sub/b.podlite',
    )
    expect(resolveFileLink(win32, 'file:b', '\\\\server\\share\\notes\\a.podlite', null)).toBe(
      'file://server/share/notes/b',
    )
    // URL rules again: .. may go above the share
    expect(resolveFileLink(win32, 'file:../../x', '\\\\server\\share\\notes\\a.podlite', null)).toBe('file://server/x')
    expect(resolveFileLink(win32, 'file:~\\x', 'C:\\notes\\a.podlite', 'C:\\Users\\al')).toBe('file:///C:/Users/al/x')
  })
  it('leaves a link of a document not saved yet as written', () => {
    expect(resolveFileLink(posix, 'file:b.podlite', '', null)).toBe('file:b.podlite')
  })
  it('leaves the author own absolute file: addresses exactly as written', () => {
    for (const url of ['file:/notes/a%20b.podlite#part', 'file:///C:/x', 'file://server/share/a', 'file:/n/a%2520b'])
      expect(resolveFileLink(posix, url, '/notes/a.podlite', '/home/al')).toBe(url)
    for (const url of ['file:C:/x', 'file:C:\\x', 'file:///C:/x', 'file://server/share/a'])
      expect(resolveFileLink(win32, url, 'C:\\notes\\a.podlite', null)).toBe(url)
  })
  it('keeps the raw path of a picture on Windows, as its readers take it', () => {
    for (const name of ['a b.png', 'a%20b.png', 'a#b.png', '\u03b4\u03bf\u03ba.png'])
      expect(pathToOpen(win32, `media\\${name}`, 'C:\\notes\\a.podlite').path).toBe(`file://C:\\notes\\media\\${name}`)
    expect(pathToOpen(win32, 'x.png', '\\\\server\\share\\a.podlite').path).toBe('file://\\\\server\\share\\x.png')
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

// a promise the test settles itself
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void }
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// lets every settled promise run its handlers; counts rounds, not time
const settle = async () => {
  for (let round = 0; round < 20; round++) await Promise.resolve()
}

// a shell whose every read, listing and watch waits until the test answers it
const heldShell = () => {
  const reads: Array<{ path: string } & Deferred<string>> = []
  const lists: Array<{ path: string } & Deferred<DirEntry[]>> = []
  const watches: Array<{ generation: number; roots: WatchRoot[] } & Deferred<void>> = []
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>()
  const shell: IncludeShell = {
    readTextFile: vi.fn((path: string) => {
      const d = deferred<string>()
      reads.push({ path, ...d })
      return d.promise
    }),
    listDir: vi.fn((path: string) => {
      const d = deferred<DirEntry[]>()
      lists.push({ path, ...d })
      return d.promise
    }),
    watchIncludes: vi.fn((generation: number, roots: WatchRoot[]) => {
      const d = deferred<void>()
      watches.push({ generation, roots, ...d })
      return d.promise
    }),
    on: vi.fn((channel: string, listener: any) => listeners.set(channel, listener)),
    off: vi.fn((channel: string) => listeners.delete(channel)),
  }
  const send = (absPaths?: string[]) =>
    listeners.get('include-target-changed')?.({}, absPaths === undefined ? undefined : { absPaths })
  return { shell, reads, lists, watches, listeners, send }
}

const fileEntry = (name: string): DirEntry => ({ name, isDirectory: false, isFile: true })
const dirEntry = (name: string): DirEntry => ({ name, isDirectory: true, isFile: false })

// a store for /notes/main.podlite whose folder is already watched
const openStore = async () => {
  const h = heldShell()
  const onChange = vi.fn()
  const store = makeIncludeStore(posix, h.shell, onChange)
  store.connect()
  store.useDocument('/notes/main.podlite')
  await settle()
  h.watches[0].resolve()
  await settle()
  return { ...h, store, onChange }
}

describe('the include store: waiting and answers', () => {
  it('a path asked and not answered gives undefined, is asked once, then gives its text', async () => {
    const { store, reads, shell, onChange } = await openStore()
    expect(store.read('inc.podlite', '/notes')).toBeUndefined()
    expect(store.read('inc.podlite', '/notes')).toBeUndefined()
    await settle()
    expect(shell.readTextFile).toHaveBeenCalledTimes(1)
    expect(store.pending()).toBe(1)
    expect(onChange).not.toHaveBeenCalled()
    reads[0].resolve('=para one')
    await settle()
    expect(store.read('inc.podlite', '/notes')).toBe('=para one')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(store.pending()).toBe(0)
  })

  it('a pattern asked and not answered gives undefined, not an empty list', async () => {
    const { store, shell } = await openStore()
    expect(store.expand('inc/*.podlite', '/notes')).toBeUndefined()
    expect(store.expand('inc/*.podlite', '/notes')).toBeUndefined()
    await settle()
    expect(shell.listDir).toHaveBeenCalledTimes(1)
  })

  it('an empty text, a missing file and an empty folder are answers, not asked again', async () => {
    const { store, reads, lists, shell } = await openStore()
    store.read('empty.podlite', '/notes')
    store.read('missing.podlite', '/notes')
    store.expand('none/*.podlite', '/notes')
    await settle()
    reads[0].resolve('')
    reads[1].reject(new Error('ENOENT'))
    lists[0].resolve([])
    await settle()
    expect(store.read('empty.podlite', '/notes')).toBe('')
    expect(store.read('missing.podlite', '/notes')).toBeNull()
    expect(store.expand('none/*.podlite', '/notes')).toEqual([])
    await settle()
    expect(shell.readTextFile).toHaveBeenCalledTimes(2)
    expect(shell.listDir).toHaveBeenCalledTimes(1)
  })

  it('a shell call that throws instead of rejecting ends the request as a failed read', async () => {
    const store = makeIncludeStore(
      posix,
      {
        readTextFile: () => {
          throw new Error('no shell')
        },
        listDir: () => {
          throw new Error('no shell')
        },
        watchIncludes: () => Promise.resolve(),
        on: () => {},
        off: () => {},
      },
      () => {},
    )
    store.connect()
    store.useDocument('/notes/main.podlite')
    store.read('/notes/inc.podlite')
    store.expand('inc/*.podlite', '/notes')
    await settle()
    expect(store.read('/notes/inc.podlite')).toBeNull()
    expect(store.expand('inc/*.podlite', '/notes')).toEqual([])
    expect(store.pending()).toBe(0)
  })

  it('a folder that cannot be listed gives an empty list for its pattern', async () => {
    const { store, lists } = await openStore()
    store.expand('gone/*.podlite', '/notes')
    await settle()
    lists[0].reject(new Error('ENOENT'))
    await settle()
    expect(store.expand('gone/*.podlite', '/notes')).toEqual([])
  })
})

describe('the include store: patterns', () => {
  const files = memoryFiles({
    '/kb/2026/04/b.podlite': '',
    '/kb/2026/04/a.podlite': '',
    '/kb/2026/04/c.md': '',
    '/kb/2026/05/d.podlite': '',
    '/kb/2026/05/.hidden.podlite': '',
    '/shared/x.podlite': '',
  })
  const answered = async (pattern: string, baseDir: string, listDir = files.listDir) => {
    const store = makeIncludeStore(
      posix,
      { ...files, listDir, watchIncludes: () => Promise.resolve(), on: () => {}, off: () => {} },
      () => {},
    )
    store.connect()
    store.useDocument('/kb/main.podlite')
    store.expand(pattern, baseDir)
    await settle()
    return store.expand(pattern, baseDir)
  }
  it('matches files in one folder, in name order', async () => {
    expect(await answered('2026/04/*.podlite', '/kb')).toEqual(['/kb/2026/04/a.podlite', '/kb/2026/04/b.podlite'])
  })
  it('keeps name order whatever order the shell lists in', async () => {
    const reversed = async (dir: string) => (await files.listDir(dir)).reverse()
    expect(await answered('2026/04/*.podlite', '/kb', reversed)).toEqual([
      '/kb/2026/04/a.podlite',
      '/kb/2026/04/b.podlite',
    ])
  })
  it('matches files in nested folders and skips hidden ones', async () => {
    expect(await answered('**/*.podlite', '/kb')).toEqual([
      '/kb/2026/04/a.podlite',
      '/kb/2026/04/b.podlite',
      '/kb/2026/05/d.podlite',
    ])
  })
  it('matches an absolute pattern', async () => {
    expect(await answered('/shared/*.podlite', '/kb')).toEqual(['/shared/x.podlite'])
  })
  it('matches a pattern that climbs with ..', async () => {
    expect(await answered('../shared/*.podlite', '/kb')).toEqual(['/shared/x.podlite'])
  })
})

describe('the include store: stale answers', () => {
  it('an answer asked before a change does not replace the one asked after it (text)', async () => {
    const { store, reads, send } = await openStore()
    store.read('/notes/inc.podlite')
    await settle()
    send(['/notes/inc.podlite'])
    store.read('/notes/inc.podlite')
    await settle()
    reads[1].resolve('new')
    await settle()
    reads[0].resolve('old')
    await settle()
    expect(store.read('/notes/inc.podlite')).toBe('new')
  })

  it('an answer asked before a change does not stand in for the one asked after it while that one waits', async () => {
    const { store, reads, send } = await openStore()
    store.read('/notes/inc.podlite')
    await settle()
    send(['/notes/inc.podlite'])
    store.read('/notes/inc.podlite')
    await settle()
    reads[0].resolve('old')
    await settle()
    expect(store.read('/notes/inc.podlite')).toBeUndefined()
    reads[1].resolve('new')
    await settle()
    expect(store.read('/notes/inc.podlite')).toBe('new')
  })

  it('a late refusal asked before a change does not replace the answer asked after it', async () => {
    const { store, reads, send } = await openStore()
    store.read('/notes/inc.podlite')
    await settle()
    send(['/notes/inc.podlite'])
    store.read('/notes/inc.podlite')
    await settle()
    reads[1].resolve('new')
    await settle()
    reads[0].reject(new Error('EBUSY'))
    await settle()
    expect(store.read('/notes/inc.podlite')).toBe('new')
  })

  it('a listing asked before a change does not replace the one asked after it (pattern)', async () => {
    const { store, lists, send } = await openStore()
    store.expand('inc/*.podlite', '/notes')
    await settle()
    send(['/notes/inc/b.podlite'])
    store.expand('inc/*.podlite', '/notes')
    await settle()
    lists[1].resolve([fileEntry('a.podlite'), fileEntry('b.podlite')])
    await settle()
    lists[0].resolve([fileEntry('a.podlite')])
    await settle()
    expect(store.expand('inc/*.podlite', '/notes')).toEqual(['/notes/inc/a.podlite', '/notes/inc/b.podlite'])
  })

  it('an answer for the previous document does not stand in for the new one while that one waits', async () => {
    const { store, reads, watches } = await openStore()
    store.read('/shared/inc.podlite')
    await settle()
    watches[1].resolve()
    await settle()
    store.useDocument('/other/main.podlite')
    store.read('/shared/inc.podlite')
    await settle()
    reads[0].resolve('for the old document')
    await settle()
    expect(store.read('/shared/inc.podlite')).toBeUndefined()
    watches.slice(2).forEach(w => w.resolve())
    await settle()
    reads[1].resolve('for the new document')
    await settle()
    expect(store.read('/shared/inc.podlite')).toBe('for the new document')
  })

  it('an answer for the previous document does not replace the same path read for the new one', async () => {
    const { store, reads, watches } = await openStore()
    store.read('/shared/inc.podlite')
    await settle()
    watches[1].resolve()
    await settle()
    store.useDocument('/other/main.podlite')
    store.read('/shared/inc.podlite')
    await settle()
    watches.slice(2).forEach(w => w.resolve())
    await settle()
    reads[1].resolve('for the new document')
    await settle()
    reads[0].resolve('for the old document')
    await settle()
    expect(store.read('/shared/inc.podlite')).toBe('for the new document')
  })
})

describe('the include store: changes on disk', () => {
  const known = async (paths: string[]) => {
    const s = await openStore()
    paths.forEach(p => s.store.read(p))
    await settle()
    s.reads.forEach(r => r.resolve(`text of ${r.path}`))
    s.store.expand('*.podlite', '/notes')
    await settle()
    s.lists[0].resolve([fileEntry('a.podlite')])
    await settle()
    s.onChange.mockClear()
    return s
  }

  it('a changed file drops its own text and every pattern result, and the preview draws again', async () => {
    const { store, send, onChange } = await known(['/notes/a.podlite', '/notes/b.podlite'])
    send(['/notes/./a.podlite'])
    expect(store.read('/notes/b.podlite')).toBe('text of /notes/b.podlite')
    expect(store.read('/notes/a.podlite')).toBeUndefined()
    expect(store.expand('*.podlite', '/notes')).toBeUndefined()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('a removed folder drops the texts below it, whatever their extension', async () => {
    const { store, send } = await known(['/notes/inc/a.podlite', '/notes/inc/deep/b.txt', '/notes/c.podlite'])
    send(['/notes/inc'])
    expect(store.read('/notes/inc/a.podlite')).toBeUndefined()
    expect(store.read('/notes/inc/deep/b.txt')).toBeUndefined()
    expect(store.read('/notes/c.podlite')).toBe('text of /notes/c.podlite')
  })

  it('a change with no paths drops everything', async () => {
    const { store, send } = await known(['/notes/a.podlite'])
    send([])
    expect(store.read('/notes/a.podlite')).toBeUndefined()
  })

  it('a change the store cannot read drops everything', async () => {
    const { store, send } = await known(['/notes/a.podlite'])
    send(undefined)
    expect(store.read('/notes/a.podlite')).toBeUndefined()
  })

  it('a change outside what the document reads draws nothing and reads nothing again', async () => {
    const { store, send, onChange, shell, reads: asked, lists: listed } = await openStore()
    store.read('/notes/a.podlite')
    store.expand('inc/*.podlite', '/notes')
    await settle()
    asked[0].resolve('a')
    listed[0].resolve([fileEntry('x.podlite')])
    await settle()
    onChange.mockClear()
    const reads = (shell.readTextFile as any).mock.calls.length
    const lists = (shell.listDir as any).mock.calls.length
    send(['/notes/.main.podlite.swp'])
    send(['/notes/main.podlite'])
    send(['/elsewhere/x.podlite'])
    store.read('/notes/a.podlite')
    store.expand('inc/*.podlite', '/notes')
    await settle()
    expect(onChange).not.toHaveBeenCalled()
    expect((shell.readTextFile as any).mock.calls.length).toBe(reads)
    expect((shell.listDir as any).mock.calls.length).toBe(lists)
  })

  it('a pattern is listed again when a file appears in its walk or a folder above it goes', async () => {
    const s = await openStore()
    s.store.expand('inc/*.podlite', '/notes')
    await settle()
    s.lists[0].resolve([])
    await settle()
    s.send(['/notes/inc/new.podlite'])
    expect(s.store.expand('inc/*.podlite', '/notes')).toBeUndefined()
    await settle()
    s.lists[1].resolve([fileEntry('new.podlite')])
    await settle()
    expect(s.store.expand('inc/*.podlite', '/notes')).toEqual(['/notes/inc/new.podlite'])
    s.send(['/notes'])
    expect(s.store.expand('inc/*.podlite', '/notes')).toBeUndefined()
  })

  it('stops hearing changes once disconnected', async () => {
    const { store, listeners } = await openStore()
    store.disconnect()
    expect(listeners.has('include-target-changed')).toBe(false)
  })
})

describe('the include store: watching before reading', () => {
  it('watches the document folder first, and reads only after the shell watches it', async () => {
    const h = heldShell()
    const store = makeIncludeStore(posix, h.shell, () => {})
    store.connect()
    store.useDocument('/notes/main.podlite')
    await settle()
    expect(h.watches.map(w => [w.generation, w.roots])).toEqual([[1, [{ path: '/notes', recursive: true }]]])
    store.read('inc.podlite', '/notes')
    await settle()
    expect(h.shell.readTextFile).not.toHaveBeenCalled()
    h.watches[0].resolve()
    await settle()
    expect(h.shell.readTextFile).toHaveBeenCalledWith('/notes/inc.podlite')
  })

  it('a change between the start of watching and the read is in what is read', async () => {
    const disk = { '/notes/inc.podlite': 'before' }
    let watching = false
    const store = makeIncludeStore(
      posix,
      {
        readTextFile: async p => disk[p],
        listDir: async () => [],
        watchIncludes: async () => {
          // the file changes while the shell starts watching: the read must come after
          disk['/notes/inc.podlite'] = 'after'
          watching = true
        },
        on: () => {},
        off: () => {},
      },
      () => {},
    )
    store.connect()
    store.useDocument('/notes/main.podlite')
    store.read('/notes/inc.podlite')
    await settle()
    expect(watching).toBe(true)
    expect(store.read('/notes/inc.podlite')).toBe('after')
  })

  it('a file outside the document folder: its folder is watched alone; a pattern outside: its walk root, deep', async () => {
    const { store, watches } = await openStore()
    store.read('/shared/inc.podlite')
    store.expand('/elsewhere/2026/**/*.podlite')
    store.read('/notes/sub/inside.podlite')
    await settle()
    expect(watches.slice(1).map(w => [w.generation, w.roots])).toEqual([
      [1, [{ path: '/shared', recursive: false }]],
      [1, [{ path: '/elsewhere/2026', recursive: true }]],
    ])
  })

  it('a root already watched is not asked again, and two roots found one after the other are both watched', async () => {
    const { store, watches, send } = await openStore()
    store.read('/a/x.podlite')
    await settle()
    send(['/a/x.podlite'])
    store.read('/a/x.podlite')
    store.read('/b/y.podlite')
    await settle()
    expect(watches.slice(1).map(w => w.roots[0].path)).toEqual(['/a', '/b'])
  })

  it('reads even when the shell cannot watch, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = heldShell()
      const store = makeIncludeStore(posix, h.shell, () => {})
      store.connect()
      store.useDocument('/notes/main.podlite')
      store.read('/notes/inc.podlite')
      await settle()
      h.watches[0].reject(new Error('watch refused'))
      await settle()
      expect(h.shell.readTextFile).toHaveBeenCalledWith('/notes/inc.podlite')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('/notes is not watched'))
    } finally {
      warn.mockRestore()
    }
  })

  it('nothing is watched or read before the store is connected', async () => {
    const h = heldShell()
    const store = makeIncludeStore(posix, h.shell, () => {})
    store.useDocument('/notes/main.podlite')
    expect(store.read('inc.podlite', '/notes')).toBeUndefined()
    await settle()
    expect(h.shell.on).not.toHaveBeenCalled()
    expect(h.shell.watchIncludes).not.toHaveBeenCalled()
    expect(h.shell.readTextFile).not.toHaveBeenCalled()
    store.connect()
    await settle()
    expect(h.shell.on).toHaveBeenCalledTimes(1)
    expect(h.watches.map(w => w.roots[0].path)).toEqual(['/notes'])
  })

  it('an answer after disconnect is not taken and draws nothing; after connect again the path is asked again', async () => {
    const { store, reads, onChange, shell, watches } = await openStore()
    store.read('/notes/inc.podlite')
    await settle()
    store.disconnect()
    reads[0].resolve('late')
    await settle()
    expect(onChange).not.toHaveBeenCalled()
    store.connect()
    expect(store.read('/notes/inc.podlite')).toBeUndefined()
    await settle()
    watches.slice(1).forEach(w => w.resolve())
    await settle()
    expect(shell.readTextFile).toHaveBeenCalledTimes(2)
  })

  it('a path is not read when the store is disconnected while its folder is being watched', async () => {
    const h = heldShell()
    const store = makeIncludeStore(posix, h.shell, () => {})
    store.connect()
    store.useDocument('/notes/main.podlite')
    store.read('/notes/inc.podlite')
    await settle()
    store.disconnect()
    h.watches[0].resolve()
    await settle()
    expect(h.shell.readTextFile).not.toHaveBeenCalled()
    expect(store.pending()).toBe(0)
  })

  it('a path of the previous document is not read when the document changes while its folder is being watched', async () => {
    const { store, watches, shell } = await openStore()
    store.read('/shared/inc.podlite')
    store.expand('/elsewhere/*.podlite')
    await settle()
    store.useDocument('/other/main.podlite')
    watches.slice(1).forEach(w => w.resolve())
    await settle()
    expect(shell.readTextFile).not.toHaveBeenCalled()
    expect(shell.listDir).not.toHaveBeenCalled()
  })

  it('a missing folder is asked again when a folder above it appears, and again when it appears itself', async () => {
    const { store, watches, lists, send } = await openStore()
    store.expand('/shared/a/b/*.podlite')
    await settle()
    watches[1].resolve()
    await settle()
    lists[0].reject(new Error('ENOENT'))
    await settle()
    expect(store.expand('/shared/a/b/*.podlite')).toEqual([])
    send(['/shared/a'])
    store.expand('/shared/a/b/*.podlite')
    await settle()
    send(['/shared/a/b'])
    store.expand('/shared/a/b/*.podlite')
    await settle()
    expect(watches.slice(1).map(w => w.roots[0])).toEqual([
      { path: '/shared/a/b', recursive: true },
      { path: '/shared/a/b', recursive: true },
      { path: '/shared/a/b', recursive: true },
    ])
  })

  it('another document starts a new generation with its own folder', async () => {
    const { store, watches } = await openStore()
    store.useDocument('/other/main.podlite')
    store.useDocument('/other/main.podlite')
    await settle()
    expect(watches.slice(1).map(w => [w.generation, w.roots])).toEqual([[2, [{ path: '/other', recursive: true }]]])
  })

  it('an untitled document watches nothing until a file outside is read', async () => {
    const h = heldShell()
    const store = makeIncludeStore(posix, h.shell, () => {})
    store.connect()
    store.useDocument('')
    await settle()
    expect(h.watches).toEqual([])
    store.read('/a/x.podlite')
    await settle()
    expect(h.watches.map(w => w.roots)).toEqual([[{ path: '/a', recursive: false }]])
  })

  it('a pattern below a nested folder walks it', async () => {
    const { store, lists } = await openStore()
    store.expand('inc/**/*.podlite', '/notes')
    await settle()
    lists[0].resolve([dirEntry('deep'), fileEntry('a.podlite')])
    await settle()
    lists[1].resolve([fileEntry('b.podlite')])
    await settle()
    expect(lists.map(l => l.path)).toEqual(['/notes/inc', '/notes/inc/deep'])
    expect(store.expand('inc/**/*.podlite', '/notes')).toEqual(['/notes/inc/a.podlite', '/notes/inc/deep/b.podlite'])
  })
})

describe('saving a pasted or dropped image', () => {
  const now = new Date(2026, 10, 11, 9, 5, 7)
  // the shell's two commands: saveMedia answers with the name it used, findInMedia with what it found
  const shell = (answers: { saved?: string; found?: string | null; refuse?: string; unsearchable?: string } = {}) => ({
    showMessageBox: vi.fn(() => Promise.resolve({ response: 0 })),
    pathForFile: (_file: File): string | undefined => undefined,
    saveMedia: vi.fn((_dir: string, name: string) =>
      answers.refuse ? Promise.reject(new Error(answers.refuse)) : Promise.resolve(answers.saved ?? name),
    ),
    findInMedia: vi.fn(() =>
      answers.unsearchable ? Promise.reject(new Error(answers.unsearchable)) : Promise.resolve(answers.found ?? null),
    ),
  })

  it('a pasted picture is named by the time and the document gets the name the shell used', async () => {
    const s = shell({ saved: '2026-11-11-090507-screenshot-2.png' })
    expect(await saveAsset(posix, s, imageFile('', 'image/png'), 'paste', '/notes/a.podlite', now)).toBe(
      'media/2026-11-11-090507-screenshot-2.png',
    )
    expect(s.saveMedia).toHaveBeenCalledWith(
      '/notes/media',
      '2026-11-11-090507-screenshot.png',
      new Uint8Array([1, 2, 3]),
    )
    expect(s.findInMedia).not.toHaveBeenCalled()
  })

  it('a jpeg is named by its type', async () => {
    const s = shell()
    expect(await saveAsset(posix, s, imageFile('', 'image/jpeg'), 'paste', '/notes/a.podlite', now)).toBe(
      'media/2026-11-11-090507-screenshot.jpg',
    )
  })

  it('a dropped picture keeps its name; the answer photo-2.png is the one written into the document', async () => {
    const s = shell({ saved: 'photo-2.png' })
    expect(await saveAsset(posix, s, imageFile('photo.png'), 'drop', '/notes/a.podlite', now)).toBe('media/photo-2.png')
    expect(s.findInMedia).toHaveBeenCalledWith('/notes/media', 'photo.png', new Uint8Array([1, 2, 3]))
  })

  it('a dropped picture already in media is linked where the shell found it, deeper too, without a write', async () => {
    const s = shell({ found: '/notes/media/sub/old.png' })
    expect(await saveAsset(posix, s, imageFile('old.png'), 'drop', '/notes/a.podlite', now)).toBe('media/sub/old.png')
    expect(s.saveMedia).not.toHaveBeenCalled()
  })

  it('a dropped picture with a path in media is linked by its path (Electron)', async () => {
    const s = { ...shell(), pathForFile: () => '/notes/media/old.png' }
    expect(await saveAsset(posix, s, imageFile('old.png'), 'drop', '/notes/a.podlite', now)).toBe('media/old.png')
    expect(s.findInMedia).not.toHaveBeenCalled()
    expect(s.saveMedia).not.toHaveBeenCalled()
  })

  it('a write the shell refuses: a message with the name, no link, no throw (the next file goes on)', async () => {
    const s = shell({ refuse: 'EACCES' })
    expect(await saveAsset(posix, s, imageFile('photo.png'), 'drop', '/notes/a.podlite', now)).toBeNull()
    expect(s.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ message: 'Cannot save photo.png' }))
  })

  it('a media folder that cannot be searched: a message, no copy, no link (the next file goes on)', async () => {
    const s = shell({ unsearchable: 'EACCES: media/locked' })
    expect(await saveAsset(posix, s, imageFile('photo.png'), 'drop', '/notes/a.podlite', now)).toBeNull()
    expect(s.saveMedia).not.toHaveBeenCalled()
    expect(s.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: 'Cannot add photo.png',
        detail: expect.stringContaining('EACCES'),
      }),
    )
  })

  it('asks to save the document first when it has no path, before anything touches media', async () => {
    const s = shell()
    expect(await saveAsset(posix, s, imageFile('a.png'), 'paste', '', now)).toBeNull()
    expect(s.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ message: 'Save the file first' }))
    expect(s.saveMedia).not.toHaveBeenCalled()
    expect(s.findInMedia).not.toHaveBeenCalled()
  })
})
