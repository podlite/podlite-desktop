// What electron-feeds.mjs does, apart from its command line, so the tests import it without running anything.
//
// Installed Electron copies (electron-updater 6.8.9, provider github) read latest-mac.yml or latest-linux.yml of the
// release marked Latest and compare its version with their own; a newer one is downloaded by the file named in it and
// checked by the sha512 there (base64), nothing else. On macOS the copy keeps the files whose name says arm64 when it
// runs on arm64 and there are any, the others otherwise (MacUpdater.filterFilesForArch), then takes the first zip:
// one universal zip, without arm64 in its name, is what both architectures take. On Linux it takes the AppImage.
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

// which file each feed names, by the name the release workflow gives it
export const FEEDS = {
  mac: { file: 'latest-mac.yml', name: v => new RegExp(`^podlite-${esc(v)}-universal-mac\\.zip$`) },
  linux: { file: 'latest-linux.yml', name: v => new RegExp(`^podlite_${esc(v)}_amd64\\.AppImage$`) },
}

function esc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function sha512(bytes) {
  return createHash('sha512').update(bytes).digest('base64')
}

// the feed as electron-builder writes it: the same keys in the same order, the date quoted
export function feedText({ version, name, bytes, date }) {
  const sum = sha512(bytes)
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sum}`,
    `    size: ${bytes.length}`,
    `path: ${name}`,
    `sha512: ${sum}`,
    `releaseDate: '${date}'`,
    '',
  ].join('\n')
}

// a time in UTC as toISOString writes it (the milliseconds may be left out) that names a moment which exists
function isUtcTime(date) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(date)) return false
  const time = new Date(date)
  return !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 19) === date.slice(0, 19)
}

// why an Electron copy would not take this version as its update, or null: electron-updater reads it as SemVer and takes
// it only when newer than its own (AppUpdater.js), so a stable x.y.z without leading zeros, newer than every 0.9.x
export function versionProblem(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return `version ${version} is not x.y.z`
  // semver refuses a part above the largest safe integer (semver/classes/semver.js)
  if (version.split('.').some(n => !Number.isSafeInteger(Number(n)))) return `version ${version} has a part too large`
  const [major, minor] = version.split('.').map(Number)
  if (major === 0 && minor <= 9) return `version ${version} is not newer than every Electron copy (0.9.x)`
  return null
}

// one feed per platform given; a package of another version, kind or name is refused, and so is a version other than
// package.json's or one an Electron copy would not read as newer than 0.9.x, and a date YAML would not read as it is
export function makeFeeds({ version, packageVersion, packages, date, read }) {
  if (version !== packageVersion) throw new Error(`version ${version} is not package.json's ${packageVersion}`)
  const wrong = versionProblem(version)
  if (wrong) throw new Error(wrong)
  if (!isUtcTime(date)) throw new Error(`date ${date} is not an ISO time in UTC`)
  const out = {}
  for (const [platform, path] of packages) {
    const feed = FEEDS[platform]
    if (!feed) throw new Error(`unknown platform ${platform}`)
    if (out[feed.file]) throw new Error(`${platform} given twice`)
    const name = basename(path)
    if (!feed.name(version).test(name)) throw new Error(`${name} is not the ${platform} package of ${version}`)
    out[feed.file] = feedText({ version, name, bytes: read(path), date })
  }
  if (Object.keys(out).length === 0) throw new Error('no package given')
  return out
}

// The Windows copies refuse any unsigned package (D-103), so their feed stays the 0.9.0 release's own latest.yml, byte for
// byte, with the installer it names beside it in the new release: nothing newer is seen, and the named file is there
// (plan D-89, fork Р1 (б)). The digests are GitHub's for the assets of v0.9.0.
export const LEGACY_WINDOWS = {
  feed: { name: 'latest.yml', size: 323, sha256: 'ad4290f22da64aa45b3525a82c831899608e5162b33c7ef162b9928130a2904a' },
  files: [
    {
      name: 'Podlite-Setup-0.9.0.exe',
      size: 110701270,
      sha256: 'f8ee060d1fc05d7e59ef93dbcf63e8c6dd8ca0a6322c169e297e604a36352a2b',
    },
  ],
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

// A feed in the form electron-builder writes and feedText writes, read strictly: only the lines that form has, each key
// once and in that order (version, files, path, sha512, releaseDate), every file with its url and sha512. What is checked is what was uploaded, not whatever a YAML reader would take.
export function parseFeed(text) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const feed = { files: [] }
  const seen = new Set()
  let file = null
  let inFiles = false
  const fail = (n, why) => {
    throw new Error(`line ${n + 1}: ${why}`)
  }
  // a plain word, or one in single quotes (the date)
  const word = (raw, n) => {
    const quoted = /^'([^'\s]+)'$/.exec(raw)
    if (quoted) return quoted[1]
    if (!/^[^'"#:\s]+$/.test(raw)) fail(n, `value ${JSON.stringify(raw)} is not one plain word`)
    return raw
  }
  const ORDER = ['version', 'files', 'path', 'sha512', 'releaseDate']
  const FILE_ORDER = ['sha512', 'size', 'blockMapSize']
  const next = (key, n) => {
    if (seen.has(key)) fail(n, `${key} given twice`)
    const missing = ORDER.slice(0, ORDER.indexOf(key)).find(k => !seen.has(k))
    if (missing) fail(n, `${key} before ${missing}`)
    seen.add(key)
  }
  lines.forEach((line, n) => {
    let m
    if (line === 'files:') {
      next('files', n)
      inFiles = true
    } else if (inFiles && (m = /^ {2}- url: (.*)$/.exec(line))) {
      file = { url: word(m[1], n) }
      feed.files.push(file)
    } else if (file && (m = /^ {4}(sha512|size|blockMapSize): (.*)$/.exec(line))) {
      if (m[1] in file) fail(n, `${m[1]} given twice for ${file.url}`)
      // a file's keys in their order too: sha512, size, blockMapSize
      const later = Object.keys(file).find(k => FILE_ORDER.indexOf(k) > FILE_ORDER.indexOf(m[1]))
      if (later || (m[1] !== 'sha512' && !('sha512' in file))) fail(n, `${m[1]} out of order for ${file.url}`)
      if (m[1] !== 'sha512' && !/^\d+$/.test(m[2])) fail(n, `${m[1]} is not a number`)
      file[m[1]] = m[1] === 'sha512' ? word(m[2], n) : Number(m[2])
    } else if ((m = /^(version|path|sha512|releaseDate): (.*)$/.exec(line))) {
      next(m[1], n)
      inFiles = false
      file = null
      feed[m[1]] = word(m[2], n)
    } else fail(n, `not a line of a feed: ${JSON.stringify(line)}`)
  })
  for (const key of ['version', 'files', 'path', 'sha512', 'releaseDate'])
    if (!seen.has(key)) throw new Error(`no ${key}`)
  if (feed.files.length === 0) throw new Error('no files')
  for (const f of feed.files) if (!f.sha512) throw new Error(`${f.url} has no sha512`)
  return feed
}

// What is wrong with the Electron feeds of a release, read back from it: assets are the names of its files, read(name)
// the bytes of a file downloaded from it (null when there are none). latest-mac.yml and latest-linux.yml must name this
// version and one file each, the one the copy takes, with the size and sha512 of the bytes the release serves;
// latest.yml must be the 0.9.0 release's own, with the files it names served as they were. Empty: fit to be Latest.
export function releaseProblems({ version, assets, read, legacy = LEGACY_WINDOWS }) {
  const out = []
  const served = new Set(assets)
  const bytesOf = name => (served.has(name) ? read(name) : null)
  for (const [platform, { file: feedName, name }] of Object.entries(FEEDS)) {
    const text = bytesOf(feedName)
    if (!text) {
      out.push(`${feedName}: not in the release`)
      continue
    }
    let feed
    try {
      feed = parseFeed(text.toString('utf8'))
    } catch (e) {
      out.push(`${feedName}: ${e.message}`)
      continue
    }
    if (feed.version !== version) out.push(`${feedName}: version ${feed.version}, not ${version}`)
    const wrong = versionProblem(feed.version)
    if (wrong) out.push(`${feedName}: ${wrong}`)
    if (feed.files.length !== 1) out.push(`${feedName}: ${feed.files.length} files, not one`)
    const [file] = feed.files
    if (feed.path !== file.url) out.push(`${feedName}: path ${feed.path} is not ${file.url}`)
    if (feed.sha512 !== file.sha512) out.push(`${feedName}: the sha512 of path is not the file's`)
    if (!isUtcTime(feed.releaseDate)) out.push(`${feedName}: releaseDate ${feed.releaseDate} is not an ISO time in UTC`)
    // the exact name first: no other name is read, so no path, address or query can reach the bytes
    if (!name(version).test(file.url)) {
      out.push(`${feedName}: ${file.url} is not the ${platform} package of ${version}`)
      continue
    }
    const bytes = bytesOf(file.url)
    if (!bytes) {
      out.push(`${feedName}: ${file.url} is not served by the release`)
      continue
    }
    if (file.size !== bytes.length) out.push(`${feedName}: size ${file.size}, the file has ${bytes.length} bytes`)
    if (file.sha512 !== sha512(bytes)) out.push(`${feedName}: the sha512 is not the file's`)
    // and the text is the one this file writes for these bytes, byte for byte (no blockMapSize, the date quoted, ...)
    const own = feedText({ version, name: file.url, bytes, date: feed.releaseDate })
    if (out.every(p => !p.startsWith(`${feedName}:`)) && text.toString('utf8') !== own)
      out.push(`${feedName}: not the text this release writes for its file`)
  }
  return [...out, ...legacyProblems(bytesOf, legacy)]
}

// the Windows feed and the files it names, as LEGACY_WINDOWS gives them (read(name): bytes or null)
export function legacyProblems(read, legacy = LEGACY_WINDOWS) {
  const out = []
  for (const { name, size, sha256: sum } of [legacy.feed, ...legacy.files]) {
    const bytes = read(name)
    if (!bytes) out.push(`${name}: not in the release`)
    else if (bytes.length !== size || sha256(bytes) !== sum) out.push(`${name}: not the file of the 0.9.0 release`)
  }
  return out
}
