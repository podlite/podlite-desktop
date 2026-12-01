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

// one feed per platform given; a package of another version, kind or name is refused, and so is a version other than
// package.json's or one an Electron copy would not read as newer than 0.9.x, and a date YAML would not read as it is
export function makeFeeds({ version, packageVersion, packages, date, read }) {
  if (version !== packageVersion) throw new Error(`version ${version} is not package.json's ${packageVersion}`)
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version ${version} is not x.y.z`)
  const [major, minor] = version.split('.').map(Number)
  if (major === 0 && minor <= 9) throw new Error(`version ${version} is not newer than every Electron copy (0.9.x)`)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(date))
    throw new Error(`date ${date} is not an ISO time in UTC`)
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
