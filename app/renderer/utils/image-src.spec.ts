import { makeImageResolver } from './image-src'

describe('makeImageResolver', () => {
  it('a local picture is read once into a data URL, however often it is asked for', async () => {
    let answer: (v: string | null) => void = () => {}
    const read = jest.fn(() => new Promise<string | null>(resolve => (answer = resolve)))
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
    const read = jest.fn()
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
})
