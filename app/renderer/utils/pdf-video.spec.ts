import { replaceVideos, videoName } from './pdf-video'

describe('a video in the PDF', () => {
  it('a local video shows its name as it is on disk, never decoded and never its path', () => {
    expect(videoName('file:///Users/a/My Notes/media/clip.mp4')).toEqual({ name: 'clip.mp4', web: false })
    expect(videoName('file:///d/100%.mp4').name).toBe('100%.mp4')
    expect(videoName('file:///d/clip%20one.mp4').name).toBe('clip%20one.mp4')
    expect(videoName('file:///d/a%2Fb.mp4').name).toBe('a%2Fb.mp4')
    expect(videoName('file:///d/動画.mov').name).toBe('動画.mov')
    expect(videoName('file://C:\\docs\\media\\clip.mp4').name).toBe('clip.mp4')
    expect(videoName('file://C:\\docs\\clip%20one #1.mp4').name).toBe('clip%20one #1.mp4')
    expect(videoName('file://\\\\server\\share\\v.mp4').name).toBe('v.mp4')
  })

  it('a web video shows its decoded name, and the name as it is when it cannot be decoded', () => {
    expect(videoName('https://example.org/v/my%20clip.mp4?t=3')).toEqual({ name: 'my clip.mp4', web: true })
    expect(videoName('https://example.org/v/100%.mp4').name).toBe('100%.mp4')
  })

  it('each video becomes a frame with its name; a web one also shows its address; no path of the disk is left', () => {
    const html =
      '<html><body><p>a</p><video controls><source src="file:///Users/a/doc/media/clip.mp4"></video>' +
      '<video src="https://example.org/v/talk.mp4"></video></body></html>'
    const out = replaceVideos(html)
    const doc = new DOMParser().parseFromString(out, 'text/html')
    expect(doc.querySelectorAll('video')).toHaveLength(0)
    const frames = Array.from(doc.querySelectorAll('.pdf-video')).map(f => f.textContent)
    expect(frames).toEqual(['▶ clip.mp4', '▶ talk.mp4https://example.org/v/talk.mp4'])
    expect(out).not.toContain('/Users/a')
    expect(doc.querySelector('p')?.textContent).toBe('a')
  })

  it('a name with markup in it stays text', () => {
    const out = replaceVideos('<video src="file:///d/&lt;b&gt;x.mp4"></video>')
    const doc = new DOMParser().parseFromString(out, 'text/html')
    expect(doc.querySelector('b')).toBeNull()
    expect(doc.querySelector('.pdf-video')?.textContent).toBe('▶ <b>x.mp4')
  })

  it('a page without video is left as it is', () => {
    expect(replaceVideos('<p>x</p>')).toBe('<p>x</p>')
  })
})
