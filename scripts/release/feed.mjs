#!/usr/bin/env node
// Writes the updater feed of the Tauri release (stable-latest.json) from the packages of one build,
// after checking each package the way an installed app would take it (plan D-85): the version is the one in
// package.json; every platform asked for is there; the file is the kind the plugin installs on that platform and its
// bytes are of that platform's architecture; the signature is of these bytes by the public key of this build, and the
// version it vouches for is the feed's (the plugin refuses a package signed for another version); the address is the
// release download of the file's own name.
//
//   feed.mjs --version 0.10.0 --pubkey key.pub --base-url https://github.com/<owner>/<repo>/releases/download/v0.10.0 \
//     --require darwin-aarch64,darwin-x86_64,windows-x86_64,linux-x86_64 [--notes notes.md] [--date 2026-11-21T00:00:00Z] \
//     --out stable-latest.json darwin-aarch64=podlite_0.10.0_universal.app.tar.gz ...
//
// Each package's signature is the file next to it with .sig added. A Windows installer is opened with 7-Zip (7zz or 7z
// on PATH, or SEVENZIP) to read the architecture of the podlite.exe inside: the NSIS loader itself is always x86.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeFeed } from './feed-lib.mjs'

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
  for (const need of ['version', 'pubkey', 'base-url', 'require', 'out']) {
    if (!opts[need]) throw new Error(`--${need} is needed`)
  }
  const packageVersion = JSON.parse(readFileSync(opts.package ?? 'package.json', 'utf8')).version
  const feed = makeFeed({
    version: opts.version,
    packageVersion,
    pubkey: readFileSync(opts.pubkey, 'utf8'),
    baseUrl: opts['base-url'],
    require: opts.require.split(',').filter(Boolean),
    packages,
    notes: opts.notes ? readFileSync(opts.notes, 'utf8') : '',
    date: opts.date ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  })
  writeFileSync(opts.out, JSON.stringify(feed, null, 2) + '\n')
  console.log(`${opts.out}: ${feed.version} -> ${Object.keys(feed.platforms).join(', ')}`)
}

// always run: this file is only the command line (the library is feed-lib.mjs)
try {
  main(process.argv.slice(2))
} catch (e) {
  console.error(`feed: ${e.message}`)
  process.exit(1)
}
