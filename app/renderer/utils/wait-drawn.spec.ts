import { notDrawn, waitDrawn } from './wait-drawn'

// a virtual clock: sleep only moves the time and runs the drawings due by then
function clock() {
  let now = 0
  const due: Array<{ at: number; run: () => void }> = []
  const sleep = async (ms: number) => {
    now += ms
    due
      .filter(d => d.at <= now)
      .forEach(d => {
        d.run()
        due.splice(due.indexOf(d), 1)
      })
  }
  return { sleep, at: (ms: number, run: () => void) => due.push({ at: ms, run }), now: () => now }
}

function doc(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}

// a picture whose loading state the test sets
function picture(root: HTMLElement, complete: boolean): HTMLImageElement {
  const img = root.querySelector('img') as HTMLImageElement
  Object.defineProperty(img, 'complete', { configurable: true, get: () => complete })
  return img
}

describe('waitDrawn waits for what is drawn after the render', () => {
  it('a formula drawn at 800 ms', async () => {
    const c = clock()
    const root = doc('<div class="formula"><div class="formula"></div></div>')
    c.at(
      800,
      () => ((root.querySelector('.formula .formula') as HTMLElement).innerHTML = '<mjx-container>x</mjx-container>'),
    )
    expect(await waitDrawn(root, { sleep: c.sleep })).toEqual([])
    expect(root.innerHTML).toContain('<mjx-container>x</mjx-container>')
  })

  it('a diagram drawn at 1200 ms', async () => {
    const c = clock()
    const root = doc('<div class="diagram"><div class="mermaid"></div></div>')
    c.at(1200, () => ((root.querySelector('.mermaid') as HTMLElement).innerHTML = '<svg><rect></rect></svg>'))
    expect(await waitDrawn(root, { sleep: c.sleep })).toEqual([])
    expect(root.querySelector('.mermaid svg rect')).not.toBeNull()
  })

  it('two code blocks highlighted at 100 and 900 ms: the fast one does not end the wait', async () => {
    const c = clock()
    const root = doc('<div id="a"><pre><code>say 1</code></pre></div><div id="b"><pre><code>say 2</code></pre></div>')
    const highlight = (id: string) => () =>
      ((root.querySelector(`#${id}`) as HTMLElement).innerHTML =
        '<code class="shiki"><pre class="shiki"><code><span style="color:#d73a49">say</span></code></pre></code>')
    c.at(100, highlight('a'))
    c.at(900, highlight('b'))
    expect(await waitDrawn(root, { sleep: c.sleep })).toEqual([])
    expect(root.querySelectorAll('code.shiki')).toHaveLength(2)
    expect(c.now()).toBe(900)
  })

  it('a picture still loading at 500 ms is waited for, and the wait ends at the first poll after it loaded', async () => {
    const c = clock()
    const root = doc('<img src="file:///tmp/a.png">')
    let loaded = false
    Object.defineProperty(root.querySelector('img'), 'complete', { configurable: true, get: () => loaded })
    c.at(700, () => (loaded = true))
    expect(await waitDrawn(root, { sleep: c.sleep })).toEqual([])
    expect(c.now()).toBe(700)
  })

  it('a picture whose address is resolved at 700 ms: absent until then, drawn after', async () => {
    const c = clock()
    const root = doc('<p>text</p>')
    let resolving = 1
    c.at(700, () => {
      resolving = 0
      root.innerHTML = '<img src="data:image/png;base64,AAAA">'
      picture(root, true)
    })
    expect(notDrawn(root, () => resolving)).toEqual(['picture resolving 1'])
    expect(await waitDrawn(root, { pending: () => resolving, sleep: c.sleep })).toEqual([])
    expect(c.now()).toBe(700)
    expect(root.innerHTML).toContain('data:image/png;base64,AAAA')
  })
})

describe('waitDrawn does not wait for what is final', () => {
  it('a document with nothing to draw: no step at all', async () => {
    const c = clock()
    expect(await waitDrawn(doc('<p>text</p>'), { sleep: c.sleep })).toEqual([])
    expect(c.now()).toBe(0)
  })

  it('a diagram error is final', () => {
    expect(notDrawn(doc('<div class="mermaid error">Parse error</div>'))).toEqual([])
  })

  it('output, input, code in text and drawn highlighting are not waited for', () => {
    const root = doc(
      '<pre><samp>out</samp></pre><pre><kbd>in</kbd></pre><p><code>C</code></p>' +
        '<code class="shiki"><pre class="shiki"><code>x</code></pre></code>',
    )
    expect(notDrawn(root)).toEqual([])
  })

  it('a broken picture is final', () => {
    const root = doc('<img src="file:///missing.png">')
    picture(root, true)
    expect(notDrawn(root)).toEqual([])
  })

  it('a formula that is never drawn and an empty diagram end the wait at the limit exactly', async () => {
    const c = clock()
    const root = doc('<span class="f-code"></span><div class="mermaid"></div>')
    expect(await waitDrawn(root, { sleep: c.sleep })).toEqual(['formula 1', 'diagram 1'])
    expect(c.now()).toBe(10000)
  })

  it('a raw pre > code written in the document waits until the limit, as one being highlighted', async () => {
    const c = clock()
    expect(await waitDrawn(doc('<pre><code>raw</code></pre>'), { sleep: c.sleep })).toEqual(['code 1'])
    expect(c.now()).toBe(10000)
  })

  it('a limit that is not a multiple of the step is kept exactly', async () => {
    const c = clock()
    expect(await waitDrawn(doc('<span class="f-code"></span>'), { sleep: c.sleep, limitMs: 10001 })).toEqual([
      'formula 1',
    ])
    expect(c.now()).toBe(10001)
  })
})
