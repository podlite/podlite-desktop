import { Platform } from '../platform/types'
import { Paths } from './paths'

const fileUrl = (p: string) => `file://${p}`

// a file: link that does not start with / or ~ is relative to the document
export const resolveFileLink = (paths: Paths, url: string, docPath: string, homeDir: string | null): string => {
  if (!url?.startsWith('file:')) return url
  const target = url.replace('file:', '')
  if (!target.startsWith('/') && !target.startsWith('~')) {
    return fileUrl(paths.resolve(paths.dirname(docPath), target))
  }
  if (target.startsWith('~') && homeDir !== null) {
    return fileUrl(paths.join(homeDir, target.slice(1)))
  }
  return url
}

export const pathToOpen = (paths: Paths, src: string, docPath: string): { isRemote: boolean; path: string } => {
  if (/^(https?|ftp):/.test(src)) return { isRemote: true, path: src }
  const absolute = paths.isAbsolute(src) ? src : paths.normalize(paths.join(paths.dirname(docPath), src))
  return { isRemote: false, path: fileUrl(absolute) }
}

export type IncludeCache = Map<string, { source: string; mtime: number }>

const INCLUDE_EXTENSIONS = ['.podlite', '.pod6', '.md', '.markdown']

// a file changed on disk: drop its cached text and every cached pattern result;
// false when the file cannot be an include target and nothing needs to redraw
export const onIncludeTargetChanged = (
  paths: Paths,
  includeCache: IncludeCache,
  patternCache: Map<string, string[]>,
  absPath: string,
): boolean => {
  if (!INCLUDE_EXTENSIONS.includes(paths.extname(absPath).toLowerCase())) return false
  const target = paths.resolve(absPath)
  for (const key of Array.from(includeCache.keys())) {
    if (paths.resolve(key) === target) includeCache.delete(key)
  }
  patternCache.clear()
  return true
}

export const makeIncludeReader = (
  paths: Paths,
  files: Pick<Platform, 'modifiedTime' | 'readTextFile'>,
  cache: IncludeCache,
) => (targetPath: string, baseDir?: string): string | null => {
  try {
    const absPath = paths.isAbsolute(targetPath) ? targetPath : paths.resolve(baseDir ?? '.', targetPath)
    const mtime = files.modifiedTime(absPath)
    const cached = cache.get(absPath)
    if (cached && cached.mtime === mtime) return cached.source
    const source = files.readTextFile(absPath)
    cache.set(absPath, { source, mtime })
    return source
  } catch {
    return null
  }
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

const forwardSlashes = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')

export const makeExpandPaths = (paths: Paths, files: Pick<Platform, 'listDir'>, cache: Map<string, string[]>) => (
  pattern: string,
  baseDir?: string,
): string[] => {
  const cacheKey = `${baseDir ?? ''}|${pattern}`
  const cached = cache.get(cacheKey)
  if (cached) return cached
  try {
    const absRoot = paths.isAbsolute(pattern) ? paths.root(pattern) : paths.resolve(baseDir ?? '.')
    const targetGlob = paths.isAbsolute(pattern)
      ? forwardSlashes(pattern)
      : forwardSlashes(paths.resolve(baseDir ?? '.', pattern)).replace(forwardSlashes(absRoot) + '/', '')
    const rx = globToRe(targetGlob)

    // walk only the part of the tree before the first glob character
    const segments = targetGlob.split('/')
    let fixedDepth = 0
    for (let i = 0; i < segments.length - 1; i++) {
      if (/[*?[]/.test(segments[i])) break
      fixedDepth++
    }
    const fixedPrefix = segments.slice(0, fixedDepth).join('/')
    const walkRoot = fixedPrefix ? paths.join(absRoot, fixedPrefix) : absRoot

    const matches: string[] = []
    const walk = (dir: string) => {
      let entries
      try {
        entries = files.listDir(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = paths.join(dir, entry.name)
        if (entry.isDirectory) {
          walk(full)
        } else if (entry.isFile) {
          if (rx.test(forwardSlashes(paths.relative(absRoot, full)))) matches.push(full)
        }
      }
    }
    walk(walkRoot)
    cache.set(cacheKey, matches)
    return matches
  } catch {
    return []
  }
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

const pad = (n: number) => String(n).padStart(2, '0')

// returns the path to put in the document, relative to it, or null when nothing was saved
export const saveAsset = async (
  paths: Paths,
  shell: Pick<Platform, 'showMessageBox' | 'pathForFile' | 'exists' | 'makeDir' | 'writeBinaryFile'>,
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

  if (source === 'drop') {
    const existingPath = shell.pathForFile(file)
    if (existingPath && paths.isInside(mediaDir, existingPath)) {
      return paths.join('media', paths.relative(paths.resolve(mediaDir), paths.resolve(existingPath)))
    }
  }

  shell.makeDir(mediaDir)

  let filename: string
  if (source === 'paste') {
    const stamp =
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    filename = `${stamp}-screenshot.${MIME_TO_EXT[file.type] || 'png'}`
  } else {
    const baseName = file.name || 'image'
    const dot = baseName.lastIndexOf('.')
    const stemName = dot > 0 ? baseName.slice(0, dot) : baseName
    const ext = dot > 0 ? baseName.slice(dot + 1) : MIME_TO_EXT[file.type] || 'bin'
    let candidate = `${stemName}.${ext}`
    let n = 2
    while (shell.exists(paths.join(mediaDir, candidate))) {
      candidate = `${stemName}-${n}.${ext}`
      n++
    }
    filename = candidate
  }

  shell.writeBinaryFile(paths.join(mediaDir, filename), new Uint8Array(await file.arrayBuffer()))
  return paths.join('media', filename)
}
