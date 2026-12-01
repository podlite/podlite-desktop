// A video in the PDF (plan D-84): the engine prints no frame of it, so on the PDF path each video becomes a frame with
// its file's name. A local video gets the name only — its address would carry the path of the author's disk into a PDF
// meant to be sent, and Electron's PDF had none; a web video gets its address as visible text as well (link annotations
// do not reach the PDF on macOS and Linux). The exported HTML keeps its videos: this runs on the PDF path only.

// the name a video shows: the internal file:// address carries the raw path, so it is not URI-decoded (a literal % or
// %20 in a name stays); a web address's last path part is decoded, and left as it is when it cannot be
export const videoName = (src: string): { name: string; web: boolean } => {
  if (/^https?:\/\//i.test(src)) {
    let part = src
    try {
      part = new URL(src).pathname.split('/').filter(Boolean).pop() || src
    } catch {
      part = src
    }
    try {
      return { name: decodeURIComponent(part), web: true }
    } catch {
      return { name: part, web: true }
    }
  }
  const path = src.replace(/^file:\/\//i, '')
  return { name: path.split(/[/\\]/).filter(Boolean).pop() || path, web: false }
}

export const replaceVideos = (html: string): string => {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const videos = Array.from(doc.querySelectorAll('video'))
  if (videos.length === 0) return html
  for (const video of videos) {
    const src = video.getAttribute('src') || video.querySelector('source')?.getAttribute('src') || ''
    const { name, web } = videoName(src)
    const frame = doc.createElement('div')
    frame.className = 'pdf-video'
    frame.setAttribute(
      'style',
      'border: 1px solid #999; border-radius: 4px; padding: 12px 16px; display: inline-block; color: #333; font-size: 14px',
    )
    const title = doc.createElement('div')
    title.textContent = `▶ ${name}`
    frame.appendChild(title)
    if (web) {
      const address = doc.createElement('div')
      address.setAttribute('style', 'font-size: 11px; color: #555; word-break: break-all')
      address.textContent = src
      frame.appendChild(address)
    }
    video.replaceWith(frame)
  }
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML
}
