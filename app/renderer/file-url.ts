// The address of a file, from its path, as Node's url.pathToFileURL gives it for the path's kind of system: what leaves
// the window as an address (a link, the pictures and videos of an exported page) is a real file URL, read back by the
// shell or a browser. Inside the window a picture or a video keeps the raw path after file:// (documents.ts): its
// readers take the path as it is.
import { Paths } from './paths'

// the characters Node leaves as they are in the path of a file URL; any other is written as its UTF-8 bytes
const KEEP = /^[A-Za-z0-9!$&'()*+,\-./:;=@_]$/
const encoder = new TextEncoder()
const encode = (path: string) =>
  Array.from(path, ch =>
    KEEP.test(ch)
      ? ch
      : Array.from(encoder.encode(ch), b => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''),
  ).join('')

// a server name as a URL writes it: lower case, punycode for letters outside ASCII; none when it is not a host
const hostOf = (name: string): string | null => {
  try {
    const host = new URL(`file://${name}/`).hostname
    return host || null
  } catch {
    return null
  }
}

// The address of an absolute path; null for anything else (a relative path, an empty one, a Windows device path
// other than \\?\C:\ and \\?\UNC\), and the caller leaves its link as written.
export const fileUrl = (paths: Paths, path: string): string | null => {
  let p = path
  if (paths.kind === 'win32') {
    // the long-path forms name an ordinary drive or share; other device paths are not files a URL can name
    // a control build of the acceptance kit keeps the drive's long-path form (plan D-86: a document's path after a save)
    if (import.meta.env.VITE_PODLITE_RED !== 'file-url-verbatim' && /^\\\\\?\\[A-Za-z]:\\/.test(p)) p = p.slice(4)
    else if (/^\\\\\?\\UNC\\/i.test(p)) p = `\\\\${p.slice(8)}`
    else if (/^[\\/]{2}[?.][\\/]/.test(p)) return null
    const unc = p.match(/^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(.*)$/)
    if (unc) {
      const host = hostOf(unc[1])
      if (host === null) return null
      // the URL parser takes out . and .. as Node's does
      return new URL(`file://${host}/${encode(`${unc[2]}${unc[3]}`.replace(/\\/g, '/'))}`).href
    }
    if (!/^[A-Za-z]:[\\/]/.test(p)) return null
  } else if (!p.startsWith('/')) return null
  let resolved = paths.resolve(p)
  // resolve drops a last separator; Node keeps it
  if (/[\\/]$/.test(p) && !/[\\/]$/.test(resolved)) resolved += paths.sep
  if (paths.kind === 'win32') resolved = `/${resolved.replace(/\\/g, '/')}`
  return `file://${encode(resolved)}`
}
