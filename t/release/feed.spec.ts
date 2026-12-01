// The release feed: a package goes into stable-latest.json only when an installed app would take it.
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-ignore the release scripts are plain modules
import { elfArch, machoArchs, makeFeed, peArch } from '../../scripts/release/feed-lib.mjs'
// @ts-ignore
import { checkSignature, readPublicKey } from '../../scripts/release/minisign.mjs'

// a minisign key pair as Tauri writes the public half, and signatures as its bundler writes them
function keyPair(idHex: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12)
  const id = Buffer.from(idHex, 'hex').reverse()
  const text = `untrusted comment: minisign public key: ${idHex}\n${Buffer.concat([
    Buffer.from('Ed'),
    id,
    raw,
  ]).toString('base64')}\n`
  const pub = Buffer.from(text).toString('base64')
  const signFile = (bytes: Buffer, version?: string) => {
    const signature = sign(null, createHash('blake2b512').update(bytes).digest(), privateKey)
    const comment = `timestamp:0\tfile:package${version ? `\tversion:${version}` : ''}`
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey)
    const sig = `untrusted comment: signature from tauri secret key\n${Buffer.concat([
      Buffer.from('ED'),
      id,
      signature,
    ]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`
    return Buffer.from(sig).toString('base64')
  }
  return { pub, signFile }
}

const release = keyPair('0123456789ABCDEF')
const other = keyPair('FEDCBA9876543210')
const BASE = 'https://github.com/podlite/podlite-desktop/releases/download/v0.10.0'
const ALL = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64']

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'feed-spec-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// a package file with its signature next to it; its architectures are given, not read from the bytes
const archsOf = new Map<string, string[]>()
const archs = (_kind: string, file: string) => archsOf.get(file) ?? []
function pkg(name: string, arch: string[], { key = release, signedFor = '0.10.0', bytes = name } = {}) {
  const file = join(dir, name)
  writeFileSync(file, bytes)
  writeFileSync(`${file}.sig`, key.signFile(Buffer.from(bytes), signedFor))
  archsOf.set(file, arch)
  return file
}

function feed(packages: [string, string][], over: Record<string, unknown> = {}) {
  return makeFeed({
    version: '0.10.0',
    packageVersion: '0.10.0',
    pubkey: release.pub,
    baseUrl: BASE,
    require: ALL,
    packages,
    notes: 'notes',
    date: '2026-01-01T00:00:00Z',
    archs,
    ...over,
  })
}

function goodPackages(): [string, string][] {
  const mac = pkg('podlite_0.10.0_universal.app.tar.gz', ['x86_64', 'arm64'])
  return [
    ['darwin-aarch64', mac],
    ['darwin-x86_64', mac],
    ['windows-x86_64', pkg('podlite_0.10.0_x64-setup.exe', ['x86_64'])],
    ['linux-x86_64', pkg('podlite_0.10.0_amd64.AppImage', ['x86_64'])],
  ]
}

describe('the feed', () => {
  test('names each package by its release address with its own signature', () => {
    const f = feed(goodPackages())
    expect(Object.keys(f.platforms).sort()).toEqual([...ALL].sort())
    expect(f.platforms['darwin-x86_64'].url).toBe(`${BASE}/podlite_0.10.0_universal.app.tar.gz`)
    expect(f.platforms['darwin-x86_64']).toEqual(f.platforms['darwin-aarch64'])
    expect(f.version).toBe('0.10.0')
    expect(f.pub_date).toBe('2026-01-01T00:00:00Z')
  })

  test('refuses a version other than package.json', () => {
    expect(() => feed(goodPackages(), { packageVersion: '0.9.0' })).toThrow(/package\.json/)
  })

  test('refuses a missing platform and one not asked for', () => {
    const p = goodPackages()
    expect(() => feed(p.slice(0, 3))).toThrow(/missing platforms: linux-x86_64/)
    expect(() => feed(p, { require: ALL.slice(0, 3) })).toThrow(/not asked for: linux-x86_64/)
  })

  test('refuses a file the updater does not install on that platform', () => {
    const p = goodPackages()
    p[2] = ['windows-x86_64', pkg('podlite_0.10.0_x64-setup.exe.zip', ['x86_64'])]
    expect(() => feed(p)).toThrow(/not what the updater installs/)
  })

  test('refuses Windows installers of two architectures given the other way round, each with its real signature', () => {
    const p = goodPackages()
    const arm = pkg('podlite_0.10.0_arm64-setup.exe', ['arm64'])
    const x64 = p[2][1]
    expect(() => feed([...p.slice(0, 2), ['windows-x86_64', arm], p[3]])).toThrow(/not what the updater installs/)
    // renamed to the other's name, the bytes still tell: the program inside is arm64
    const renamed = pkg('podlite_0.10.0_x64-setup.exe', ['arm64'], { bytes: 'arm bytes' })
    expect(() => feed([...p.slice(0, 2), ['windows-x86_64', renamed], p[3]])).toThrow(/built for arm64/)
    expect(x64).toBeTruthy()
  })

  test('refuses a universal archive that lacks one architecture', () => {
    const p = goodPackages()
    const armOnly = pkg('podlite_0.10.0_universal.app.tar.gz', ['arm64'], { bytes: 'arm only' })
    expect(() => feed([['darwin-aarch64', armOnly], ['darwin-x86_64', armOnly], p[2], p[3]])).toThrow(
      /darwin-x86_64: .* built for arm64/,
    )
  })

  test('refuses a signature by another key, a missing one and one of other bytes', () => {
    const p = goodPackages()
    const foreign = pkg('podlite_0.10.0_amd64.AppImage', ['x86_64'], { key: other })
    expect(() => feed([...p.slice(0, 3), ['linux-x86_64', foreign]])).toThrow(/signed by another key/)
    // the same name signed again by the right key, then changed
    const file = pkg('podlite_0.10.0_amd64.AppImage', ['x86_64'])
    expect(() => feed(p)).not.toThrow()
    writeFileSync(file, 'changed after signing')
    expect(() => feed(p)).toThrow(/does not match the file/)
    rmSync(`${file}.sig`)
    expect(() => feed(p)).toThrow(/no signature/)
  })

  test('refuses the package of an earlier version renamed to this one, with its real signature by the right key', () => {
    const p = goodPackages()
    const old = pkg('podlite_0.10.0_amd64.AppImage', ['x86_64'], { signedFor: '0.9.1', bytes: 'older build' })
    expect(() => feed([...p.slice(0, 3), ['linux-x86_64', old]])).toThrow(/signed for version 0\.9\.1/)
    const unversioned = pkg('podlite_0.10.0_amd64.AppImage', ['x86_64'], { signedFor: '', bytes: 'no version' })
    expect(() => feed([...p.slice(0, 3), ['linux-x86_64', unversioned]])).toThrow(/signed for version \(none\)/)
  })
})

describe('the signature check', () => {
  test('reads the key id the way minisign prints it', () => {
    expect(readPublicKey(release.pub).id).toBe('0123456789ABCDEF')
  })

  test('a changed trusted comment is refused', () => {
    const bytes = Buffer.from('package')
    const text = Buffer.from(release.signFile(bytes, '0.10.0'), 'base64')
      .toString()
      .replace('version:0.10.0', 'version:0.10.1')
    expect(() => checkSignature(bytes, Buffer.from(text).toString('base64'), release.pub)).toThrow(/trusted comment/)
  })
})

describe('the architecture of the bytes', () => {
  test('Mach-O, thin and universal', () => {
    const fat = Buffer.alloc(48)
    fat.writeUInt32BE(0xcafebabe, 0)
    fat.writeUInt32BE(2, 4)
    fat.writeUInt32BE(0x01000007, 8)
    fat.writeUInt32BE(0x0100000c, 28)
    expect(machoArchs(fat)).toEqual(['x86_64', 'arm64'])
    const thin = Buffer.alloc(32)
    thin.writeUInt32LE(0xfeedfacf, 0)
    thin.writeUInt32LE(0x0100000c, 4)
    expect(machoArchs(thin)).toEqual(['arm64'])
    expect(() => machoArchs(Buffer.alloc(32))).toThrow(/not a Mach-O/)
  })

  test('PE and ELF', () => {
    const pe = Buffer.alloc(0x100)
    pe.write('MZ', 0, 'latin1')
    pe.writeUInt32LE(0x80, 0x3c)
    pe.write('PE\0\0', 0x80, 'latin1')
    pe.writeUInt16LE(0xaa64, 0x84)
    expect(peArch(pe)).toBe('arm64')
    pe.writeUInt16LE(0x8664, 0x84)
    expect(peArch(pe)).toBe('x86_64')
    expect(() => peArch(Buffer.alloc(0x100))).toThrow(/no MZ/)
    const elf = Buffer.alloc(64)
    elf.write('\x7fELF', 0, 'latin1')
    elf.writeUInt16LE(0x3e, 18)
    expect(elfArch(elf)).toBe('x86_64')
    elf.writeUInt16LE(0xb7, 18)
    expect(elfArch(elf)).toBe('arm64')
  })
})
