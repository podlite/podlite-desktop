// What effective-config.mjs does, apart from its command line, so the tests import it without running anything.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPublicKey } from './minisign.mjs'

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
