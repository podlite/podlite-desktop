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
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { checkSignature } from './minisign.mjs'
import { pathToFileURL } from 'node:url'

// what the plugin takes on each platform (createUpdaterArtifacts, not the v1 compatible archives) and its architecture
export const PLATFORMS = {
  'darwin-aarch64': { kind: 'mac', name: /\.app\.tar\.gz$/, arch: 'arm64' },
  'darwin-x86_64': { kind: 'mac', name: /\.app\.tar\.gz$/, arch: 'x86_64' },
  'windows-x86_64': { kind: 'windows', name: /_x64-setup\.exe$/, arch: 'x86_64' },
  'windows-aarch64': { kind: 'windows', name: /_arm64-setup\.exe$/, arch: 'arm64' },
  'linux-x86_64': { kind: 'linux', name: /_amd64\.AppImage$/, arch: 'x86_64' },
  'linux-aarch64': { kind: 'linux', name: /_aarch64\.AppImage$/, arch: 'arm64' },
}

// the architectures of a Mach-O file, thin or universal
export function machoArchs(bytes) {
  const cpu = n => ({ 0x01000007: 'x86_64', 0x0100000c: 'arm64' }[n] ?? `cpu ${n.toString(16)}`)
  const magicBE = bytes.readUInt32BE(0)
  if (magicBE === 0xcafebabe) {
    const count = bytes.readUInt32BE(4)
    return Array.from({ length: count }, (_, i) => cpu(bytes.readUInt32BE(8 + i * 20)))
  }
  const magicLE = bytes.readUInt32LE(0)
  if (magicLE === 0xfeedfacf || magicLE === 0xfeedface) return [cpu(bytes.readUInt32LE(4))]
  throw new Error('not a Mach-O file')
}

export function peArch(bytes) {
  if (bytes.length < 64 || bytes.toString('latin1', 0, 2) !== 'MZ') throw new Error('not a PE file (no MZ)')
  const at = bytes.readUInt32LE(0x3c)
  if (bytes.toString('latin1', at, at + 4) !== 'PE\0\0') throw new Error('not a PE file (no PE header)')
  const machine = bytes.readUInt16LE(at + 4)
  return { 0x8664: 'x86_64', 0xaa64: 'arm64', 0x14c: 'x86' }[machine] ?? `machine ${machine.toString(16)}`
}

export function elfArch(bytes) {
  if (bytes.toString('latin1', 0, 4) !== '\x7fELF') throw new Error('not an ELF file')
  const machine = bytes.readUInt16LE(18)
  return { 0x3e: 'x86_64', 0xb7: 'arm64' }[machine] ?? `machine ${machine.toString(16)}`
}

// the main executable of a .app.tar.gz: the one file in <name>.app/Contents/MacOS/
function macExecutable(file) {
  const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n')
  const exes = names.filter(n => /^[^/]+\.app\/Contents\/MacOS\/[^/]+$/.test(n))
  if (exes.length !== 1)
    throw new Error(`${basename(file)}: expected one executable in Contents/MacOS, found ${exes.length}`)
  return execFileSync('tar', ['-xzOf', file, exes[0]], { maxBuffer: 1 << 30 })
}

function sevenZip() {
  if (process.env.SEVENZIP) return process.env.SEVENZIP
  for (const name of ['7zz', '7z']) {
    try {
      execFileSync(name, ['i'], { stdio: 'ignore' })
      return name
    } catch {}
  }
  throw new Error('7-Zip (7zz or 7z) is needed to look inside a Windows installer')
}

function windowsExecutable(file) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-nsis-'))
  try {
    execFileSync(sevenZip(), ['e', '-y', `-o${dir}`, file, 'podlite.exe'], { stdio: 'ignore' })
    const exe = join(dir, 'podlite.exe')
    if (!existsSync(exe)) throw new Error(`${basename(file)}: no podlite.exe inside`)
    return readFileSync(exe)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// the architectures of a package's own program
export function packageArchs(kind, file) {
  if (kind === 'mac') return machoArchs(macExecutable(file))
  if (kind === 'windows') return [peArch(windowsExecutable(file))]
  return [elfArch(readFileSync(file))]
}

// Checks one package for one platform; returns its feed entry. `archs` is how the architectures are read (tests pass
// their own; the default opens the package).
export function entry({ platform, file, version, pubkey, baseUrl, archs = packageArchs }) {
  const spec = PLATFORMS[platform]
  if (!spec) throw new Error(`unknown platform ${platform}`)
  const name = basename(file)
  if (!spec.name.test(name)) throw new Error(`${platform}: ${name} is not what the updater installs there`)
  if (!name.includes(version)) throw new Error(`${platform}: ${name} does not carry the version ${version}`)
  const found = archs(spec.kind, file)
  if (!found.includes(spec.arch)) throw new Error(`${platform}: ${name} is built for ${found.join(', ')}`)
  const sigFile = `${file}.sig`
  if (!existsSync(sigFile)) throw new Error(`${platform}: no signature ${basename(sigFile)}`)
  const signature = readFileSync(sigFile, 'utf8').trim()
  if (!signature) throw new Error(`${platform}: the signature is empty`)
  const fields = checkSignature(readFileSync(file), signature, pubkey)
  if (fields.version !== version) {
    throw new Error(`${platform}: ${name} is signed for version ${fields.version ?? '(none)'}, the feed is ${version}`)
  }
  return { signature, url: `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(name)}` }
}

export function makeFeed({ version, packageVersion, pubkey, baseUrl, require, packages, notes = '', date, archs }) {
  if (version !== packageVersion) throw new Error(`version ${version} is not package.json's ${packageVersion}`)
  const platforms = {}
  for (const [platform, file] of packages) {
    if (platforms[platform]) throw new Error(`${platform} given twice`)
    platforms[platform] = entry({ platform, file, version, pubkey, baseUrl, archs })
  }
  const missing = require.filter(p => !platforms[p])
  if (missing.length) throw new Error(`missing platforms: ${missing.join(', ')}`)
  const extra = Object.keys(platforms).filter(p => !require.includes(p))
  if (extra.length) throw new Error(`platforms not asked for: ${extra.join(', ')}`)
  return { version, notes, pub_date: date, platforms }
}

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

// run as a program (on Windows the path is C:\..., so the URL is compared, not a glued string)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`feed: ${e.message}`)
    process.exit(1)
  }
}
