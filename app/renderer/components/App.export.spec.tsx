// block ids are random, and they would land in the exported HTML
vi.mock('nanoid', () => ({ nanoid: () => 'id' }))
// the highlighting of code blocks answers when the test says so
vi.mock('podlite-highlight-shiki', async importOriginal => ({
  ...(await importOriginal<object>()),
  codeToThemedHtml: vi.fn(),
}))

import React from 'react'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import { notDrawn } from '../utils/wait-drawn'

import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'

import { prepareHTML } from './App'
beforeAll(() => setPlatform(fakePlatform()))
import { codeToThemedHtml as codeToThemedHtmlMock } from 'podlite-highlight-shiki'
const codeToThemedHtml = (codeToThemedHtmlMock as unknown) as ReturnType<typeof vi.fn>

const HIGHLIGHTED = '<pre class="shiki"><code><span style="color:#d73a49">say</span> 1</code></pre>'

// drain the promise queue and the React work it starts
const settle = () => act(async () => {})

describe('a failed export draw', () => {
  it('a wait that fails reaches the export, and the hidden copy of the document goes', async () => {
    const before = document.body.children.length
    const wait = vi.fn(() => Promise.reject(new Error('the drawing broke')))
    const html = prepareHTML('=para\nexported text\n', '/tmp/a.podlite', { wait })
    await expect(html).rejects.toThrow('the drawing broke')
    await settle()
    expect(document.body.children.length).toBe(before)
  })

  it('a list of what was not drawn is a warning: the HTML comes, the hidden copy goes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const before = document.body.children.length
      const html = await prepareHTML('=para\nexported text\n', '/tmp/a.podlite', {
        wait: () => Promise.resolve(['formula']),
      })
      await settle()
      expect(html).toContain('exported text')
      expect(warn).toHaveBeenCalledWith('export: not drawn: formula')
      expect(document.body.children.length).toBe(before)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the export waits for the drawn document', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('prepareHTML takes the HTML only when its wait has ended', async () => {
    let release: (left: string[]) => void = () => {}
    const wait = vi.fn(() => new Promise<string[]>(resolve => (release = resolve)))
    let done = false
    const html = prepareHTML('=para\nexported text\n', '/tmp/a.podlite', { wait }).then((h: string) => {
      done = true
      return h
    })
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(5000)
    })
    await settle()
    expect(done).toBe(false)
    expect(wait).toHaveBeenCalledTimes(1)
    const root = ((wait.mock.calls[0] as unknown) as [HTMLElement])[0]
    expect(root.textContent).toContain('exported text')
    root.insertAdjacentHTML('beforeend', '<span data-drawn-late="yes"></span>')
    release([])
    await settle()
    expect(done).toBe(true)
    expect(await html).toContain('data-drawn-late="yes"')
  })

  it('with the real wait, the export ends at the first poll after the code block is highlighted', async () => {
    let highlight: (html: string) => void = () => {}
    codeToThemedHtml.mockImplementation(() => new Promise<string>(resolve => (highlight = resolve)))
    let done = false
    const html = prepareHTML('=begin code :lang<raku>\nsay 1\n=end code\n', '/tmp/a.podlite').then((h: string) => {
      done = true
      return h
    })
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    await settle()
    expect(done).toBe(false)
    expect(codeToThemedHtml).toHaveBeenCalled()
    await act(async () => highlight(HIGHLIGHTED))
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(50)
    })
    await settle()
    expect(done).toBe(true)
    expect(await html).toContain('class="shiki"')
  })

  it('a code block from an alias inside a semantic block is waited for once', async () => {
    // the semantic block renders its content twice and the alias is parsed on each expansion
    const highlights: Array<(html: string) => void> = []
    codeToThemedHtml.mockImplementation(
      () => new Promise<string>(resolve => highlights.push(resolve)),
    )
    let done = false
    const html = prepareHTML(
      '=alias c =code say 1;\n\n=begin DESCRIPTION\nA<c>\n=end DESCRIPTION\n',
      '/tmp/a.podlite',
    ).then((h: string) => {
      done = true
      return h
    })
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    await settle()
    expect(done).toBe(false)
    expect(highlights.length).toBeGreaterThan(0)
    await act(async () => highlights.forEach(h => h(HIGHLIGHTED)))
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(50)
    })
    await settle()
    expect(done).toBe(true)
    const out = await html
    expect(out).toContain('class="shiki"')
    expect(out).toContain('say')
  })
})

// prepareHTML with the real wait under the fake clock: the export is done when its promise settles
const exportOf = (text: string, read?: (path: string) => Promise<string | null>) => {
  const state = { done: false, html: '' }
  const promise = prepareHTML(text, '/tmp/a.podlite', read ? { read } : {}).then((h: string) => {
    state.done = true
    state.html = h
    return h
  })
  return { state, promise }
}
const tick = async (ms: number) => {
  await settle()
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
  await settle()
}

describe('the export resolves its pictures and waits for them', () => {
  // jsdom loads no picture, so its img is never complete; here a picture loads as soon as it has
  // an address, and what is waited for is the address itself
  const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true })
  })
  afterEach(() => {
    vi.useRealTimers()
    if (complete) Object.defineProperty(HTMLImageElement.prototype, 'complete', complete)
  })

  it('a local picture: the export waits until the main process answers and holds the data URL', async () => {
    let answer: (v: string | null) => void = () => {}
    const read = vi.fn(() => new Promise<string | null>(resolve => (answer = resolve)))
    const { state } = exportOf('=for picture :src<a.png>\n', read)
    await tick(500)
    expect(read).toHaveBeenCalledWith('/tmp/a.png')
    expect(state.done).toBe(false)
    await act(async () => answer('data:image/png;base64,AAAA'))
    await tick(100)
    expect(state.done).toBe(true)
    expect(state.html).toContain('src="data:image/png;base64,AAAA"')
    expect(state.html).not.toContain('file://')
  })

  it('a picture that could not be read keeps its file address, and the export does not wait for it', async () => {
    const { state } = exportOf('=for picture :src<missing.png>\n', () => Promise.resolve(null))
    await tick(100)
    expect(state.done).toBe(true)
    expect(state.html).toContain('src="file:///tmp/missing.png"')
  })

  it('a video keeps its file address: it is not read into the page', async () => {
    const read = vi.fn(() => Promise.resolve('data:video/mp4;base64,AAAA'))
    const { state } = exportOf('=for picture :src<clip.mp4>\n', read)
    await tick(100)
    expect(state.done).toBe(true)
    expect(read).not.toHaveBeenCalled()
    expect(state.html).toContain('src="file:///tmp/clip.mp4"')
  })

  it('each export reads its pictures anew: a picture changed on disk between two exports', async () => {
    const first = exportOf('=for picture :src<a.png>\n', () => Promise.resolve('data:image/png;base64,FIRST'))
    await tick(100)
    const second = exportOf('=for picture :src<a.png>\n', () => Promise.resolve('data:image/png;base64,SECOND'))
    await tick(100)
    expect(first.state.html).toContain('FIRST')
    expect(second.state.done).toBe(true)
    expect(second.state.html).toContain('SECOND')
  })

  it('an export does not wait for the pictures of another export', async () => {
    const slow = exportOf(
      '=for picture :src<slow.png>\n',
      () => new Promise<string | null>(() => {}),
    )
    const quick = exportOf('=for picture :src<quick.png>\n', () => Promise.resolve('data:image/png;base64,QUICK'))
    await tick(200)
    expect(quick.state.done).toBe(true)
    expect(slow.state.done).toBe(false)
  })

  it('without a reader of its own, the export reads a local picture through the platform layer', async () => {
    let answer: (v: string | null) => void = () => {}
    const readMediaAsDataUrl = vi.fn(() => new Promise<string | null>(resolve => (answer = resolve)))
    setPlatform(fakePlatform({ readMediaAsDataUrl }))
    try {
      const { state } = exportOf('=for picture :src<a.png>\n')
      await tick(500)
      expect(readMediaAsDataUrl).toHaveBeenCalledWith('/tmp/a.png')
      expect(state.done).toBe(false)
      await act(async () => answer('data:image/png;base64,PLATFORM'))
      await tick(100)
      expect(state.done).toBe(true)
      expect(state.html).toContain('src="data:image/png;base64,PLATFORM"')
    } finally {
      setPlatform(fakePlatform())
    }
  })

  it('a picture inside a link is resolved too', async () => {
    const read = vi.fn(() => Promise.resolve('data:image/png;base64,BBBB'))
    const { state } = exportOf('=para\nL<P<a picture|a.png>|https://example.org>\n', read)
    await tick(100)
    expect(read).toHaveBeenCalledWith('/tmp/a.png')
    expect(state.done).toBe(true)
    expect(state.html).toContain('href="https://example.org"')
    expect(state.html).toContain('src="data:image/png;base64,BBBB"')
  })
})

describe('the export highlights a code block without a language as text', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    codeToThemedHtml.mockReset()
    codeToThemedHtml.mockImplementation(() => Promise.resolve(HIGHLIGHTED))
  })
  afterEach(() => vi.useRealTimers())

  it.each([
    ['no :lang', '=begin code\nsay 1\n=end code\n'],
    ['an empty :lang', '=begin code :lang<>\nsay 1\n=end code\n'],
  ])('%s: highlighted as text, and the export does not wait for its limit', async (_name, text) => {
    const { state } = exportOf(text)
    await tick(200)
    expect(state.done).toBe(true)
    expect(codeToThemedHtml).toHaveBeenCalledWith(expect.objectContaining({ language: 'text' }))
    expect(state.html).toContain('class="shiki"')
  })

  it('a language the block has is kept', async () => {
    const { state } = exportOf('=begin code :lang<raku>\nsay 1\n=end code\n')
    await tick(200)
    expect(state.done).toBe(true)
    expect(codeToThemedHtml).toHaveBeenCalledWith(expect.objectContaining({ language: 'raku' }))
  })

  it('a hidden code block without a language does not reach the highlighter or the page', async () => {
    const { state } = exportOf('=alias c =code secret\n\n=begin DESCRIPTION :masked\nA<c>\n=end DESCRIPTION\n')
    await tick(200)
    expect(state.done).toBe(true)
    const asked = codeToThemedHtml.mock.calls.map((c: any[]) => c[0].code).join('|')
    expect(asked).not.toContain('secret')
    expect(state.html).not.toContain('secret')
  })

  it('=config of code reaches a code block from an alias: its language and its caption', async () => {
    const { state } = exportOf(
      '=config code :lang<javascript> :caption<Inherited>\n=alias c =code say 1;\n\n=begin DESCRIPTION\nA<c>\n=end DESCRIPTION\n',
    )
    await tick(200)
    expect(state.done).toBe(true)
    expect(codeToThemedHtml).toHaveBeenCalledWith(expect.objectContaining({ language: 'javascript' }))
    expect(state.html).toContain('Inherited')
  })
})
