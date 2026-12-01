#!/usr/bin/env node
// Writes the feeds the installed Electron copies read (latest-mac.yml, latest-linux.yml) from the packages of one
// Tauri build, so the release marked Latest moves those copies to Tauri (plan D-69, «Ленты обновлений»).
//
//   electron-feeds.mjs --version 0.10.0 --out-dir <dir> [--date 2026-12-01T00:00:00.000Z] \
//     mac=podlite-0.10.0-universal-mac.zip linux=podlite_0.10.0_amd64.AppImage
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeFeeds } from './electron-feeds-lib.mjs'

function main(argv) {
  const opts = {}
  const packages = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i]
    else {
      const at = a.indexOf('=')
      if (at < 0) throw new Error(`not platform=file: ${a}`)
      packages.push([a.slice(0, at), a.slice(at + 1)])
    }
  }
  for (const need of ['version', 'out-dir']) {
    if (!opts[need]) throw new Error(`--${need} is needed`)
  }
  const feeds = makeFeeds({
    version: opts.version,
    packageVersion: JSON.parse(readFileSync(opts.package ?? 'package.json', 'utf8')).version,
    packages,
    date: opts.date ?? new Date().toISOString(),
    read: path => readFileSync(path),
  })
  for (const [file, text] of Object.entries(feeds)) {
    writeFileSync(join(opts['out-dir'], file), text)
    console.log(`${join(opts['out-dir'], file)}: ${opts.version}`)
  }
}

// always run: this file is only the command line (the library is electron-feeds-lib.mjs)
try {
  main(process.argv.slice(2))
} catch (e) {
  console.error(`electron-feeds: ${e.message}`)
  process.exit(1)
}
