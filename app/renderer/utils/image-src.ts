// Pictures for the preview and the export. A local picture becomes a data URL read by the main
// process: the Mac App Store sandbox does not let the page load file:// itself. A video, a remote
// address and a picture that could not be read keep their address, so a broken picture still
// shows the broken-image icon instead of nothing.

export interface ImageResolver {
  imageSrc: (src: string, baseDir?: string) => string | Promise<string>
  // pictures asked for and not answered yet; the export waits until there are none
  pending: () => number
  // the preview is done with this resolver (another document, the window gone): reads of videos still running stop,
  // and the blob: addresses it made are revoked, each once
  dispose: () => void
}

// Reads a local video into a Blob (Linux: WebKitGTK's media player refuses the asset protocol, plan D-87 R3). It asks
// admit with the file's size before it reads the bytes; admit refusing, or any failure, gives null.
export type VideoLoader = (
  fileUrl: string,
  options: { signal: AbortSignal; admit: (total: number) => boolean },
) => Promise<Blob | null>

// a policy measured on the Linux guest (plan D-87, R3 "limit"): above it a video is not read
export const VIDEO_FILE_LIMIT = 100 * 1024 * 1024
export const VIDEO_DOCUMENT_BUDGET = 100 * 1024 * 1024

// each blob: address the preview plays a local video from, with the file address it was read from; the probe build of
// the acceptance kit names a video and asks its range by it (media-probe.ts)
export const videoOrigins = new Map<string, string>()
// each address of a local video the preview did not read, with why: over the file limit or over the document's
// budget; the preview says so in place of the player (video-retry.ts marks the element, App.css shows the words)
export const videoRefusals = new Map<string, 'file' | 'document'>()
// how many live resolvers refused each address: the entry goes with the last of them
const refusalOwners = new Map<string, number>()

// video, when given, turns a local video's address into one the page can play (the preview: the asset protocol, plan
// D-83); without it a video keeps its address (the export). loadVideo, when given as well, reads the video into a
// Blob the page plays instead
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
  const refused = new Set<string>()
  const running = new Set<AbortController>()
  let queue: Promise<unknown> = Promise.resolve()
  let used = 0
  let disposed = false

  const refuse = (address: string, why: 'file' | 'document') => {
    videoRefusals.set(address, why)
    // a resolver owns an address once, however often a loader is refused for it
    if (refused.has(address)) return
    refused.add(address)
    refusalOwners.set(address, (refusalOwners.get(address) ?? 0) + 1)
  }

  const readVideo = async (src: string, address: string): Promise<string> => {
    if (disposed) return address
    const controller = new AbortController()
    running.add(controller)
    let reserved = 0
    const admit = (total: number) => {
      if (disposed) return false
      if (total > limits.file) {
        console.warn(`video ${src}: file limit (${total} bytes, at most ${limits.file})`)
        refuse(address, 'file')
        return false
      }
      if (used + total > limits.document) {
        console.warn(`video ${src}: document budget (${total} bytes, ${limits.document - used} left)`)
        refuse(address, 'document')
        return false
      }
      used += total
      reserved = total
      return true
    }
    try {
      const blob = await loadVideo!(src, { signal: controller.signal, admit })
      if (!blob || disposed) return address
      const url = URL.createObjectURL(blob)
      owned.set(url, reserved)
      videoOrigins.set(url, src)
      // the reservation stays with the address until it is revoked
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
    for (const url of owned.keys()) {
      URL.revokeObjectURL(url)
      videoOrigins.delete(url)
    }
    for (const address of refused) {
      const owners = (refusalOwners.get(address) ?? 1) - 1
      if (owners > 0) refusalOwners.set(address, owners)
      else {
        refusalOwners.delete(address)
        videoRefusals.delete(address)
      }
    }
    refused.clear()
    owned.clear()
    used = 0
  }

  return { imageSrc, pending: () => open.size, dispose }
}
