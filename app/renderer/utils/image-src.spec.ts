import { makeImageResolver, videoOrigins } from './image-src'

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

// Videos read into Blobs and played from data: addresses (Linux, plan D-87 Р3): a loader of our own stands in for the
// shell's range reads
describe('makeImageResolver with a video loader', () => {
  const asset = (src: string) => `asset://localhost/${encodeURIComponent(src.slice(7))}`
  // the bytes a data: address carries, and its fragment
  const bytesOf = (url: string) => Buffer.from(url.slice(url.indexOf(',') + 1).split('#')[0], 'base64').length
  const isData = (url: string, size: number) => url.startsWith('data:') && /#v\d+$/.test(url) && bytesOf(url) === size
  // a loader whose reads the test ends by hand: each read admits its size first, as the shell's does
  const handLoader = () => {
    const reads: { src: string; signal: AbortSignal; finish: (size?: number) => void }[] = []
    const load = vi.fn(
      (src: string, { signal, admit }: { signal: AbortSignal; admit: (total: number) => boolean }) =>
        new Promise<Blob | null>(resolve =>
          reads.push({
            src,
            signal,
            finish: (size = 10) => resolve(admit(size) ? new Blob([new Uint8Array(size)]) : null),
          }),
        ),
    )
    return { load, reads }
  }
  const flush = () => new Promise(r => setTimeout(r, 0))

  it('asking while the preview renders reads nothing; the first then starts one read for every ask', async () => {
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load)
    const first = images.imageSrc('file:///d/a.mp4') as Promise<string>
    const again = images.imageSrc('file:///d/a.mp4') as Promise<string>
    expect(first).toBe(again)
    await flush()
    expect(load).not.toHaveBeenCalled()
    const one = Promise.resolve(first)
    const two = Promise.resolve(again)
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(load.mock.calls[0][0]).toBe('file:///d/a.mp4')
    reads[0].finish(10)
    const url = await one
    expect(isData(url, 10)).toBe(true)
    expect(await two).toBe(url)
    expect(videoOrigins.get(url)).toBe('file:///d/a.mp4')
    images.dispose()
  })

  it('two files of equal bytes get addresses of their own, each naming its file', async () => {
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load)
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    const b = Promise.resolve(images.imageSrc('file:///e/b.mp4'))
    await flush()
    reads[0].finish(10)
    await a
    await flush()
    reads[1].finish(10)
    const [ua, ub] = [await a, await b]
    expect(ua).not.toBe(ub)
    expect([videoOrigins.get(ua), videoOrigins.get(ub)]).toEqual(['file:///d/a.mp4', 'file:///e/b.mp4'])
    images.dispose()
  })

  it('reads go one at a time, in the order of their first then; one waiting when disposed never starts', async () => {
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load)
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    const b = Promise.resolve(images.imageSrc('file:///d/b.mp4'))
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(reads[0].src).toBe('file:///d/a.mp4')
    images.dispose()
    expect(reads[0].signal.aborted).toBe(true)
    reads[0].finish(10)
    expect(await a).toBe(asset('file:///d/a.mp4'))
    expect(await b).toBe(asset('file:///d/b.mp4'))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('a then after dispose starts no read and gives the asset address', async () => {
    const { load } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load)
    const asked = images.imageSrc('file:///d/a.mp4')
    images.dispose()
    expect(await asked).toBe(asset('file:///d/a.mp4'))
    expect(load).not.toHaveBeenCalled()
  })

  it('a read finished after dispose makes no address', async () => {
    // this read is admitted before dispose, so only the check at publication can stop it
    let finish = () => {}
    const load = vi.fn(
      (_src: string, { admit }: { signal: AbortSignal; admit: (total: number) => boolean }) =>
        new Promise<Blob | null>(resolve => {
          expect(admit(10)).toBe(true)
          finish = () => resolve(new Blob([new Uint8Array(10)]))
        }),
    )
    const images = makeImageResolver(vi.fn(), asset, load, { file: 100, document: 100 })
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    await flush()
    images.dispose()
    finish()
    expect(await a).toBe(asset('file:///d/a.mp4'))
    expect([...videoOrigins.values()]).not.toContain('file:///d/a.mp4')
  })

  it('above the file limit the read is refused as such, even with the whole budget free', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load, { file: 100, document: 1000 })
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    await flush()
    reads[0].finish(101)
    expect(await a).toBe(asset('file:///d/a.mp4'))
    expect(warn.mock.calls[0][0]).toMatch(/file limit/)
    warn.mockRestore()
  })

  it('the document budget: exactly at it is taken, past it refused as such; a failed read gives its bytes back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load, { file: 100, document: 110 })
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    await flush()
    reads[0].finish(60)
    expect(isData(await a, 60)).toBe(true)
    const b = Promise.resolve(images.imageSrc('file:///d/b.mp4'))
    await flush()
    reads[1].finish(51)
    expect(await b).toBe(asset('file:///d/b.mp4'))
    expect(warn.mock.calls[0][0]).toMatch(/document budget/)
    // a read that admits and then fails gives its reservation back
    const c = Promise.resolve(images.imageSrc('file:///d/c.mp4'))
    await flush()
    load.mockImplementationOnce(async (_src, { admit }) => (expect(admit(40)).toBe(true), null))
    const d = Promise.resolve(images.imageSrc('file:///d/d.mp4'))
    reads[2].finish(1)
    expect(isData(await c, 1)).toBe(true)
    expect(await d).toBe(asset('file:///d/d.mp4'))
    const e = Promise.resolve(images.imageSrc('file:///d/e.mp4'))
    await flush()
    reads[3].finish(49)
    expect(isData(await e, 49)).toBe(true)
    // the same file asked again is the same read, counted once
    expect(await images.imageSrc('file:///d/a.mp4')).toBe(await a)
    expect(load).toHaveBeenCalledTimes(5)
    warn.mockRestore()
  })

  it('dispose forgets the origins of its addresses; a refused read keeps the asset address', async () => {
    const { load, reads } = handLoader()
    const images = makeImageResolver(vi.fn(), asset, load)
    const a = Promise.resolve(images.imageSrc('file:///d/a.mp4'))
    await flush()
    reads[0].finish(10)
    const url = await a
    load.mockImplementationOnce(async () => null)
    expect(await images.imageSrc('file:///d/b.mp4')).toBe(asset('file:///d/b.mp4'))
    images.dispose()
    expect(videoOrigins.has(url)).toBe(false)
  })

  it('without a loader, or for a remote video, nothing changes: the address at once', () => {
    const { load } = handLoader()
    expect(makeImageResolver(vi.fn(), asset).imageSrc('file:///d/a.mp4')).toBe(asset('file:///d/a.mp4'))
    expect(makeImageResolver(vi.fn(), asset, load).imageSrc('https://x.org/a.mp4')).toBe('https://x.org/a.mp4')
    expect(makeImageResolver(vi.fn(), undefined, load).imageSrc('file:///d/a.mp4')).toBe('file:///d/a.mp4')
    expect(load).not.toHaveBeenCalled()
  })
})
