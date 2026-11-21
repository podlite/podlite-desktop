#!/usr/bin/env node
// The configuration a build of the Tauri app really gets, and a check of it (plan D-85). The CLI merges
// tauri.conf.json, then tauri.<os>.conf.json, then each --config in the order given, as JSON Merge Patch (objects
// merge, arrays and values replace, null removes); its own output of the result does not exist (CLI 2.12.6), so the
// merge is repeated here and the parts the updater and the identity depend on are checked:
//
//   effective-config.mjs <dev|stable|store> <os: macos|windows|linux> [--config file]... [--binary file]
//
// --binary: the built program carries the same feeds and key (the configuration is compiled into it), or none of them
// for a store or dev build.
//
// stable: the release identity, updater artifacts on, the release public key (by its key id), the stable feed and no
// other, no insecure transport.
// store and dev: no updater at all. Prints the merged parts; exit 1 with the reasons when a check fails.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPublicKey } from './minisign.mjs'
import { binaryProblems, merged, problems } from './effective-config-lib.mjs'

function main(argv) {
  const [kind, os, ...rest] = argv
  if (!['dev', 'stable', 'store'].includes(kind) || !['macos', 'windows', 'linux'].includes(os)) {
    console.error('usage: effective-config.mjs <dev|stable|store> <macos|windows|linux> [--config file]...')
    process.exit(2)
  }
  const configs = []
  let binary = null
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--config') configs.push(resolve(rest[++i]))
    else if (rest[i] === '--binary') binary = rest[++i]
    else throw new Error(`unknown argument ${rest[i]}`)
  }
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src-tauri')
  const config = merged(dir, os, configs)
  const shown = {
    identifier: config.identifier,
    version: config.version,
    createUpdaterArtifacts: config.bundle?.createUpdaterArtifacts ?? false,
    updater: config.plugins?.updater
      ? { endpoints: config.plugins.updater.endpoints, key: readPublicKey(config.plugins.updater.pubkey).id }
      : null,
  }
  console.log(JSON.stringify(shown, null, 2))
  const found = problems(kind, config)
  if (binary) found.push(...binaryProblems(kind, config, readFileSync(binary)))
  for (const p of found) console.error(`effective config (${kind}): ${p}`)
  process.exit(found.length ? 1 : 0)
}

// always run: this file is only the command line (the library is effective-config-lib.mjs)
try {
  main(process.argv.slice(2))
} catch (e) {
  console.error(`effective config: ${e.message}`)
  process.exit(1)
}
