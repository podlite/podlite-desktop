import { editorLinkToOpen, interceptPreviewLinks } from './links'
import { makePaths } from './paths'

const posix = makePaths('posix', () => '/work')

// a preview with the given markup, as the editor puts it in the page
const preview = (html: string) => {
  const root = document.body.appendChild(document.createElement('div'))
  root.innerHTML = `<div class="content">${html}</div>`
  return root
}

const click = (target: Element, init: MouseEventInit & { type?: string } = {}) => {
  const event = new MouseEvent(init.type ?? 'click', { bubbles: true, cancelable: true, button: 0, ...init })
  target.dispatchEvent(event)
  return event
}

describe('a link clicked in the preview', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('opens outside once, and the page does not follow it', () => {
    const open = vi.fn()
    const stop = interceptPreviewLinks(open)
    try {
      const root = preview('<a href="https://podlite.org/">site</a>')
      const event = click(root.querySelector('a')!)
      expect(open.mock.calls).toEqual([['https://podlite.org/']])
      expect(event.defaultPrevented).toBe(true)
    } finally {
      stop()
    }
  })

  it('a click on bold text or a picture inside the link opens the link', () => {
    const open = vi.fn()
    const stop = interceptPreviewLinks(open)
    try {
      const root = preview('<a href="file:///notes/b.podlite"><strong>b</strong><img src="x.png"></a>')
      click(root.querySelector('strong')!)
      click(root.querySelector('img')!)
      expect(open.mock.calls).toEqual([['file:///notes/b.podlite'], ['file:///notes/b.podlite']])
    } finally {
      stop()
    }
  })

  it('the middle button opens it too; the right button is left to the menu', () => {
    const open = vi.fn()
    const stop = interceptPreviewLinks(open)
    try {
      const a = preview('<a href="https://podlite.org/">site</a>').querySelector('a')!
      const middle = click(a, { type: 'auxclick', button: 1 })
      click(a, { type: 'auxclick', button: 2 })
      expect(open).toHaveBeenCalledTimes(1)
      expect(middle.defaultPrevented).toBe(true)
    } finally {
      stop()
    }
  })

  it('a jump within the document is left to the page; a web address with a fragment is not', () => {
    const open = vi.fn()
    const stop = interceptPreviewLinks(open)
    try {
      const root = preview(
        '<a id="a" href="#part">part</a><a id="b" href="https://podlite.org/spec#lists">spec</a>' +
          `<a id="c" href="${document.location.href.replace(/#.*$/, '')}#part">here</a>`,
      )
      expect(click(root.querySelector('#a')!).defaultPrevented).toBe(false)
      expect(click(root.querySelector('#c')!).defaultPrevented).toBe(false)
      click(root.querySelector('#b')!)
      expect(open.mock.calls).toEqual([['https://podlite.org/spec#lists']])
    } finally {
      stop()
    }
  })

  it('a link outside the preview is not taken', () => {
    const open = vi.fn()
    const stop = interceptPreviewLinks(open)
    try {
      const a = document.body.appendChild(document.createElement('a'))
      a.href = 'https://podlite.org/'
      expect(click(a).defaultPrevented).toBe(false)
      expect(open).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('stops taking clicks once stopped', () => {
    const open = vi.fn()
    interceptPreviewLinks(open)()
    click(preview('<a href="https://podlite.org/">site</a>').querySelector('a')!)
    expect(open).not.toHaveBeenCalled()
  })
})

describe('a link opened from the editor', () => {
  it('is resolved as the same link in the preview: next to the document, ~ in the home folder', () => {
    expect(editorLinkToOpen(posix, 'file:b.podlite', '/notes/a.podlite', '/home/al')).toBe('file:///notes/b.podlite')
    expect(editorLinkToOpen(posix, 'file:~/x y.podlite', '/notes/a.podlite', '/home/al')).toBe(
      'file:///home/al/x%20y.podlite',
    )
    expect(editorLinkToOpen(posix, 'notes|file:../c.podlite', '/notes/a.podlite', '/home/al')).toBe('file:///c.podlite')
    expect(editorLinkToOpen(posix, 'https://podlite.org', '/notes/a.podlite', '/home/al')).toBe('https://podlite.org')
  })
  it('an address resolved already stays the same when resolved again', () => {
    const once = editorLinkToOpen(posix, 'file:~/x.podlite', '/notes/a.podlite', '/home/al')
    expect(editorLinkToOpen(posix, once, '/notes/a.podlite', '/home/al')).toBe(once)
  })
})
