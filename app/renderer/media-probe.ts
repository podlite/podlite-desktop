// A probe build of the acceptance kit (plan D-83) writes what the preview's media do into the page, where the kit reads
// it through the accessibility tree: each picture's width and the SHA-256 of the bytes it shows, each video's state and
// time, and the answer to a range request for the big video. It starts each video muted (play, never a jump in time),
// and a button of its own jumps the big video forward, so the kit can press it and see playing go on from there. Three control builds break it on purpose: a video paused
// as soon as it plays, a picture read from another file of the same size, a range asked one byte later than the kit reckons.
// A video read into memory (Linux, plan D-87 Р3) is named by the file it was read from, its range asked of that file's
// asset address; each video line carries its source line, the frames shown (or decoded, where the engine counts no
// shown ones) and, for a video played from memory, the SHA-256 of the bytes it plays.

import { videoOrigins } from './utils/image-src'
import { getPlatform } from './platform'

const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (buffer: ArrayBuffer) => hex(await crypto.subtle.digest('SHA-256', buffer))
const nameOf = (src: string) => decodeURIComponent(src.split(/[/\\]|%2F|%5C/i).pop() || src).replace(/\?.*$/, '')
// the file a video plays: its own address, or the one its Blob was read from
const originOf = (src: string) => videoOrigins.get(src) ?? src

export const startMediaProbe = (red: string | undefined) => {
  const told = document.body.appendChild(document.createElement('div'))
  told.style.cssText = 'position:fixed;left:4px;bottom:4px;font-size:9px;opacity:.6;white-space:pre;z-index:9999'
  const digests = new Map<string, string>()
  let range = ''
  const frozen = new WeakSet<HTMLVideoElement>()
  const started = new WeakSet<HTMLVideoElement>()
  const shown = new WeakMap<HTMLVideoElement, number>()
  const played = new Map<string, string>()
  let seek = ''
  const jump = told.parentElement!.appendChild(document.createElement('button'))
  jump.textContent = 'probe-seek'
  jump.style.cssText = 'position:fixed;right:4px;bottom:4px;font-size:9px;z-index:9999'
  jump.onclick = () => {
    const big = Array.from(document.querySelectorAll('video')).find(v => /big/.test(originOf(v.currentSrc)))
    if (!big) return
    const end = big.buffered.length ? big.buffered.end(big.buffered.length - 1).toFixed(1) : '0'
    const from = big.currentTime.toFixed(2)
    // listening before the jump: the seeked of this jump, not an earlier one
    big.addEventListener(
      'seeked',
      () => (seek = `seek from=${from} buffered=${end} reached=${big.currentTime.toFixed(2)}`),
      {
        once: true,
      },
    )
    big.currentTime = 40
  }
  const tick = async () => {
    const lines: string[] = []
    for (const img of Array.from(document.querySelectorAll('img'))) {
      if (!img.src.startsWith('data:')) continue
      if (!digests.has(img.src)) {
        digests.set(img.src, '')
        fetch(img.src)
          .then(r => r.arrayBuffer())
          .then(sha256)
          .then(d => digests.set(img.src, d))
          .catch(() => digests.set(img.src, 'error'))
      }
      lines.push(`img w=${img.naturalWidth} sha=${digests.get(img.src)} alt=${img.alt}`)
    }
    for (const video of Array.from(document.querySelectorAll('video'))) {
      const src = video.currentSrc || video.querySelector('source')?.src || ''
      const origin = originOf(src)
      // the control's pause waits for play before the video is started
      if (red === 'video-frozen' && !frozen.has(video)) {
        frozen.add(video)
        video.addEventListener('play', () => video.pause())
      }
      if (!started.has(video)) {
        started.add(video)
        video.muted = true
        // looped, so a short video still plays when the kit looks
        video.loop = true
        if ('requestVideoFrameCallback' in video) {
          const count = (_: number, meta: { presentedFrames: number }) => {
            shown.set(video, meta.presentedFrames)
            video.requestVideoFrameCallback(count)
          }
          video.requestVideoFrameCallback(count)
        }
        video.play().catch(() => {})
      }
      const fromMemory = /^(blob|data):/.test(src)
      if (fromMemory && !played.has(src)) {
        played.set(src, '')
        fetch(src)
          .then(r => r.arrayBuffer())
          .then(sha256)
          .then(d => played.set(src, d))
          .catch(() => played.set(src, 'error'))
      }
      const end = (r: TimeRanges) => (r.length ? r.end(r.length - 1).toFixed(1) : '0')
      const frames = shown.has(video)
        ? `shown=${shown.get(video)}`
        : `decoded=${video.getVideoPlaybackQuality?.().totalVideoFrames ?? '-'}`
      const line = video.closest('[data-line]')?.getAttribute('data-line') ?? '-'
      // the old fields first, in their old order (the macOS and Windows twins read them so); the new ones after
      lines.push(
        `video ${nameOf(origin)} rs=${video.readyState} t=${video.currentTime.toFixed(2)} seekable=${end(
          video.seekable,
        )} buffered=${end(video.buffered)} line=${line} ${frames} from=${src.slice(0, 5)}${
          fromMemory ? ` sha=${played.get(src)}` : ''
        }`,
      )
      if (!range && /big/.test(origin)) {
        range = 'asking'
        // the range is the asset protocol's answer for the file, also when the video plays from memory
        const asset = origin.startsWith('file://') ? getPlatform().mediaUrl(origin) : origin
        fetch(asset, { headers: { Range: red === 'range-shift' ? 'bytes=1000001-1000100' : 'bytes=1000000-1000099' } })
          .then(async r => {
            const body = await r.arrayBuffer()
            range = `range status=${r.status} content-range=${r.headers.get('content-range')} length=${
              body.byteLength
            } sha=${await sha256(body)}`
          })
          .catch(e => (range = `range error ${e}`))
      }
    }
    if (range && range !== 'asking') lines.push(range)
    if (seek) lines.push(seek)
    told.textContent = lines.join('\n') || 'media-probe'
  }
  setInterval(tick, 500)
}
