// The addresses an exported page carries out of the window (the HTML file, the page the shell prints to PDF). Inside
// the window a picture that could not be read and a video keep file:// with the raw path; out of it they become real
// file URLs, and a relative file: link the image plugin wrote itself (an =Image :link) is resolved next to the
// document, as the links of the text already are. A page with nothing to change is given back as it came.
import { fileUrl } from '../file-url'
import { resolveFileLink } from '../documents'
import { Paths } from '../paths'

export const outwardAddresses = (html: string, paths: Paths, docPath: string, homeDir: string | null): string => {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  let changed = false
  for (const element of Array.from(doc.querySelectorAll('img[src], video[src], source[src]'))) {
    const src = element.getAttribute('src') || ''
    if (!src.startsWith('file://')) continue
    const url = fileUrl(paths, src.slice('file://'.length))
    if (url !== null && url !== src) {
      element.setAttribute('src', url)
      changed = true
    }
  }
  for (const link of Array.from(doc.querySelectorAll('a[href]'))) {
    const href = link.getAttribute('href') || ''
    const url = resolveFileLink(paths, href, docPath, homeDir)
    if (url !== href) {
      link.setAttribute('href', url)
      changed = true
    }
  }
  return changed ? '<!DOCTYPE html>\n' + doc.documentElement.outerHTML : html
}
