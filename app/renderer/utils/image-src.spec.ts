import { makeImageResolver } from './image-src'

describe('makeImageResolver', () => {
  it('a local picture is read once into a data URL, however often it is asked for', async () => {
    let answer: (v: string | null) => void = () => {}
    const read = vi.fn(() => new Promise<string | null>(resolve => (answer = resolve)))
    const images = makeImageResolver(read)
    const first = images.imageSrc('file:///docs/a.png', '/docs')
    const again = images.imageSrc('file:///docs/a.png', '/docs')
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('/docs/a.png')
    expect(images.pending()).toBe(1)
    answer('data:image/png;base64,AAAA')
    expect(await first).toBe('data:image/png;base64,AAAA')
    expect(await again).toBe('data:image/png;base64,AAAA')
    expect(images.pending()).toBe(0)
  })

  it('a Windows picture is read by its raw path, nothing decoded', async () => {
    const read = vi.fn(() => Promise.resolve('data:image/png;base64,AAAA'))
    const images = makeImageResolver(read)
    await images.imageSrc('file://C:\\n\\a b #1 x%20y.png')
    await images.imageSrc('file://\\\\server\\share\\p.png')
    expect(read.mock.calls).toEqual([['C:\\n\\a b #1 x%20y.png'], ['\\\\server\\share\\p.png']])
  })

  it('a picture that could not be read keeps its address', async () => {
    const images = makeImageResolver(() => Promise.resolve(null))
    expect(await images.imageSrc('file:///docs/missing.png')).toBe('file:///docs/missing.png')
    expect(images.pending()).toBe(0)
  })

  it('a failed read keeps the address too', async () => {
    const images = makeImageResolver(() => Promise.reject(new Error('no')))
    expect(await images.imageSrc('file:///docs/missing.png')).toBe('file:///docs/missing.png')
    expect(images.pending()).toBe(0)
  })

  it('a video, a remote picture and a relative address are given back at once, unread', () => {
    const read = vi.fn()
    const images = makeImageResolver(read)
    expect(images.imageSrc('file:///docs/clip.mp4')).toBe('file:///docs/clip.mp4')
    expect(images.imageSrc('file:///docs/clip.mov')).toBe('file:///docs/clip.mov')
    expect(images.imageSrc('https://example.org/a.png')).toBe('https://example.org/a.png')
    expect(images.imageSrc('a.png', '/docs')).toBe('a.png')
    expect(read).not.toHaveBeenCalled()
    expect(images.pending()).toBe(0)
  })
})

describe('makeImageResolver with no main process', () => {
  it('a read that throws at once keeps the address and leaves nothing pending', async () => {
    const images = makeImageResolver(() => {
      throw new TypeError('no ipcRenderer')
    })
    expect(await images.imageSrc('file:///docs/a.png')).toBe('file:///docs/a.png')
    expect(images.pending()).toBe(0)
  })

  it('a local video goes to the address the preview plays it from; a picture does not', async () => {
    const read = vi.fn(() => Promise.resolve('data:image/png;base64,AAA'))
    const video = vi.fn((src: string) => `asset://localhost/${encodeURIComponent(src.slice(7))}`)
    const images = makeImageResolver(read, video)
    expect(images.imageSrc('file:///n/My Film 100%20.mp4')).toBe('asset://localhost/%2Fn%2FMy%20Film%20100%2520.mp4')
    expect(images.imageSrc('https://x.org/a.mov')).toBe('https://x.org/a.mov')
    expect(await images.imageSrc('file:///n/a.png')).toBe('data:image/png;base64,AAA')
    expect(video).toHaveBeenCalledTimes(1)
    // without the video address (the export) a video keeps its own
    expect(makeImageResolver(read).imageSrc('file:///n/a.mp4')).toBe('file:///n/a.mp4')
  })
})
