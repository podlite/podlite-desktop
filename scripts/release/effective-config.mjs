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
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { readPublicKey } from './minisign.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const RELEASE_KEY_ID = '0025CD8E21D33358'
const RELEASES = 'https://github.com/podlite/podlite-desktop/releases'
export const STABLE_FEED = `${RELEASES}/latest/download/stable-latest.json`

// RFC 7396
export function mergePatch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key]
    else out[key] = mergePatch(out[key], value)
  }
  return out
}

// what a built program shows of the updater configuration: the reasons it is not the merged one
export function binaryProblems(kind, config, bytes) {
  const updater = config.plugins?.updater
  const wanted = updater ? [...updater.endpoints, updater.pubkey] : []
  const out = wanted.filter(s => !bytes.includes(Buffer.from(s))).map(s => `the program lacks ${s.slice(0, 60)}`)
  if (!updater && bytes.includes(Buffer.from('releases/latest/download/stable-latest.json'))) {
    out.push(`a ${kind} program carries a feed address`)
  }
  return out
}

export function merged(dir, os, configs) {
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  let config = read(join(dir, 'tauri.conf.json'))
  const platform = join(dir, `tauri.${os}.conf.json`)
  if (existsSync(platform)) config = mergePatch(config, read(platform))
  for (const file of configs) config = mergePatch(config, read(file))
  return config
}

// the reasons the merged configuration is not what this kind of build must be
export function problems(kind, config) {
  const out = []
  const updater = config.plugins?.updater
  const say = (ok, why) => ok || out.push(why)
  if (kind === 'stable') {
    say(config.identifier === 'org.podlite.podlite', `identifier is ${config.identifier}`)
    say(
      config.productName === 'podlite' && config.mainBinaryName === 'podlite',
      'product or binary name is not podlite',
    )
    say(config.version === '../package.json', `version is ${config.version}, not the one of package.json`)
    say(config.bundle?.createUpdaterArtifacts === true, 'updater artifacts are off')
    say(!!updater, 'no updater configuration')
    if (updater) {
      let id = null
      try {
        id = readPublicKey(updater.pubkey ?? '').id
      } catch (e) {
        out.push(`updater key: ${e.message}`)
      }
      if (id) say(id === RELEASE_KEY_ID, `updater key is ${id}, not the release key ${RELEASE_KEY_ID}`)
      const want = [STABLE_FEED]
      say(JSON.stringify(updater.endpoints) === JSON.stringify(want), `feeds are ${JSON.stringify(updater.endpoints)}`)
      say(!updater.dangerousInsecureTransportProtocol, 'insecure transport allowed')
    }
  } else {
    say(!updater, `a ${kind} build carries an updater configuration`)
    say(!config.bundle?.createUpdaterArtifacts, `a ${kind} build makes updater artifacts`)
  }
  return out
}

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

// run as a program (on Windows the path is C:\..., so the URL is compared, not a glued string)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`effective config: ${e.message}`)
    process.exit(1)
  }
}
