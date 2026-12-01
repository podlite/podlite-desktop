import { DirEntry, Platform, WatchRoot } from '../platform/types'
import { Paths } from './paths'
import { fileUrl } from './file-url'

// Inside the window a picture or a video is file:// with its raw path after it: its readers (the picture read, the
// video's asset address, the name in a PDF) take the path as it is. What leaves the window is a real file URL
// (file-url.ts, utils/outward.ts).
const rawFileUrl = (p: string) => `file://${p}`

const DRIVE = /^[A-Za-z]:[\\/]/

// A file: link. Not a file: link, and the author's own absolute one, stay exactly as written. One relative to the
// document, or to ~ (the home folder), becomes the address of its file: the author's text is read as a URL against the
// folder's address, file: kept in front so that a:b is not taken for a scheme; on POSIX C:/x is a folder named C:.
// A text a URL cannot read, or a folder with no address (a document not saved yet), leaves the link as written.
export const resolveFileLink = (paths: Paths, url: string, docPath: string, homeDir: string | null): string => {
  if (!url?.startsWith('file:')) return url
  const target = url.slice('file:'.length)
  const win32 = paths.kind === 'win32'
  if (target.startsWith('/') || (win32 && DRIVE.test(target))) return url
  const home = target === '~' || target.startsWith('~/') || (win32 && target.startsWith('~\\'))
  if (home && homeDir === null) return url
  const base = home ? fileUrl(paths, homeDir!) : docPath ? fileUrl(paths, paths.dirname(docPath)) : null
  if (base === null) return url
  let text = home ? target.slice(target === '~' ? 1 : 2) : target
  if (win32) text = text.replace(/\\/g, '/')
  else if (DRIVE.test(text)) text = `./${text}`
  try {
    return new URL(`file:${text}`, base.endsWith('/') ? base : `${base}/`).href
  } catch {
    return url
  }
}

export const pathToOpen = (paths: Paths, src: string, docPath: string): { isRemote: boolean; path: string } => {
  if (/^(https?|ftp):/.test(src)) return { isRemote: true, path: src }
  const absolute = paths.isAbsolute(src) ? src : paths.normalize(paths.join(paths.dirname(docPath), src))
  return { isRemote: false, path: rawFileUrl(absolute) }
}

//   **/  →  (?:.*/)?   zero or more directory segments
//   **   →  .*         any chars including /
//   *    →  [^/]*      any chars within a segment
//   ?    →  [^/]       single char within a segment
const globToRe = (g: string): RegExp => {
  let re = ''
  let i = 0
  while (i < g.length) {
    const c = g[i]
    const next = g[i + 1]
    if (c === '*' && next === '*' && g[i + 2] === '/') {
      re += '(?:.*/)?'
      i += 3
    } else if (c === '*' && next === '*') {
      re += '.*'
      i += 2
    } else if (c === '*') {
      re += '[^/]*'
      i += 1
    } else if (c === '?') {
      re += '[^/]'
      i += 1
    } else if (/[\\^$.()+|{}[\]]/.test(c)) {
      re += '\\' + c
      i += 1
    } else {
      re += c
      i += 1
    }
  }
  return new RegExp(`^${re}$`)
}

const forwardSlashes = (p: string) => p.replace(/\\/g, '/')

// A pattern is matched as one absolute path against absolute file paths, so an absolute pattern and one that
// climbs with .. find the same files as a pattern below the document. The walk starts at the folder before
// the first glob character.
export const patternWalk = (paths: Paths, pattern: string, baseDir?: string): { walkRoot: string; rx: RegExp } => {
  const absGlob = forwardSlashes(paths.resolve(baseDir ?? '.', pattern))
  const segments = absGlob.split('/')
  let fixedDepth = 0
  for (let i = 0; i < segments.length - 1; i++) {
    if (/[*?[]/.test(segments[i])) break
    fixedDepth++
  }
  // the first segment alone is the root: empty on POSIX, a drive on Windows
  const fixed = fixedDepth <= 1 ? `${segments[0]}/` : segments.slice(0, fixedDepth).join('/')
  return { walkRoot: paths.resolve(fixed), rx: globToRe(absGlob) }
}

const expandPattern = async (paths: Paths, files: Pick<Platform, 'listDir'>, pattern: string, baseDir?: string) => {
  const { walkRoot, rx } = patternWalk(paths, pattern, baseDir)
  const matches: string[] = []
  const walk = async (dir: string) => {
    let entries: DirEntry[]
    try {
      entries = await files.listDir(dir)
    } catch {
      return
    }
    // shells list a folder in their own order; matches follow the names
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of sorted) {
      if (entry.name.startsWith('.')) continue
      const full = paths.join(dir, entry.name)
      if (entry.isDirectory) {
        await walk(full)
      } else if (entry.isFile) {
        if (rx.test(forwardSlashes(full))) matches.push(full)
      }
    }
  }
  await walk(walkRoot)
  return matches
}

// what is known about a path: asked and not answered yet, its answer, or a failure
type Known<T> = { state: 'waiting'; request: number } | { state: 'value'; value: T } | { state: 'error' }

export type IncludeShell = Pick<Platform, 'readTextFile' | 'listDir' | 'watchIncludes' | 'on' | 'off'>

export type IncludeChange = { absPaths?: string[] }

// The preview reads includes synchronously and the shell answers later. The store answers from what it knows:
// a text (an empty one too) or null when the file cannot be read; a pattern gives its files, [] when the folder
// cannot be read. A path asked and not answered yet gives undefined: to-jsx waits for it and shows no problem.
// Each path is asked once; onChange tells the preview to draw again after an answer or a change that touches
// what the document reads.
//
// An answer is kept only while the request that asked for it is current: a change on disk or another document
// makes earlier answers stale. Before a path is first read its folder is watched, so a change made between the
// read and the start of watching is not lost. Making the store touches nothing; connect, from an effect, starts
// hearing the shell, and nothing is watched or read before it.
export const makeIncludeStore = (paths: Paths, shell: IncludeShell, onChange: () => void) => {
  let generation = 0
  let docPath: string | undefined
  let requests = 0
  let waiting = 0
  let connected = false
  let openGate: () => void
  let gate = new Promise<void>(resolve => (openGate = resolve))
  const texts = new Map<string, Known<string>>()
  const masks = new Map<string, { known: Known<string[]>; walkRoot: string }>()
  // the roots asked of the shell in this generation and the watch of each
  const watched = new Map<string, { root: WatchRoot; watching: Promise<void> }>()

  const watch = (root: WatchRoot): Promise<void> => {
    const key = `${root.recursive ? 'r' : 'f'}|${root.path}`
    const known = watched.get(key)
    if (known) return known.watching
    const asked = generation
    const watching = gate
      .then(() => shell.watchIncludes(asked, [root]))
      .catch(error => {
        console.warn(`include: ${root.path} is not watched: ${error}`)
      })
    watched.set(key, { root, watching })
    return watching
  }
  // the watch that sees a path: a deep root above it, or else its own folder
  const watchFor = (path: string, own: WatchRoot): Promise<void> => {
    for (const { root, watching } of watched.values()) {
      if (root.recursive && paths.isInside(root.path, path)) return watching
    }
    return watch(own)
  }

  // asks once, after the folder is watched; the answer goes in only if nothing made it stale meanwhile
  const ask = <T>(
    set: (known: Known<T>) => void,
    current: () => Known<T> | undefined,
    watching: Promise<void>,
    fetch: () => Promise<T>,
  ) => {
    // request numbers go on across documents, and another document clears the caches: an answer for an earlier
    // document or one asked before a change never matches the request that waits now
    const request = ++requests
    const asked = () => {
      const now = current()
      return now?.state === 'waiting' && now.request === request
    }
    set({ state: 'waiting', request })
    waiting++
    watching
      // a request made stale while its folder was being watched is not read at all
      .then(() =>
        asked()
          ? // a shell call that throws instead of rejecting is a failed read too
            Promise.resolve()
              .then(fetch)
              .then(
                value => ({ state: 'value', value } as Known<T>),
                () => ({ state: 'error' } as Known<T>),
              )
          : undefined,
      )
      .then(known => {
        waiting--
        if (!known || !asked()) return
        set(known)
        onChange()
      })
  }

  const onShellChange = (_event: unknown, change: IncludeChange | undefined) => store.changed(change?.absPaths ?? [])

  const store = {
    connect() {
      if (connected) return
      connected = true
      shell.on('include-target-changed', onShellChange)
      openGate()
    },
    // what was still waiting is dropped, so a late answer finds no request to fill; it is asked again after the
    // next connect
    disconnect() {
      if (!connected) return
      connected = false
      shell.off('include-target-changed', onShellChange)
      gate = new Promise<void>(resolve => (openGate = resolve))
      for (const [key, known] of Array.from(texts)) if (known.state === 'waiting') texts.delete(key)
      for (const [key, mask] of Array.from(masks)) if (mask.known.state === 'waiting') masks.delete(key)
      watched.clear()
    },
    // the preview calls this with the path it draws, before it reads; another path starts a new generation
    useDocument(path: string) {
      if (path === docPath) return
      docPath = path
      generation++
      texts.clear()
      masks.clear()
      watched.clear()
      if (path) watch({ path: paths.dirname(path), recursive: true })
    },
    read(targetPath: string, baseDir?: string): string | null | undefined {
      const absPath = paths.resolve(baseDir ?? '.', targetPath)
      const known = texts.get(absPath)
      if (known) return known.state === 'value' ? known.value : known.state === 'error' ? null : undefined
      const watching = watchFor(absPath, { path: paths.dirname(absPath), recursive: false })
      ask(
        k => texts.set(absPath, k),
        () => texts.get(absPath),
        watching,
        () => shell.readTextFile(absPath),
      )
      return undefined
    },
    expand(pattern: string, baseDir?: string): string[] | undefined {
      const key = `${baseDir ?? ''}|${pattern}`
      const mask = masks.get(key)
      if (mask) {
        const { known } = mask
        return known.state === 'value' ? known.value : known.state === 'error' ? [] : undefined
      }
      const { walkRoot } = patternWalk(paths, pattern, baseDir)
      const watching = watchFor(walkRoot, { path: walkRoot, recursive: true })
      ask<string[]>(
        k => masks.set(key, { known: k, walkRoot }),
        () => masks.get(key)?.known,
        watching,
        () => expandPattern(paths, shell, pattern, baseDir),
      )
      return undefined
    },
    // Paths that changed on disk; whether a path was a file or a folder is not asked, since it may be gone. A path
    // drops its own text and the texts below it, and every pattern whose walk it lies in or lies above. A root
    // named, or one below a named path, is asked of the shell again: a folder that was missing may be there now.
    // No paths: drop everything. Nothing touched: the preview is not drawn again.
    changed(absPaths: string[]) {
      let touched = absPaths.length === 0
      const named = (path: string) => absPaths.length === 0 || absPaths.some(changed => paths.isInside(changed, path))
      for (const key of Array.from(texts.keys())) {
        if (named(key)) {
          texts.delete(key)
          touched = true
        }
      }
      for (const [key, { walkRoot }] of Array.from(masks)) {
        if (named(walkRoot) || absPaths.some(changed => paths.isInside(walkRoot, changed))) {
          masks.delete(key)
          touched = true
        }
      }
      for (const [key, { root }] of Array.from(watched)) if (named(root.path)) watched.delete(key)
      if (touched) onChange()
    },
    // requests not answered yet, current or stale
    pending: () => waiting,
  }
  return store
}

export type IncludeStore = ReturnType<typeof makeIncludeStore>

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

const pad = (n: number) => String(n).padStart(2, '0')

// Returns the path to put in the document, relative to it, or null when nothing was saved. The shell writes the file
// into media/ under a name not taken and gives back the name it used (plan D-83); a dropped picture that already lies in
// media/ is linked without a copy — by its path where the platform knows it, else found by its name and bytes.
export const saveAsset = async (
  paths: Paths,
  shell: Pick<Platform, 'showMessageBox' | 'pathForFile' | 'saveMedia' | 'findInMedia'>,
  file: File,
  source: 'paste' | 'drop',
  docPath: string,
  now: Date,
): Promise<string | null> => {
  if (!docPath) {
    await shell.showMessageBox({
      type: 'info',
      message: 'Save the file first',
      detail:
        'Images are stored in a "media/" folder next to your document. Save this file to a location, then paste or drop the image again.',
      buttons: ['OK'],
    })
    return null
  }
  const mediaDir = paths.join(paths.dirname(docPath), 'media')
  const inMedia = (path: string) => paths.join('media', paths.relative(paths.resolve(mediaDir), paths.resolve(path)))
  const bytes = new Uint8Array(await file.arrayBuffer())

  if (source === 'drop') {
    const existingPath = shell.pathForFile(file)
    if (existingPath && paths.isInside(mediaDir, existingPath)) return inMedia(existingPath)
    if (!existingPath) {
      let found: string | null
      try {
        found = await shell.findInMedia(mediaDir, file.name, bytes)
      } catch (error) {
        // media/ could not be searched: a copy might double a picture already there, so this one is left out
        await shell.showMessageBox({
          type: 'error',
          message: `Cannot add ${file.name}`,
          detail: `The media folder could not be searched: ${String(error instanceof Error ? error.message : error)}`,
          buttons: ['OK'],
        })
        return null
      }
      if (found) return inMedia(found)
    }
  }

  let filename: string
  if (source === 'paste') {
    const stamp =
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    filename = `${stamp}-screenshot.${MIME_TO_EXT[file.type] || 'png'}`
  } else {
    const baseName = file.name || 'image'
    const dot = baseName.lastIndexOf('.')
    filename = dot > 0 ? baseName : `${baseName}.${MIME_TO_EXT[file.type] || 'bin'}`
  }

  try {
    return paths.join('media', await shell.saveMedia(mediaDir, filename, bytes))
  } catch (error) {
    // the picture is not saved: no link to it goes into the document, and the other dropped files go on
    await shell.showMessageBox({
      type: 'error',
      message: `Cannot save ${filename}`,
      detail: String(error instanceof Error ? error.message : error),
      buttons: ['OK'],
    })
    return null
  }
}
