// Pictures for the preview and the export. A local picture becomes a data URL read by the main
// process: the Mac App Store sandbox does not let the page load file:// itself. A video, a remote
// address and a picture that could not be read keep their address, so a broken picture still
// shows the broken-image icon instead of nothing.

export interface ImageResolver {
  imageSrc: (src: string, baseDir?: string) => string | Promise<string>
  // pictures asked for and not answered yet; the export waits until there are none
  pending: () => number
}

export const makeImageResolver = (read: (path: string) => Promise<string | null>): ImageResolver => {
  // the picture asks once while rendering and once more in an effect: one read serves both
  const asked = new Map<string, Promise<string>>()
  const open = new Set<Promise<string>>()
  const imageSrc = (src: string, baseDir?: string): string | Promise<string> => {
    if (!src.startsWith('file://') || /(mp4|mov)$/.test(src)) return src
    const key = `${src}\u0000${baseDir ?? ''}`
    const known = asked.get(key)
    if (known) return known
    // the read starts at once; one that throws at once (no main process to ask) ends like a failed one
    let reading: Promise<string | null>
    try {
      reading = Promise.resolve(read(src.replace(/^file:\/\//, '')))
    } catch (e) {
      reading = Promise.reject(e)
    }
    const answer = reading.then(
      dataUrl => dataUrl || src,
      () => src,
    )
    asked.set(key, answer)
    open.add(answer)
    answer.then(() => open.delete(answer))
    return answer
  }
  return { imageSrc, pending: () => open.size }
}
