// path functions for one kind of system; they behave as Node's path.posix or path.win32
export type PathKind = 'posix' | 'win32'

type Parsed = { root: string; absolute: boolean; segments: string[]; trailing: boolean }

const DRIVE = /^[A-Za-z]:/

// `driveCwd` gives the remembered folder of another Windows drive, as Node reads it from the environment
export const makePaths = (
  kind: PathKind,
  cwd: () => string,
  driveCwd: (drive: string) => string | undefined = () => undefined,
) => {
  const sep = kind === 'win32' ? '\\' : '/'
  const isSep = (c: string) => c === '/' || (kind === 'win32' && c === '\\')

  const parse = (p: string): Parsed => {
    let root = ''
    let rest = p
    if (kind === 'win32') {
      const device = p.match(/^[\\/]{2}([.?])[\\/]+/)
      const unc = p.match(/^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)[\\/]*/)
      // a device path (\\.\ or \\?\) keeps only that prefix as its root, as Node does
      if (device && unc) {
        root = `\\\\${device[1]}\\`
        rest = p.slice(device[0].length)
      } else if (unc) {
        root = `\\\\${unc[1]}\\${unc[2]}\\`
        rest = p.slice(unc[0].length)
      } else if (DRIVE.test(p)) {
        const hasSep = p.length > 2 && isSep(p[2])
        root = p.slice(0, 2) + (hasSep ? '\\' : '')
        rest = p.slice(hasSep ? 3 : 2)
      } else if (p.length > 0 && isSep(p[0])) {
        root = '\\'
        rest = p.slice(1)
      }
    } else if (p.startsWith('/')) {
      root = '/'
      rest = p.slice(1)
    }
    const absolute = kind === 'win32' ? root.endsWith('\\') : root === '/'
    const segments: string[] = []
    for (const part of rest.split(kind === 'win32' ? /[\\/]+/ : /\/+/)) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
        else if (!absolute) segments.push('..')
        continue
      }
      segments.push(part)
    }
    const trailing = rest.length > 0 && isSep(rest[rest.length - 1])
    return { root, absolute, segments, trailing }
  }

  const format = ({ root, segments, trailing }: Parsed): string => {
    const body = segments.join(sep)
    if (!root && !body) return trailing ? `.${sep}` : '.'
    if (!body && kind === 'win32' && root.length === 2) return `${root}.${trailing ? sep : ''}`
    return root + body + (trailing && body ? sep : '')
  }

  // the root exactly as written, as Node's parse().root gives it
  const root = (p: string): string => {
    if (kind === 'posix') return p.startsWith('/') ? '/' : ''
    const unc = p.match(/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]?/)
    if (unc) return unc[0]
    const drive = p.match(/^[A-Za-z]:[\\/]?/)
    if (drive) return drive[0]
    return p.length > 0 && isSep(p[0]) ? p[0] : ''
  }

  const isAbsolute = (p: string): boolean =>
    kind === 'posix' ? p.startsWith('/') : parse(p).absolute || (p.length > 0 && isSep(p[0]))

  const normalize = (p: string): string => {
    if (p === '') return '.'
    // as Node: a one-character Windows path is returned as written, a separator as \\
    if (kind === 'win32' && p.length === 1) return isSep(p) ? '\\' : p
    const parsed = parse(p)
    const out = format(parsed)
    // as Node: a relative Windows path with a colon must not read as a drive
    if (kind === 'win32' && parsed.root === '' && p.includes(':')) {
      if (DRIVE.test(out)) return `.\\${out}`
      for (let i = p.indexOf(':'); i !== -1; i = p.indexOf(':', i + 1)) {
        if (i === p.length - 1 || isSep(p[i + 1])) return `.\\${out}`
      }
    }
    return out
  }

  const join = (...parts: string[]): string => {
    const nonEmpty = parts.filter(part => part !== '')
    return nonEmpty.length === 0 ? '.' : normalize(nonEmpty.join(sep))
  }

  // the tail after the root, normalised; `..` stays when the path is relative
  const normalizeTail = (tail: string, allowAboveRoot: boolean): string => {
    const out: string[] = []
    for (const part of tail.split(kind === 'win32' ? /[\\/]+/ : /\/+/)) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
        else if (allowAboveRoot) out.push('..')
        continue
      }
      out.push(part)
    }
    return out.join(sep)
  }

  const resolvePosix = (parts: string[]): string => {
    let resolved = ''
    let absolute = false
    for (let i = parts.length - 1; i >= -1 && !absolute; i--) {
      const p = i >= 0 ? parts[i] : cwd()
      if (p === '') continue
      resolved = `${p}/${resolved}`
      absolute = p.startsWith('/')
    }
    const tail = normalizeTail(resolved, !absolute)
    return absolute ? `/${tail}` : tail || '.'
  }

  // the same steps as Node's path.win32.resolve
  const resolveWin32 = (parts: string[]): string => {
    let device = ''
    let tail = ''
    let absolute = false
    for (let i = parts.length - 1; i >= -1; i--) {
      let p: string
      if (i >= 0) {
        p = parts[i]
        if (p === '') continue
      } else if (device === '') {
        p = cwd()
      } else {
        p = driveCwd(device) || cwd()
        if (p.slice(0, 2).toLowerCase() !== device.toLowerCase() && p[2] === '\\') p = `${device}\\`
      }
      const head = root(p)
      let partDevice = ''
      let partAbsolute = false
      if (/^[\\/]{2}[^\\/]/.test(head)) {
        partDevice = `\\\\${head
          .replace(/^[\\/]+/, '')
          .replace(/[\\/]+$/, '')
          .replace(/[\\/]+/, '\\')}`
        partAbsolute = true
      } else if (DRIVE.test(head)) {
        partDevice = head.slice(0, 2)
        partAbsolute = head.length > 2
      } else if (head !== '') {
        partAbsolute = true
      }
      if (partDevice !== '') {
        if (device !== '' && partDevice.toLowerCase() !== device.toLowerCase()) continue
        if (device === '') device = partDevice
      }
      if (absolute) {
        if (device !== '') break
      } else {
        tail = `${p.slice(head.length)}\\${tail}`
        absolute = partAbsolute
        if (absolute && device !== '') break
      }
    }
    const normal = normalizeTail(tail, !absolute)
    return absolute ? `${device}\\${normal}` : `${device}${normal}` || '.'
  }

  const resolve = (...parts: string[]): string => (kind === 'win32' ? resolveWin32(parts) : resolvePosix(parts))

  // dirname, basename and extname work on the text as written, as in Node
  const dirname = (p: string): string => {
    if (p === '') return '.'
    const head = root(p)
    let end = p.length
    while (end > head.length && isSep(p[end - 1])) end--
    let i = end - 1
    while (i >= head.length && !isSep(p[i])) i--
    if (i < head.length) return head || '.'
    if (kind === 'posix' && i === 1 && p.startsWith('//')) return '//'
    return p.slice(0, i) || head
  }

  // the same steps as Node's basename, including its handling of a suffix
  const basename = (p: string, ext?: string): string => {
    let start = kind === 'win32' && DRIVE.test(p) ? 2 : 0
    let end = -1
    let matchedSep = true
    if (ext !== undefined && ext.length > 0 && ext.length <= p.length) {
      if (ext === p) return ''
      let extIdx = ext.length - 1
      let firstNonSepEnd = -1
      for (let i = p.length - 1; i >= start; --i) {
        if (isSep(p[i])) {
          if (!matchedSep) {
            start = i + 1
            break
          }
        } else {
          if (firstNonSepEnd === -1) {
            matchedSep = false
            firstNonSepEnd = i + 1
          }
          if (extIdx >= 0) {
            if (p[i] === ext[extIdx]) {
              if (--extIdx === -1) end = i
            } else {
              extIdx = -1
              end = firstNonSepEnd
            }
          }
        }
      }
      if (start === end) end = firstNonSepEnd
      else if (end === -1) end = p.length
      return p.slice(start, end)
    }
    for (let i = p.length - 1; i >= start; --i) {
      if (isSep(p[i])) {
        if (!matchedSep) {
          start = i + 1
          break
        }
      } else if (end === -1) {
        matchedSep = false
        end = i + 1
      }
    }
    return end === -1 ? '' : p.slice(start, end)
  }

  const extname = (p: string): string => {
    const base = basename(p)
    const dot = base.lastIndexOf('.')
    return dot <= 0 || base === '..' ? '' : base.slice(dot)
  }

  const stem = (p: string): string => basename(p, extname(p))

  const same = (a: string, b: string) => (kind === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

  const relative = (from: string, to: string): string => {
    const a = parse(resolve(from))
    const b = parse(resolve(to))
    if (!same(a.root, b.root)) return resolve(to)
    let i = 0
    while (i < a.segments.length && i < b.segments.length && same(a.segments[i], b.segments[i])) i++
    return [...a.segments.slice(i).map(() => '..'), ...b.segments.slice(i)].join(sep)
  }

  // `child` is `parent` itself or lies below it, compared as text
  const isInside = (parent: string, child: string): boolean => {
    const p = resolve(parent)
    const c = resolve(child)
    return c === p || c.startsWith(p + sep)
  }

  return { kind, sep, root, isAbsolute, normalize, join, resolve, dirname, basename, extname, stem, relative, isInside }
}

export type Paths = ReturnType<typeof makePaths>
