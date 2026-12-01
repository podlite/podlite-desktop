#!/usr/bin/env node
// Writes the feeds the installed Electron copies read (latest-mac.yml, latest-linux.yml) from the packages of one
// Tauri build, so the release marked Latest moves those copies to Tauri (plan D-69, «Ленты обновлений»).
//
//   electron-feeds.mjs --version 0.10.0 --out-dir <dir> [--date 2026-12-01T00:00:00.000Z] \
//     mac=podlite-0.10.0-universal-mac.zip linux=podlite_0.10.0_amd64.AppImage
//
// Two checks, each printing what is wrong and ending with 1 when anything is:
//   electron-feeds.mjs legacy --dir <dir>     latest.yml and the installer it names in <dir> are the 0.9.0 release's
//   electron-feeds.mjs check --version 0.10.0 --dir <dir> --assets <file>
//                                             the feeds of a release read back: <file> lists the names of its files, one
//                                             a line; <dir> holds the feeds and the files they name, downloaded from it
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { legacyProblems, makeFeeds, releaseProblems } from './electron-feeds-lib.mjs'

function check(argv) {
  const [command, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith('--')) throw new Error(`not an option: ${rest[i]}`)
    opts[rest[i].slice(2)] = rest[i + 1]
  }
  const need = command === 'check' ? ['version', 'dir', 'assets'] : ['dir']
  for (const n of need) if (!opts[n]) throw new Error(`--${n} is needed`)
  const read = name => (existsSync(join(opts.dir, name)) ? readFileSync(join(opts.dir, name)) : null)
  const problems =
    command === 'check'
      ? releaseProblems({
          version: opts.version,
          assets: readFileSync(opts.assets, 'utf8').split('\n').filter(Boolean),
          read,
        })
      : legacyProblems(read)
  for (const p of problems) console.error(`electron-feeds ${command}: ${p}`)
  if (problems.length) process.exit(1)
  console.log(`electron-feeds ${command}: fit`)
}

function main(argv) {
  if (argv[0] === 'check' || argv[0] === 'legacy') return check(argv)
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
