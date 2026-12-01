import { describe, expect, it } from 'vitest'
import { ChangeSet, Text } from '@codemirror/state'
import { applyEdit, kept, separator, toLF, withEdit } from './line-endings'

// an edit made in the editor's text (LF) of the given source, laid onto the source
const edit = (source: string, spec: Parameters<typeof ChangeSet.of>[0]) =>
  withEdit(source, ChangeSet.of(spec, toLF(source).length))

describe('an edit laid onto the bytes of a file', () => {
  it('keeps CRLF around a typed letter', () => {
    expect(edit('ab\r\ncd\r\n', { from: 4, insert: 'X' })).toBe('ab\r\ncXd\r\n')
  })

  it('gives a typed line break the CRLF of the file', () => {
    expect(edit('ab\r\ncd', { from: 1, insert: '\n' })).toBe('a\r\nb\r\ncd')
  })

  it('takes a CRLF away whole when the edit runs over it', () => {
    expect(edit('ab\r\ncd', { from: 1, to: 4 })).toBe('ad')
  })

  it('puts text at the very end after a CRLF', () => {
    expect(edit('ab\r\n', { from: 3, insert: 'X' })).toBe('ab\r\nX')
  })

  it('uses the first line ending of the file, not the most frequent one', () => {
    expect(edit('a\nb\r\nc\r\nd', { from: 7, insert: '\nX' })).toBe('a\nb\r\nc\r\nd\nX')
  })

  it('uses a lone CR when it comes first', () => {
    expect(separator('a\rb\nc\r\nd')).toBe('\r')
    expect(edit('a\rb\nc\r\nd', { from: 1, insert: '\nX' })).toBe('a\rX\rb\nc\r\nd')
  })

  it('places two edits of one change set, the first changing the length, the second after several CRLF', () => {
    expect(
      edit('one\r\ntwo\r\nthree\r\nfour', [
        { from: 0, to: 3, insert: 'ONE!' },
        { from: 14, insert: '#' },
      ]),
    ).toBe('ONE!\r\ntwo\r\nthree\r\n#four')
  })

  it('does not join a lone CR and an LF into one line ending when the line between them goes', () => {
    expect(edit('a\rb\nc\r\nd', { from: 2, to: 3 })).toBe('a\r\r\nc\r\nd')
  })

  it('replaces the whole text without a CR left over', () => {
    expect(edit('ab\r\ncd\r\n', { from: 0, to: 6, insert: 'X' })).toBe('X')
  })

  it('keeps LF and a text without a last line break exact', () => {
    expect(edit('a\nb', { from: 3, insert: 'c' })).toBe('a\nbc')
  })

  it('gives LF to the lines of an empty document and of one with no line ending', () => {
    expect(edit('', { from: 0, insert: 'a\nb' })).toBe('a\nb')
    expect(edit('ab', { from: 2, insert: '\nc' })).toBe('ab\nc')
  })

  it('counts UTF-16 code units, as the editor does', () => {
    expect(edit('\u{1F600}a\r\nb', { from: 3, insert: 'X' })).toBe('\u{1F600}aX\r\nb')
  })

  it('finds a place after many CRLF and lone CR, and right at a line start after a CRLF', () => {
    const source = 'a\r\nb\rc\r\n\r\nd\ne\r\nf'
    // the editor's text: a\nb\nc\n\nd\ne\nf; 7 is the start of d, right after the blank line's CRLF, 12 the end
    expect(
      edit(source, [
        { from: 7, insert: 'Y' },
        { from: 12, insert: 'Z' },
      ]),
    ).toBe('a\r\nb\rc\r\n\r\nYd\ne\r\nfZ')
    // the line ending of the blank line (6 to 7) goes whole
    expect(edit(source, { from: 6, to: 7 })).toBe('a\r\nb\rc\r\nd\ne\r\nf')
  })
})

describe('the check of an edit against the editor', () => {
  const doc = (text: string) => Text.of(text.split('\n'))

  it('lays an edit that agrees and gives no error', () => {
    const changes = ChangeSet.of({ from: 0, to: 1, insert: 'X' }, 3)
    expect(applyEdit(kept('a\r\nb'), kept(''), doc('a\nb'), changes, doc('X\nb'))).toEqual({
      source: 'X\r\nb',
      shown: 'X\nb',
    })
  })

  it('reports a kept text that did not match the editor before the edit, though the result would', () => {
    const changes = ChangeSet.of({ from: 0, to: 1, insert: 'X' }, 3)
    const result = applyEdit(kept('X\r\nb'), kept(''), doc('a\nb'), changes, doc('X\nb'))
    expect(result.error).toMatch(/before an edit/)
    expect(result.source).toBe('X\nb')
  })

  it('reports a result that does not match the editor after the edit', () => {
    const changes = ChangeSet.of({ from: 0, to: 1, insert: 'X' }, 3)
    const result = applyEdit(kept('a\r\nb'), kept(''), doc('a\nb'), changes, doc('X\nb'), () => 'Y\r\nb')
    expect(result.error).toMatch(/laid onto/)
    expect(result.source).toBe('X\nb')
  })

  it('takes the bytes of the last load when the editor shows exactly its text again', () => {
    const loaded = kept('a\r\nb\nc')
    const changes = ChangeSet.of({ from: 0, to: 6, insert: 'a\nb\nc' }, 6)
    expect(applyEdit(kept('a\r\nb\ncx'), loaded, doc('a\nb\ncx'), changes, doc('a\nb\nc'))).toEqual(loaded)
  })
})
