import { startVideoRetry, VIDEO_RELOADS } from './video-retry'
import { videoOrigins, videoRefusals } from './utils/image-src'

describe('a video played from memory that fails while it loads', () => {
  const made: (() => void)[] = []
  afterEach(() => {
    made.splice(0).forEach(stop => stop())
    videoOrigins.clear()
    videoRefusals.clear()
    document.body.innerHTML = ''
  })
  // a video with one source, as the preview draws it; load is the engine's, so the test counts it
  const video = (src: string) => {
    const v = document.body.appendChild(document.createElement('video'))
    const s = v.appendChild(document.createElement('source'))
    s.src = src
    v.load = vi.fn()
    return { v, s }
  }
  const fail = (target: Element) => target.dispatchEvent(new Event('error'))

  it('is loaded again, twice at most; the third failure is said in the console', () => {
    made.push(startVideoRetry())
    videoOrigins.set('blob:tauri://localhost/1', 'file:///d/a.mp4')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { v, s } = video('blob:tauri://localhost/1')
    fail(s)
    fail(s)
    expect(v.load).toHaveBeenCalledTimes(VIDEO_RELOADS)
    expect(warn).not.toHaveBeenCalled()
    fail(s)
    expect(v.load).toHaveBeenCalledTimes(VIDEO_RELOADS)
    expect(warn.mock.calls[0][0]).toMatch(/file:\/\/\/d\/a\.mp4: failed after 3 loads/)
    warn.mockRestore()
  })

  it('a failing decode on the video element itself counts the same way', () => {
    made.push(startVideoRetry())
    videoOrigins.set('blob:tauri://localhost/2', 'file:///d/b.mp4')
    const { v } = video('blob:tauri://localhost/2')
    Object.defineProperty(v, 'currentSrc', { get: () => 'blob:tauri://localhost/2' })
    fail(v)
    expect(v.load).toHaveBeenCalledTimes(1)
  })

  it('another address on the same element starts its count anew; a video not from memory is left alone', () => {
    made.push(startVideoRetry())
    videoOrigins.set('blob:tauri://localhost/3', 'file:///d/c.mp4')
    videoOrigins.set('blob:tauri://localhost/4', 'file:///d/c.mp4')
    const { v, s } = video('blob:tauri://localhost/3')
    fail(s)
    fail(s)
    s.src = 'blob:tauri://localhost/4'
    fail(s)
    expect(v.load).toHaveBeenCalledTimes(3)
    const other = video('https://x.org/a.mp4')
    fail(other.s)
    expect(other.v.load).not.toHaveBeenCalled()
  })

  it('every video added to the page, alone or inside what is added, preloads its metadata only', async () => {
    made.push(startVideoRetry())
    const alone = document.body.appendChild(document.createElement('video'))
    const box = document.createElement('div')
    const inside = box.appendChild(document.createElement('video'))
    document.body.appendChild(box)
    await new Promise(r => setTimeout(r, 0))
    expect([alone.preload, inside.preload]).toEqual(['metadata', 'metadata'])
  })

  it('a video the preview did not read is marked with why; another is not', async () => {
    made.push(startVideoRetry())
    videoRefusals.set('asset://localhost/big.mp4', 'file')
    videoRefusals.set('asset://localhost/b.mp4', 'document')
    const add = (src: string) => {
      const v = document.createElement('video')
      v.appendChild(document.createElement('source')).src = src
      return document.body.appendChild(v)
    }
    const big = add('asset://localhost/big.mp4')
    const b = add('asset://localhost/b.mp4')
    const fine = add('blob:tauri://localhost/1')
    await new Promise(r => setTimeout(r, 0))
    expect([big.dataset.videoRefused, b.dataset.videoRefused, fine.dataset.videoRefused]).toEqual([
      'file',
      'document',
      undefined,
    ])
  })

  it('a source changed in place works the mark out again: taken away for a playable address, put on for a refused one', async () => {
    made.push(startVideoRetry())
    videoRefusals.set('asset://localhost/big.mp4', 'file')
    const v = document.createElement('video')
    const source = v.appendChild(document.createElement('source'))
    source.src = 'asset://localhost/big.mp4'
    document.body.appendChild(v)
    const tick = () => new Promise(r => setTimeout(r, 0))
    await tick()
    expect(v.dataset.videoRefused).toBe('file')
    source.src = 'blob:tauri://localhost/9'
    await tick()
    expect(v.dataset.videoRefused).toBeUndefined()
    source.src = 'asset://localhost/big.mp4'
    await tick()
    expect(v.dataset.videoRefused).toBe('file')
  })

  it('stopped, it reloads nothing', () => {
    const stop = startVideoRetry()
    stop()
    videoOrigins.set('blob:tauri://localhost/5', 'file:///d/e.mp4')
    const { v, s } = video('blob:tauri://localhost/5')
    fail(s)
    expect(v.load).not.toHaveBeenCalled()
  })
})
