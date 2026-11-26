// WebKitGTK 2.52's media player reads a blob: source bigger than 2 MB wrongly at times when it preloads it whole
// (WebKit bug 328164, the 2 MB ring buffer of blob: sources with preload=auto; measured 26.11 on the 30 MB clip: 4
// failures in 20, and several videos at once fail more; with preload=metadata 20 in 20 played and jumped as asked,
// plan D-87 R3). Every video of the preview gets preload=metadata as it is added, before it starts loading. A video
// played from memory that fails all the same is loaded again, twice at most for one element and address; a third
// failure is said in the console. A failing source fires its error on the source element, a failing decode on the video.
// A video the preview did not read (over the limits) is marked with why, and App.css says it in place of the player; the
// mark is worked out again when the video's source changes (the preview keeps the element when an edit changes its
// address in place), and taken away when the new address was not refused.

import { videoOrigins, videoRefusals } from './utils/image-src'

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
  const mark = (video: HTMLVideoElement) => {
    const why = videoRefusals.get(video.querySelector('source')?.src || video.src)
    if (why) video.dataset.videoRefused = why
    else delete video.dataset.videoRefused
  }
  // a mutation is heard before the element's own load starts (that waits for a task of its own)
  const added = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        const video =
          record.target instanceof HTMLVideoElement ? record.target : (record.target as Element).parentElement
        if (video instanceof HTMLVideoElement) mark(video)
        continue
      }
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof Element)) continue
        const videos = node instanceof HTMLVideoElement ? [node] : Array.from(node.querySelectorAll('video'))
        for (const video of videos) {
          video.preload = 'metadata'
          mark(video)
        }
      }
    }
  })
  added.observe(root.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
  return () => {
    root.removeEventListener('error', onError, true)
    added.disconnect()
  }
}
