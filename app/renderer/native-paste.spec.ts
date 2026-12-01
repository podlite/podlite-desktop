import { takeEmptyPaste, PasteDeps } from './native-paste'

describe('a picture pasted into the editor that WebKitGTK gave without a file', () => {
  afterEach(() => (document.body.innerHTML = ''))
  const page = () => {
    const content = document.body.appendChild(document.createElement('div'))
    const line = content.appendChild(document.createElement('div'))
    const outside = document.body.appendChild(document.createElement('div'))
    return { editor: { contentDOM: content }, line, outside }
  }
  // a paste event as the engine hands it: trusted or not, at this target, holding these strings and this many files
  const paste = (target: Node, strings: Record<string, string> = {}, isTrusted = true, files = 0) => {
    const types = [...Object.keys(strings), ...(files ? ['Files'] : [])]
    const clipboardData = { types, files: { length: files }, getData: (t: string) => strings[t] ?? '' }
    const e = { isTrusted, target, clipboardData, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() }
    return (e as unknown) as ClipboardEvent & {
      preventDefault: ReturnType<typeof vi.fn>
      stopImmediatePropagation: ReturnType<typeof vi.fn>
    }
  }
  const picture = `data:image/png;base64,${btoa('PNG!')}`
  const deps = (p: ReturnType<typeof page>, over: Partial<PasteDeps> = {}) => {
    const given: (File | Record<string, string>)[] = []
    const d: PasteDeps = {
      editor: () => p.editor,
      read: vi.fn(async () => picture),
      document: () => '/d/doc.podlite',
      version: () => 'v1',
      give: (_c, held) => given.push(held),
      ...over,
    }
    return { d, given }
  }
  const settle = () => new Promise(r => setTimeout(r, 0))

  it('an empty paste in the editor is stopped, the shell asked, and the picture given to the editor', async () => {
    const p = page()
    const { d, given } = deps(p)
    const e = paste(p.line)
    expect(takeEmptyPaste(e, d)).toBe(true)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(e.stopImmediatePropagation).toHaveBeenCalled()
    await settle()
    expect(given).toHaveLength(1)
    const file = given[0] as File
    expect([file.name, file.type, file.size]).toEqual(['image.png', 'image/png', 4])
  })

  it('a picture copied with text (only text/html came): the picture, as on the other systems', async () => {
    const p = page()
    const { d, given } = deps(p)
    expect(takeEmptyPaste(paste(p.line, { 'text/html': '<img src="dot.png">' }), d)).toBe(true)
    await settle()
    expect((given[0] as File).type).toBe('image/png')
  })

  it('no picture on the clipboard: the editor gets what the paste held; an empty one gives nothing', async () => {
    const p = page()
    const html = deps(p, { read: async () => null })
    takeEmptyPaste(paste(p.line, { 'text/html': '<b>x</b>' }), html.d)
    await settle()
    expect(html.given).toEqual([{ 'text/html': '<b>x</b>' }])
    const empty = deps(p, { read: async () => null })
    takeEmptyPaste(paste(p.line), empty.d)
    await settle()
    expect(empty.given).toEqual([])
  })

  it('a paste with plain text or a file, one the page made, or one outside the editor is left alone; nothing is read', () => {
    const p = page()
    const { d } = deps(p)
    const left = [
      paste(p.line, { 'text/plain': 'x', 'text/html': '<b>x</b>' }),
      paste(p.line, {}, true, 1),
      paste(p.line, {}, false),
      paste(p.outside),
    ]
    for (const e of left) {
      expect(takeEmptyPaste(e, d)).toBe(false)
      expect(e.preventDefault).not.toHaveBeenCalled()
    }
    expect(d.read).not.toHaveBeenCalled()
  })

  it('the document, its text or the editor changed meanwhile: nothing given', async () => {
    for (const over of ['document', 'editor', 'version'] as const) {
      const p = page()
      let asked = false
      const { d, given } = deps(p, {
        read: async () => {
          asked = true
          return picture
        },
      })
      const editor0 = d.editor
      d.document = () => (asked && over === 'document' ? '/d/other.podlite' : '/d/doc.podlite')
      d.editor = () => (asked && over === 'editor' ? { contentDOM: document.createElement('div') } : editor0())
      // the same path and editor, its text reloaded from disk meanwhile
      d.version = () => (asked && over === 'version' ? 'v2' : 'v1')
      expect(takeEmptyPaste(paste(p.line), d)).toBe(true)
      await settle()
      expect(given).toEqual([])
      document.body.innerHTML = ''
    }
  })
})
