// The preview's local videos read into Blobs (Linux, plan D-87 R3) across a change of document: the video of the new
// document is mounted anew (its own element, never the old one with an address the old resolver revoked), and a read
// of the old document that ends late publishes nothing into the new one.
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
  let made = 0
  beforeEach(() => {
    made = 0
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => `blob:tauri://localhost/${++made}`,
      revokeObjectURL: () => {},
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('the new document mounts its own video; the old read ending late publishes nothing', async () => {
    const finish: Record<string, () => void> = {}
    const loader = (doc: string) => (src: string, { admit }: { signal: AbortSignal; admit: (n: number) => boolean }) =>
      new Promise<Blob | null>(resolve => (finish[doc] = () => resolve(admit(4) ? new Blob(['abcd']) : null)))
    const root = document.body.appendChild(document.createElement('div'))
    const draw = (file: string, images: ReturnType<typeof makeImageResolver>) =>
      act(() => {
        ReactDOM.render(
          <div>{onConvertSource('=for picture :src<v.mp4>\n', file, false, undefined, undefined, images).result}</div>,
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
      expect(first.querySelector('source')!.getAttribute('src')).toBe('blob:tauri://localhost/1')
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
      expect(second.querySelector('source')!.getAttribute('src')).toBe('blob:tauri://localhost/2')
      expect(videoOrigins.get('blob:tauri://localhost/2')).toBe('file:///e/v.mp4')
      expect(videoOrigins.has('blob:tauri://localhost/1')).toBe(false)
      b.dispose()
    } finally {
      ReactDOM.unmountComponentAtNode(root)
      root.remove()
    }
  })

  it('a read of the old document still running when it is left makes no address at all', async () => {
    let finishA = () => {}
    const started: string[] = []
    const loadA = (src: string, { admit }: { signal: AbortSignal; admit: (n: number) => boolean }) => {
      started.push(src)
      return new Promise<Blob | null>(resolve => (finishA = () => resolve(admit(4) ? new Blob(['abcd']) : null)))
    }
    const root = document.body.appendChild(document.createElement('div'))
    try {
      const a = makeImageResolver(() => Promise.resolve(null), asset, loadA)
      await act(() => {
        ReactDOM.render(
          <div>
            {onConvertSource('=for picture :src<v.mp4>\n', '/d/a.podlite', false, undefined, undefined, a).result}
          </div>,
          root,
        )
      })
      await flush()
      expect(started).toEqual(['file:///d/v.mp4'])
      a.dispose()
      finishA()
      await flush()
      expect(made).toBe(0)
      expect([...videoOrigins.values()]).not.toContain('file:///d/v.mp4')
    } finally {
      ReactDOM.unmountComponentAtNode(root)
      root.remove()
    }
  })
})
