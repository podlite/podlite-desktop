import { passDrop, typeOf, DropDeps } from './native-drop'

// an editor whose content holds one element, and a preview beside it
const page = () => {
  const content = document.body.appendChild(document.createElement('div'))
  const line = content.appendChild(document.createElement('div'))
  const preview = document.body.appendChild(document.createElement('div'))
  return { editor: { contentDOM: content }, line, preview }
}
const dataUrl = (text: string) => `data:application/octet-stream;base64,${btoa(text)}`
const readAll = async (file: File) =>
  new Promise<string>(resolve => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.readAsText(file)
  })

describe('files dropped on the window, passed to the editor', () => {
  afterEach(() => (document.body.innerHTML = ''))
  const deps = (p: ReturnType<typeof page>, over: Partial<DropDeps> = {}) => {
    const given: { files: File[]; x: number; y: number }[] = []
    const d: DropDeps = {
      at: () => p.line,
      editor: () => p.editor,
      read: async path => dataUrl(`bytes of ${path}`),
      document: () => '/d/doc.podlite',
      version: () => 'v1',
      name: path => path.split('/').pop()!,
      give: (_t, files, x, y) => given.push({ files, x, y }),
      ...over,
    }
    return { d, given }
  }

  it('each file is read and given to the editor at the point, in the order dropped, typed by its name', async () => {
    const p = page()
    const { d, given } = deps(p)
    expect(await passDrop({ paths: ['/s/b.PNG', '/s/a.txt', '/s/c.bin'], x: 12, y: 34 }, d)).toBe(true)
    expect(given).toHaveLength(1)
    expect(given[0].x).toBe(12)
    expect(given[0].y).toBe(34)
    expect(given[0].files.map(f => [f.name, f.type])).toEqual([
      ['b.PNG', 'image/png'],
      ['a.txt', 'text/plain'],
      ['c.bin', ''],
    ])
    expect(await readAll(given[0].files[1])).toBe('bytes of /s/a.txt')
  })

  it('over the preview, or with no editor, nothing is read', async () => {
    const p = page()
    const read = vi.fn(async () => dataUrl('x'))
    const one = deps(p, { at: () => p.preview, read })
    expect(await passDrop({ paths: ['/s/a.png'], x: 1, y: 1 }, one.d)).toBe(false)
    const two = deps(p, { editor: () => null, read })
    expect(await passDrop({ paths: ['/s/a.png'], x: 1, y: 1 }, two.d)).toBe(false)
    expect(read).not.toHaveBeenCalled()
    expect(one.given.concat(two.given)).toEqual([])
  })

  it('a file that cannot be read is left out; none readable — nothing given', async () => {
    const p = page()
    const some = deps(p, { read: async path => (path.endsWith('gone.png') ? null : dataUrl('ok')) })
    expect(await passDrop({ paths: ['/s/gone.png', '/s/a.png'], x: 1, y: 1 }, some.d)).toBe(true)
    expect(some.given[0].files.map(f => f.name)).toEqual(['a.png'])
    const none = deps(p, { read: async () => null })
    expect(await passDrop({ paths: ['/s/gone.png'], x: 1, y: 1 }, none.d)).toBe(false)
    expect(none.given).toEqual([])
  })

  it('nothing is given when, while the files were read, the document or the editor changed, or the point left the editor', async () => {
    for (const change of ['document', 'editor', 'point', 'version'] as const) {
      const p = page()
      let reading = 0
      const { d, given } = deps(p, {
        read: async () => {
          reading++
          return dataUrl('x')
        },
      })
      const document0 = d.document
      const editor0 = d.editor
      const at0 = d.at
      d.document = () => (reading && change === 'document' ? '/d/other.podlite' : document0())
      d.editor = () =>
        reading && change === 'editor' ? { contentDOM: window.document.createElement('div') } : editor0()
      d.at = (x, y) => (reading && change === 'point' ? p.preview : at0(x, y))
      d.version = () => (reading && change === 'version' ? 'v2' : 'v1')
      expect(await passDrop({ paths: ['/s/a.png'], x: 1, y: 1 }, d)).toBe(false)
      expect(given).toEqual([])
      window.document.body.innerHTML = ''
    }
  })

  it('types by name, without regard to case', () => {
    expect([typeOf('a.JPG'), typeOf('b.jpeg'), typeOf('c.Md'), typeOf('noext'), typeOf('d.podlite')]).toEqual([
      'image/jpeg',
      'image/jpeg',
      'text/markdown',
      '',
      '',
    ])
  })
})
