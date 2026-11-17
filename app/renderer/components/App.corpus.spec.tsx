// The golden corpus: each document of t/corpus is drawn the way the preview and the export draw it, its
// expected signs are checked, then its HTML is compared with the stored file. The goldens check structure
// and content, not looks: jsdom does no layout and loads no style. They were taken before the change of
// tools so that a change of output made by the tools shows here.
// Writing a missing golden needs PODLITE_CORPUS_WRITE=1; without it a missing golden fails.

// block ids are random, and they would land in the goldens
vi.mock('nanoid', () => ({ nanoid: () => 'id' }))
// highlighting answers at once and says which language it was asked for
vi.mock('podlite-highlight-shiki', async importOriginal => ({
  ...(await importOriginal<object>()),
  codeToThemedHtml: vi.fn(({ code, language }) =>
    Promise.resolve(
      `<pre class="shiki" data-lang="${language}"><code>${String(code)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')}</code></pre>`,
    ),
  ),
}))
// a diagram is drawn as a fixed picture; mermaid publishes a default export, and so does its replacement
vi.mock('mermaid', () => ({
  default: {
    initialize: () => {},
    render: () => Promise.resolve({ svg: '<svg data-test="diagram"><rect></rect></svg>' }),
  },
}))

import React from 'react'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { setPlatform, getPaths } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'
import { notDrawn } from '../utils/wait-drawn'
import { makeImageResolver } from '../utils/image-src'
import { makeIncludeStore } from '../documents'

// MathJax is found already loaded, so the formula module never reaches for its CDN address
;(window as any).MathJax = {
  version: '3.2.2-test',
  startup: { promise: Promise.resolve() },
  typesetPromise: () => Promise.resolve(),
  tex2chtml: (latex: string, { display }: { display: boolean }) => {
    const element = document.createElement('mjx-container')
    element.setAttribute('display', String(display))
    element.innerHTML = `<mjx-math>${latex.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</mjx-math>`
    return element
  },
}

const CORPUS = path.join(__dirname, '../../../t/corpus')
const ROOT = '/corpus'
const real = (virtual: string) => path.join(CORPUS, path.relative(ROOT, virtual))

// the corpus under a made-up root: the goldens hold no path of this machine
const corpusPlatform = fakePlatform({
  readTextFile: async p => fs.readFileSync(real(p), 'utf8'),
  exists: async p => fs.existsSync(real(p)),
  listDir: async p =>
    fs.readdirSync(real(p), { withFileTypes: true }).map(e => ({
      name: e.name,
      isDirectory: e.isDirectory(),
      isFile: e.isFile(),
    })),
  watchIncludes: () => Promise.resolve(),
  readMediaAsDataUrl: p =>
    Promise.resolve(
      fs.existsSync(real(p)) ? `data:image/png;base64,${fs.readFileSync(real(p)).toString('base64')}` : null,
    ),
})
setPlatform(corpusPlatform)

import { onConvertSource, prepareHTML } from './App'

type Sign = { selector?: string; count?: number; text?: string; absent?: string; known?: string }
type Entry = { doc: string; construct: string; norm: string; signs: Sign[]; preview?: Sign[]; export?: Sign[] }
const manifest: Entry[] = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'))

const unmet = (root: ParentNode, text: string, signs: Sign[]): string[] =>
  signs.flatMap(s => {
    if (s.selector !== undefined) {
      const n = root.querySelectorAll(s.selector).length
      return n === s.count ? [] : [`${s.selector}: ${n}, expected ${s.count}`]
    }
    if (s.text !== undefined) return text.includes(s.text) ? [] : [`text missing: ${s.text}`]
    if (s.absent !== undefined) return text.includes(s.absent) ? [`text present: ${s.absent}`] : []
    return ['a sign without a check']
  })

const compareWithGolden = (name: string, html: string) => {
  const file = path.join(CORPUS, 'golden', name)
  expect(html).not.toContain(process.cwd())
  expect(html).not.toContain(os.homedir())
  if (!fs.existsSync(file)) {
    if (process.env.PODLITE_CORPUS_WRITE !== '1') throw new Error(`no golden ${name}`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, html)
  }
  expect(html).toBe(fs.readFileSync(file, 'utf8'))
}

// jsdom loads no picture, so its img is never complete; here a picture is loaded once it has an address
const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
beforeAll(() => Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true }))
afterAll(() => complete && Object.defineProperty(HTMLImageElement.prototype, 'complete', complete))

// let the promises and the React work they start run, a bounded number of times: the bound counts work, not time
const drain = async (done: () => boolean) => {
  for (let round = 0; round < 200 && !done(); round++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

describe.each(manifest.map(e => [e.doc, e] as [string, Entry]))('corpus %s', (doc, entry) => {
  const file = `${ROOT}/${doc}`
  const text = fs.readFileSync(path.join(CORPUS, doc), 'utf8')

  it.each([
    ['preview', false],
    ['preview-no-lines', true],
  ])('%s: signs, nothing left to draw, golden', async (mode, skipLines) => {
    const root = document.body.appendChild(document.createElement('div'))
    const images = makeImageResolver(p => corpusPlatform.readMediaAsDataUrl(p))
    // the preview draws again after each include answer, as the window does
    const draw = () =>
      ReactDOM.render(
        <div>
          {
            onConvertSource(
              text,
              file,
              skipLines,
              (p, base) => includes.read(p, base),
              (p, base) => includes.expand(p, base),
              images,
            ).result
          }
        </div>,
        root,
      )
    const includes = makeIncludeStore(getPaths(), corpusPlatform, draw)
    includes.connect()
    includes.useDocument(file)
    try {
      draw()
      await drain(() => includes.pending() === 0 && notDrawn(root, images.pending).length === 0)
      expect(includes.pending()).toBe(0)
      expect(notDrawn(root, images.pending)).toEqual([])
      expect(unmet(root, root.textContent || '', [...entry.signs, ...(entry.preview || [])])).toEqual([])
      compareWithGolden(`${doc}.${mode}.html`, root.innerHTML)
    } finally {
      includes.disconnect()
      ReactDOM.unmountComponentAtNode(root)
      root.remove()
    }
  })

  it('export: signs, golden', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const html: string = await prepareHTML(text, file)
      // the export does not keep going on what is left to draw: a golden is never taken from a half-drawn page
      expect(warn.mock.calls.filter(c => String(c[0]).startsWith('export: not drawn'))).toEqual([])
      const page = document.createElement('html')
      page.innerHTML = html
      expect(unmet(page, page.textContent || '', [...entry.signs, ...(entry.export || [])])).toEqual([])
      compareWithGolden(`${doc}.export.html`, html)
    } finally {
      warn.mockRestore()
    }
  })
})
