// block ids are random, and they would land in the markup
jest.mock('nanoid', () => ({ nanoid: () => 'id' }))

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { onConvertSource } from './App'
import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'

// pictures are never answered here: the links are what is looked at
beforeAll(() => setPlatform(fakePlatform({ readMediaAsDataUrl: () => new Promise(() => {}) })))

const markup = (text: string, includeReader?: (path: string, baseDir?: string) => string | null) =>
  renderToStaticMarkup(onConvertSource(text, '/docs/main.podlite', true, includeReader).result as React.ReactElement)

const hrefs = (html: string) => Array.from(html.matchAll(/<a [^>]*href="([^"]*)"/g)).map(m => m[1])

describe('links in the preview and the export', () => {
  it('the table of contents leads to each of two headings with the same text', () => {
    const html = markup('=toc head1\n\n=head1 Same\n\nfirst\n\n=head1 Same\n\nsecond\n')
    const ids = Array.from(html.matchAll(/<h1[^>]* id="([^"]+)"/g)).map(m => m[1])
    const targets = hrefs(html)
      .filter(h => h.startsWith('#'))
      .map(h => h.slice(1))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(targets.sort()).toEqual([...ids].sort())
  })

  it('a link keeps its title', () => {
    expect(markup('=para\nL<site|https://example.org :title<hint>>\n')).toMatch(
      /<a [^>]*href="https:\/\/example.org"[^>]*title="hint"|<a [^>]*title="hint"[^>]*href="https:\/\/example.org"/,
    )
  })

  it('a link opened in a new window, its language and a file to download', () => {
    const html = markup('=para\nL<x|https://example.org :new :lang<ru> :download<report.txt>>\n')
    const link = html.slice(html.indexOf('<a '), html.indexOf('>', html.indexOf('<a ')) + 1)
    expect(link).toContain('target="_blank"')
    expect(link).toContain('hrefLang="ru"')
    expect(link).toContain('download="report.txt"')
  })

  it('a title and a file name written on a link inside hidden content are hidden with it', () => {
    const html = markup(
      '=begin DESCRIPTION :masked\n\nL<label|https://example.org :title<secret-title> :download<secret-file>>\n\n=end DESCRIPTION\n',
    )
    expect(html).toContain('href="https://example.org"')
    expect(html).not.toContain('secret-title')
    expect(html).not.toContain('secret-file')
  })

  it('a footnote inside a link gives no link within a link', () => {
    const html = markup('=para\nL<site N<note>|https://example.org>\n')
    const inside = html.slice(html.indexOf('href="https://example.org"'))
    expect(inside.slice(0, inside.indexOf('</a>'))).not.toContain('<a ')
  })

  it.each([
    ['in the document itself', '=para\nL<x|file:sub/x.podlite>\n', undefined],
    ['from an alias', '=alias l L<x|file:sub/x.podlite>\n\n=para\nA<l>\n', undefined],
    [
      'from an included document in the same directory',
      '=include file:part.podlite\n',
      (path: string) => (path.endsWith('part.podlite') ? '=para\nL<x|file:sub/x.podlite>\n' : null),
    ],
  ])('a relative file: link %s becomes absolute', (_where, text, reader) => {
    expect(hrefs(markup(text, reader as any))).toContain('file:///docs/sub/x.podlite')
  })

  it('a file: link from the home directory and an absolute one', () => {
    const html = markup('=para\nL<a|file:/abs/a.podlite> L<b|file:~/b.podlite>\n')
    expect(hrefs(html)).toContain('file:/abs/a.podlite')
    expect(hrefs(html)).toContain('file:///home/user/b.podlite')
  })
})

describe('a picture inside hidden content', () => {
  it('its caption is hidden with the content', () => {
    const html = markup('=begin DESCRIPTION :masked\n\nP<secret|https://example.org/a.png>\n\n=end DESCRIPTION\n')
    expect(html).toContain('https://example.org/a.png')
    expect(html).not.toContain('secret')
  })
})
