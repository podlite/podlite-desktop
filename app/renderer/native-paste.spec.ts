import { takeEmptyPaste, PasteDeps } from './native-paste'

describe('a picture pasted into the editor that came as an empty paste', () => {
  afterEach(() => (document.body.innerHTML = ''))
  const page = () => {
    const content = document.body.appendChild(document.createElement('div'))
    const line = content.appendChild(document.createElement('div'))
    const outside = document.body.appendChild(document.createElement('div'))
    return { editor: { contentDOM: content }, line, outside }
  }
  // a paste event as the engine hands it: trusted or not, with these types, at this target
  const paste = (target: Node, types: string[] = [], isTrusted = true) => {
    const e = {
      isTrusted,
      target,
      clipboardData: { types },
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    }
    return (e as unknown) as ClipboardEvent & {
      preventDefault: ReturnType<typeof vi.fn>
      stopImmediatePropagation: ReturnType<typeof vi.fn>
    }
  }
  const deps = (p: ReturnType<typeof page>, over: Partial<PasteDeps> = {}) => {
    const given: File[] = []
    const d: PasteDeps = {
      editor: () => p.editor,
      read: vi.fn(async () => `data:image/png;base64,${btoa('PNG!')}`),
      document: () => '/d/doc.podlite',
      give: (_c, picture) => given.push(picture),
      ...over,
    }
    return { d, given }
  }
  const settle = () => new Promise(r => setTimeout(r, 0))

  it('a trusted empty paste in the editor is stopped, the shell asked, and the picture given to the editor', async () => {
    const p = page()
    const { d, given } = deps(p)
    const e = paste(p.line)
    expect(takeEmptyPaste(e, d)).toBe(true)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(e.stopImmediatePropagation).toHaveBeenCalled()
    await settle()
    expect(given).toHaveLength(1)
    expect([given[0].name, given[0].type, given[0].size]).toEqual(['image.png', 'image/png', 4])
  })

  it('a paste with anything in it, one the page made, or one outside the editor is left alone; nothing is read', () => {
    const p = page()
    const { d } = deps(p)
    for (const e of [paste(p.line, ['text/plain']), paste(p.line, [], false), paste(p.outside)]) {
      expect(takeEmptyPaste(e, d)).toBe(false)
      expect(e.preventDefault).not.toHaveBeenCalled()
    }
    expect(d.read).not.toHaveBeenCalled()
  })

  it('no picture on the clipboard, or the document or the editor changed meanwhile: nothing given', async () => {
    for (const over of ['empty', 'document', 'editor'] as const) {
      const p = page()
      let asked = false
      const { d, given } = deps(p, {
        read: async () => {
          asked = true
          return over === 'empty' ? null : `data:image/png;base64,${btoa('PNG!')}`
        },
      })
      const editor0 = d.editor
      d.document = () => (asked && over === 'document' ? '/d/other.podlite' : '/d/doc.podlite')
      d.editor = () => (asked && over === 'editor' ? { contentDOM: document.createElement('div') } : editor0())
      expect(takeEmptyPaste(paste(p.line), d)).toBe(true)
      await settle()
      expect(given).toEqual([])
      document.body.innerHTML = ''
    }
  })
})
