// The preview's local videos read into memory (Linux, plan D-87 Р3) across a change of document: the video of the new
// document is mounted anew (its own element, never the old one with the old resolver's address), and a read of the
// old document that ends late publishes nothing into the new one.
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'
import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'
import { makeImageResolver, videoOrigins } from '../utils/image-src'

setPlatform(fakePlatform({ readMediaAsDataUrl: () => Promise.resolve(null) }))

import { onConvertSource } from './App'

const asset = (src: string) => `asset://localhost/${encodeURIComponent(src.slice(7))}`
const flush = () =>
  act(
    () => new Promise<void>(r => setTimeout(r, 0)),
  )

describe('a local video in the preview, when the document changes', () => {
  it('the new document mounts its own video; the old read ending late publishes nothing', async () => {
    const finish: Record<string, () => void> = {}
    const loader = (doc: string) => (src: string, { admit }: { signal: AbortSignal; admit: (n: number) => boolean }) =>
      new Promise<Blob | null>(resolve => (finish[doc] = () => resolve(admit(4) ? new Blob(['abcd']) : null)))
    const root = document.body.appendChild(document.createElement('div'))
    const draw = (file: string, images: ReturnType<typeof makeImageResolver>) =>
      act(() => {
        ReactDOM.render(
          <div>{onConvertSource('=picture v.mp4\n', file, false, undefined, undefined, images).result}</div>,
          root,
        )
      })
    try {
      const a = makeImageResolver(() => Promise.resolve(null), asset, loader('a'))
      await draw('/d/a.podlite', a)
      await flush()
      finish.a()
      await flush()
      const first = root.querySelector('video')!
      const firstUrl = first.querySelector('source')!.getAttribute('src')!
      expect(firstUrl).toMatch(/^data:.*#v\d+$/)
      // the next document, at the same place in its text: the old resolver is disposed, the new one still reads
      const b = makeImageResolver(() => Promise.resolve(null), asset, loader('b'))
      a.dispose()
      await draw('/e/b.podlite', b)
      await flush()
      expect(root.querySelector('video')).toBeNull()
      finish.b()
      await flush()
      const second = root.querySelector('video')!
      expect(second).not.toBe(first)
      const secondUrl = second.querySelector('source')!.getAttribute('src')!
      expect(secondUrl).toMatch(/^data:.*#v\d+$/)
      expect(secondUrl).not.toBe(firstUrl)
      expect(videoOrigins.get(secondUrl)).toBe('file:///e/v.mp4')
      expect(videoOrigins.has(firstUrl)).toBe(false)
      b.dispose()
    } finally {
      ReactDOM.unmountComponentAtNode(root)
      root.remove()
    }
  })

  it('a read of the old document still running when it is left makes no address at all', async () => {
    let finishA = () => {}
    const loadA = (_src: string, { admit }: { signal: AbortSignal; admit: (n: number) => boolean }) =>
      new Promise<Blob | null>(resolve => (finishA = () => resolve(admit(4) ? new Blob(['abcd']) : null)))
    const root = document.body.appendChild(document.createElement('div'))
    try {
      const a = makeImageResolver(() => Promise.resolve(null), asset, loadA)
      await act(() => {
        ReactDOM.render(
          <div>{onConvertSource('=picture v.mp4\n', '/d/a.podlite', false, undefined, undefined, a).result}</div>,
          root,
        )
      })
      await flush()
      a.dispose()
      finishA()
      await flush()
      expect([...videoOrigins.values()]).not.toContain('file:///d/v.mp4')
    } finally {
      ReactDOM.unmountComponentAtNode(root)
      root.remove()
    }
  })
})
