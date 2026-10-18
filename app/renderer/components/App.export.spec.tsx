// block ids are random, and they would land in the exported HTML
jest.mock('nanoid', () => ({ nanoid: () => 'id' }))
// the highlighting of code blocks answers when the test says so
jest.mock('@podlite/editor-react/lib/shiki', () => ({
  ...jest.requireActual('@podlite/editor-react/lib/shiki'),
  codeToThemedHtml: jest.fn(),
}))

import React from 'react'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import { notDrawn } from '../utils/wait-drawn'

// App takes ipcRenderer from window.require('electron') when it loads: set it before requiring App
const ipcRenderer = { on: jest.fn(), invoke: jest.fn() }
;(window as any).require = jest.fn(() => ({ ipcRenderer, BrowserWindow: 'MOCKED@' }))
const { prepareHTML, InlineImage } = require('./App')
const { codeToThemedHtml } = require('@podlite/editor-react/lib/shiki')

const HIGHLIGHTED = '<pre class="shiki"><code><span style="color:#d73a49">say</span> 1</code></pre>'

// drain the promise queue and the React work it starts
const settle = () => act(async () => {})

describe('the export waits for the drawn document', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('prepareHTML takes the HTML only when its wait has ended', async () => {
    let release: (left: string[]) => void = () => {}
    const wait = jest.fn(() => new Promise<string[]>(resolve => (release = resolve)))
    let done = false
    const html = prepareHTML('=para\nexported text\n', '/tmp/a.podlite', { wait }).then((h: string) => {
      done = true
      return h
    })
    await settle()
    await act(async () => {
      jest.advanceTimersByTime(5000)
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
      jest.advanceTimersByTime(500)
    })
    await settle()
    expect(done).toBe(false)
    expect(codeToThemedHtml).toHaveBeenCalled()
    await act(async () => highlight(HIGHLIGHTED))
    await settle()
    await act(async () => {
      jest.advanceTimersByTime(50)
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
      jest.advanceTimersByTime(500)
    })
    await settle()
    expect(done).toBe(false)
    expect(highlights.length).toBeGreaterThan(0)
    await act(async () => highlights.forEach(h => h(HIGHLIGHTED)))
    await settle()
    await act(async () => {
      jest.advanceTimersByTime(50)
    })
    await settle()
    expect(done).toBe(true)
    const out = await html
    expect(out).toContain('class="shiki"')
    expect(out).toContain('say')
  })
})

describe('InlineImage marks a local picture until the main process answers', () => {
  const root = document.body.appendChild(document.createElement('div'))
  afterEach(() => {
    act(() => {
      ReactDOM.unmountComponentAtNode(root)
    })
    ipcRenderer.invoke.mockReset()
  })

  it('pending from the first render, before any effect, and swapped for the data URL', async () => {
    let answer: (v: string | null) => void = () => {}
    ipcRenderer.invoke.mockImplementation(() => new Promise(resolve => (answer = resolve)))
    ReactDOM.render(<InlineImage src="file:///tmp/a.png" />, root)
    // the export's first look comes right after the render, before the effects
    expect(root.querySelector('img')?.hasAttribute('data-src-pending')).toBe(true)
    expect(notDrawn(root)).toEqual(['image 1'])
    await settle()
    await act(async () => answer('data:image/png;base64,AAAA'))
    expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(root.querySelector('img')?.hasAttribute('data-src-pending')).toBe(false)
  })

  it('a null answer (the file could not be read) ends the wait and keeps the file address', async () => {
    ipcRenderer.invoke.mockResolvedValue(null)
    ReactDOM.render(<InlineImage src="file:///tmp/missing.png" />, root)
    await settle()
    expect(root.querySelector('img')?.hasAttribute('data-src-pending')).toBe(false)
    expect(root.querySelector('img')?.getAttribute('src')).toBe('file:///tmp/missing.png')
  })

  it('a failed answer ends the wait too', async () => {
    ipcRenderer.invoke.mockRejectedValue(new Error('no'))
    ReactDOM.render(<InlineImage src="file:///tmp/missing.png" />, root)
    await settle()
    expect(root.querySelector('img')?.hasAttribute('data-src-pending')).toBe(false)
  })

  it('a picture that is not local is never pending', () => {
    ReactDOM.render(<InlineImage src="https://example.org/a.png" />, root)
    expect(root.querySelector('img')?.hasAttribute('data-src-pending')).toBe(false)
  })
})
