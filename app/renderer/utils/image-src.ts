// Pictures for the preview and the export. A local picture becomes a data URL read by the main
// process: the Mac App Store sandbox does not let the page load file:// itself. A video, a remote
// address and a picture that could not be read keep their address, so a broken picture still
// shows the broken-image icon instead of nothing.

export interface ImageResolver {
  imageSrc: (src: string, baseDir?: string) => string | Promise<string>
  // pictures asked for and not answered yet; the export waits until there are none
  pending: () => number
  // the preview is done with this resolver (another document, the window gone): reads of videos still running stop,
  // and the video addresses it made are forgotten
  dispose: () => void
}

// Reads a local video into a Blob (Linux: WebKitGTK's media player refuses the asset protocol, plan D-87 Р3). It asks
// admit with the file's size before it reads the bytes; admit refusing, or any failure, gives null. The preview plays
// the bytes from a data: address: WebKitGTK 2.52's media player sometimes reads wrong bytes from a blob: one (measured
// 26.11: 4 failures in 20 on the 30 MB clip, 0 in 20 from data:).
export type VideoLoader = (
  fileUrl: string,
  options: { signal: AbortSignal; admit: (total: number) => boolean },
) => Promise<Blob | null>

// a policy measured on the Linux guest (plan D-87, Р3 «Предел»): the largest clip seen playing from a data: address
// (49 998 071 bytes 5 in 5; 64 228 569 bytes 0 in 5); above it a video is not read
export const VIDEO_FILE_LIMIT = 49998071
export const VIDEO_DOCUMENT_BUDGET = 49998071

// each data: address the preview plays a local video from, with the file address it was read from; the probe build of
// the acceptance kit names a video and asks its range by it (media-probe.ts)
export const videoOrigins = new Map<string, string>()
// files with equal bytes would have equal data: addresses: a fragment of its own tells each apart (the player ignores
// it, measured 26.11: 8 in 8)
let published = 0

// video, when given, turns a local video's address into one the page can play (the preview: the asset protocol, plan
// D-83); without it a video keeps its address (the export). loadVideo, when given as well, reads the video into a
// Blob the page plays from a data: address instead
const dataUrlOf = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })

export const makeImageResolver = (
  read: (path: string) => Promise<string | null>,
  video?: (src: string) => string,
  loadVideo?: VideoLoader,
  limits = { file: VIDEO_FILE_LIMIT, document: VIDEO_DOCUMENT_BUDGET },
): ImageResolver => {
  // the picture asks once while rendering and once more in an effect: one read serves both
  const asked = new Map<string, Promise<string>>()
  const open = new Set<Promise<string>>()
  // videos read into Blobs: one read per file, one at a time, within the budget of the document
  const videos = new Map<string, PromiseLike<string>>()
  const owned = new Map<string, number>()
  const running = new Set<AbortController>()
  let queue: Promise<unknown> = Promise.resolve()
  let used = 0
  let disposed = false

  const readVideo = async (src: string, address: string): Promise<string> => {
    if (disposed) return address
    const controller = new AbortController()
    running.add(controller)
    let reserved = 0
    const admit = (total: number) => {
      if (disposed) return false
      if (total > limits.file) {
        console.warn(`video ${src}: file limit (${total} bytes, at most ${limits.file})`)
        return false
      }
      if (used + total > limits.document) {
        console.warn(`video ${src}: document budget (${total} bytes, ${limits.document - used} left)`)
        return false
      }
      used += total
      reserved = total
      return true
    }
    try {
      const blob = await loadVideo!(src, { signal: controller.signal, admit })
      if (!blob || disposed) return address
      const url = `${await dataUrlOf(blob)}#v${++published}`
      if (disposed) return address
      owned.set(url, reserved)
      videoOrigins.set(url, src)
      // the reservation stays with the address until the resolver is disposed
      reserved = 0
      return url
    } catch {
      return address
    } finally {
      running.delete(controller)
      if (reserved && !disposed) used -= reserved
    }
  }

  // nothing is read while the preview renders (HookedImage asks in useMemo): the first then, in its effect, queues the
  // read; one that comes to its turn after dispose reads nothing
  const lazyVideo = (src: string, address: string): PromiseLike<string> => {
    let answer: Promise<string> | undefined
    return {
      then(onDone, onFailed) {
        if (!answer) {
          answer = queue.then(() => readVideo(src, address))
          queue = answer
        }
        return answer.then(onDone, onFailed)
      },
    }
  }

  const imageSrc = (src: string, baseDir?: string): string | Promise<string> => {
    if (/(mp4|mov)$/.test(src)) {
      if (!video || !src.startsWith('file://')) return src
      const address = video(src)
      if (!loadVideo) return address
      let known = videos.get(src)
      if (!known) videos.set(src, (known = lazyVideo(src, address)))
      // HookedImage takes it through Promise.resolve, which needs only then
      return known as Promise<string>
    }
    if (!src.startsWith('file://')) return src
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

  const dispose = () => {
    disposed = true
    for (const controller of running) controller.abort()
    for (const url of owned.keys()) videoOrigins.delete(url)
    owned.clear()
    used = 0
  }

  return { imageSrc, pending: () => open.size, dispose }
}
