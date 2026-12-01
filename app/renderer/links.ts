import { resolveFileLink } from './documents'
import { Paths } from './paths'

// A link in the preview opens outside the window: the window holds the editor and must not leave its page. A
// jump within the document (an address of only a fragment, or this page with a fragment) is left to the page.

// the address a click on the preview should open outside, or null when the click is not for us
export const linkToOpen = (event: MouseEvent, page: string): string | null => {
  // the left button clicks, the middle one sends auxclick; other buttons open menus
  if (event.type === 'auxclick' && event.button !== 1) return null
  if (event.type === 'click' && event.button !== 0) return null
  const target = event.target as Element | null
  const link = target?.closest?.('a[href]')
  if (!link || !link.closest('.content')) return null
  const href = link.getAttribute('href') || ''
  try {
    const url = new URL(href, page)
    const here = new URL(page)
    if (
      url.hash &&
      url.href.slice(0, -url.hash.length) === here.href.slice(0, here.hash ? -here.hash.length : undefined)
    )
      return null
  } catch {
    // not an address the page can read: the shell decides what it is
  }
  return href
}

// listens on the whole page while the window is open; gives the way to stop
export const interceptPreviewLinks = (open: (url: string) => void, doc: Document = document): (() => void) => {
  const onClick = (event: MouseEvent) => {
    const url = linkToOpen(event, doc.location.href)
    if (url === null) return
    event.preventDefault()
    open(url)
  }
  doc.addEventListener('click', onClick)
  doc.addEventListener('auxclick', onClick)
  return () => {
    doc.removeEventListener('click', onClick)
    doc.removeEventListener('auxclick', onClick)
  }
}

// The editor hands over what is written between L< and >: the address is what follows |, if there is one. It is
// resolved as the same link in the preview is: next to the document, ~ in the home folder.
export const editorLinkToOpen = (paths: Paths, written: string, docPath: string, homeDir: string): string => {
  const address = written.includes('|') ? written.split('|').slice(1).join('|').trim() : written
  return resolveFileLink(paths, address, docPath, homeDir)
}
