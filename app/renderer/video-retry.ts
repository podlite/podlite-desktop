// WebKitGTK 2.52's media player sometimes reads wrong bytes from a blob: address while it loads (measured 26.11: 4
// failures in 20 on the 30 MB clip; loaded again, the same element played 20 in 20 and jumped as asked, plan D-87 Р3).
// A local video played from memory that fails is loaded again, twice at most for one element and address; a third
// failure is said in the console. A failing source fires its error on the source element, a failing decode on the video.

import { videoOrigins } from './utils/image-src'

export const VIDEO_RELOADS = 2

export const startVideoRetry = (root: Document = document) => {
  const tries = new WeakMap<HTMLVideoElement, { src: string; reloads: number }>()
  const onError = (event: Event) => {
    const target = event.target
    const video =
      target instanceof HTMLVideoElement ? target : target instanceof HTMLSourceElement ? target.parentElement : null
    if (!(video instanceof HTMLVideoElement)) return
    const src = target instanceof HTMLSourceElement ? target.src : video.currentSrc
    if (!videoOrigins.has(src)) return
    const seen = tries.get(video)
    const reloads = seen && seen.src === src ? seen.reloads : 0
    if (reloads >= VIDEO_RELOADS) {
      console.warn(`video ${videoOrigins.get(src)}: failed after ${VIDEO_RELOADS + 1} loads`)
      return
    }
    tries.set(video, { src, reloads: reloads + 1 })
    video.load()
  }
  // errors do not bubble: the document hears them as they go down
  root.addEventListener('error', onError, true)
  return () => root.removeEventListener('error', onError, true)
}
