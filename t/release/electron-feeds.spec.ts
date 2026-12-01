// The feeds of the installed Electron copies: the form electron-builder writes, and only the package each copy takes.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  feedText,
  LEGACY_WINDOWS,
  makeFeeds,
  parseFeed,
  releaseProblems,
  // @ts-ignore the release scripts are plain modules
} from '../../scripts/release/electron-feeds-lib.mjs'

const bytes = Buffer.from('a package')
const read = () => bytes
const DATE = '2026-12-01T10:00:00.000Z'
const base = { version: '0.10.0', packageVersion: '0.10.0', date: DATE, read }

describe('electron feeds', () => {
  it('writes the keys electron-updater reads, in the form of the 0.9.0 release', () => {
    const sum = createHash('sha512').update(bytes).digest('base64')
    expect(feedText({ version: '0.10.0', name: 'podlite-0.10.0-universal-mac.zip', bytes, date: DATE })).toBe(
      [
        'version: 0.10.0',
        'files:',
        '  - url: podlite-0.10.0-universal-mac.zip',
        `    sha512: ${sum}`,
        `    size: ${bytes.length}`,
        'path: podlite-0.10.0-universal-mac.zip',
        `sha512: ${sum}`,
        `releaseDate: '${DATE}'`,
        '',
      ].join('\n'),
    )
  })

  it('names the universal zip for macOS and the AppImage for Linux', () => {
    const feeds = makeFeeds({
      ...base,
      packages: [
        ['mac', '/d/podlite-0.10.0-universal-mac.zip'],
        ['linux', '/d/podlite_0.10.0_amd64.AppImage'],
      ],
    })
    expect(Object.keys(feeds).sort()).toEqual(['latest-linux.yml', 'latest-mac.yml'])
    expect(feeds['latest-mac.yml']).toContain('path: podlite-0.10.0-universal-mac.zip\n')
    expect(feeds['latest-linux.yml']).toContain('path: podlite_0.10.0_amd64.AppImage\n')
  })

  it('refuses a package an installed copy would not take as this version', () => {
    const one = (path: string, platform = 'mac') => () => makeFeeds({ ...base, packages: [[platform, path]] })
    expect(one('/d/podlite-0.10.1-universal-mac.zip')).toThrow('is not the mac package of 0.10.0')
    expect(one('/d/podlite-0.10.0-universal.dmg')).toThrow('is not the mac package')
    expect(one('/d/podlite_0.10.0_universal.app.tar.gz')).toThrow('is not the mac package')
    expect(one('/d/podlite_0.10.0_aarch64.AppImage', 'linux')).toThrow('is not the linux package')
    expect(one('/d/podlite_0.10.0_x64-setup.exe', 'windows')).toThrow('unknown platform windows')
  })

  it('refuses a version other than package.json, not x.y.z or not newer than 0.9.x, a date of another form, and an empty list', () => {
    const zip = [['mac', '/d/podlite-0.10.0-universal-mac.zip']]
    expect(() => makeFeeds({ ...base, packageVersion: '0.10.1', packages: zip })).toThrow("not package.json's")
    expect(() => makeFeeds({ ...base, version: '0.10.0-rc.1', packageVersion: '0.10.0-rc.1', packages: zip })).toThrow(
      'is not x.y.z',
    )
    const huge = '0.10.9007199254740992'
    const big = [['mac', `/d/podlite-${huge}-universal-mac.zip`]]
    expect(() => makeFeeds({ ...base, version: huge, packageVersion: huge, packages: big })).toThrow(
      'has a part too large',
    )
    const lead = [['mac', '/d/podlite-00.10.0-universal-mac.zip']]
    expect(() => makeFeeds({ ...base, version: '00.10.0', packageVersion: '00.10.0', packages: lead })).toThrow(
      'is not x.y.z',
    )
    for (const old of ['0.9.0', '0.9.1', '0.0.1']) {
      const packages = [['mac', `/d/podlite-${old}-universal-mac.zip`]]
      expect(() => makeFeeds({ ...base, version: old, packageVersion: old, packages })).toThrow(
        'not newer than every Electron copy',
      )
    }
    expect(() => makeFeeds({ ...base, date: "2026-12-01'\nx: y", packages: zip })).toThrow('not an ISO time in UTC')
    expect(() => makeFeeds({ ...base, date: '2026-12-01', packages: zip })).toThrow('not an ISO time in UTC')
    // the form of a time but no such moment (Luna, round 1 of the code)
    for (const date of ['2026-99-99T99:99:99Z', '2026-02-30T10:00:00.000Z', '2026-12-01T24:00:00Z'])
      expect(() => makeFeeds({ ...base, date, packages: zip })).toThrow('not an ISO time in UTC')
    expect(() => makeFeeds({ ...base, packages: [] })).toThrow('no package given')
    expect(() => makeFeeds({ ...base, packages: [...zip, ...zip] })).toThrow('given twice')
  })
})

// a release as the finalize job reads it back: the names of its files and their bytes
describe('the Electron feeds read back from a release', () => {
  const zip = Buffer.from('the universal zip')
  const appImage = Buffer.from('the AppImage')
  const exe = Buffer.from('the 0.9.0 installer')
  const windowsFeed = Buffer.from(
    "version: 0.9.0\nfiles:\n  - url: Podlite-Setup-0.9.0.exe\n    sha512: x\npath: Podlite-Setup-0.9.0.exe\nsha512: x\nreleaseDate: '2026-08-16T08:59:47.289Z'\n",
  )
  const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  const legacy = {
    feed: { name: 'latest.yml', size: windowsFeed.length, sha256: digest(windowsFeed) },
    files: [{ name: 'Podlite-Setup-0.9.0.exe', size: exe.length, sha256: digest(exe) }],
  }
  const ZIP = 'podlite-0.10.0-universal-mac.zip'
  const IMG = 'podlite_0.10.0_amd64.AppImage'
  function release(change: (files: Map<string, Buffer>) => void = () => {}) {
    const files = new Map<string, Buffer>([
      [ZIP, zip],
      [IMG, appImage],
      ['latest-mac.yml', Buffer.from(feedText({ version: '0.10.0', name: ZIP, bytes: zip, date: DATE }))],
      ['latest-linux.yml', Buffer.from(feedText({ version: '0.10.0', name: IMG, bytes: appImage, date: DATE }))],
      ['latest.yml', windowsFeed],
      ['Podlite-Setup-0.9.0.exe', exe],
      ['stable-latest.json', Buffer.from('{}')],
    ])
    change(files)
    return releaseProblems({
      version: '0.10.0',
      assets: [...files.keys()],
      read: (name: string) => files.get(name) ?? null,
      legacy,
    })
  }
  const text = (files: Map<string, Buffer>, name: string) => files.get(name)!.toString('utf8')
  const edit = (name: string, from: string | RegExp, to: string) => (files: Map<string, Buffer>) => {
    const before = text(files, name)
    const after = before.replace(from, to)
    expect(after).not.toBe(before)
    files.set(name, Buffer.from(after))
  }

  it('a release whose feeds name the served files is fit', () => {
    expect(release()).toEqual([])
  })

  it('refuses each way a feed can point an installed copy at something else', () => {
    const cases: [(f: Map<string, Buffer>) => void, string][] = [
      [f => f.delete('latest-linux.yml'), 'latest-linux.yml: not in the release'],
      [edit('latest-mac.yml', 'version: 0.10.0', 'version: 0.10.1'), 'latest-mac.yml: version 0.10.1, not 0.10.0'],
      [edit('latest-mac.yml', 'version: 0.10.0', 'version: 00.10.0'), 'latest-mac.yml: version 00.10.0 is not x.y.z'],
      [
        edit('latest-mac.yml', new RegExp(ZIP, 'g'), 'podlite-0.10.0-arm64-mac.zip'),
        'is not the mac package of 0.10.0',
      ],
      [
        edit('latest-mac.yml', new RegExp(ZIP, 'g'), 'podlite-0.10.0-universal.dmg'),
        'is not the mac package of 0.10.0',
      ],
      [f => f.delete(ZIP), `latest-mac.yml: ${ZIP} is not served by the release`],
      [f => f.set(IMG, appImage.subarray(1)), 'latest-linux.yml: size 12, the file has 11 bytes'],
      [f => f.set(IMG, Buffer.from('the AppImagE')), "latest-linux.yml: the sha512 is not the file's"],
      [edit('latest-mac.yml', `path: ${ZIP}`, 'path: other.zip'), 'latest-mac.yml: path other.zip is not'],
      [edit('latest-mac.yml', /^sha512: .*$/m, 'sha512: x'), "latest-mac.yml: the sha512 of path is not the file's"],
      [
        edit('latest-mac.yml', 'path:', '  - url: second.zip\n    sha512: y\npath:'),
        'latest-mac.yml: 2 files, not one',
      ],
      [edit('latest.yml', 'version: 0.9.0', 'version: 0.10.0'), 'latest.yml: not the file of the 0.9.0 release'],
      [
        f => f.set('Podlite-Setup-0.9.0.exe', Buffer.from('the 0.9.0 installeR')),
        'Podlite-Setup-0.9.0.exe: not the file of the 0.9.0 release',
      ],
      [f => f.delete('Podlite-Setup-0.9.0.exe'), 'Podlite-Setup-0.9.0.exe: not in the release'],
      [
        edit('latest-linux.yml', 'releaseDate', 'stagingPercentage: 10\nreleaseDate'),
        'latest-linux.yml: line 8: not a line of a feed',
      ],
      // read as YAML these are other values, or none (Sol, round 1 of the plan): the text must be the writer's own
      [edit('latest-linux.yml', /^releaseDate: .*$/m, 'releaseDate: ['), 'releaseDate [ is not an ISO time in UTC'],
      [
        edit('latest-linux.yml', /^releaseDate: .*$/m, "releaseDate: '2026-99-99T99:99:99Z'"),
        'releaseDate 2026-99-99T99:99:99Z is not an ISO time in UTC',
      ],
      [
        edit('latest-linux.yml', /^ {4}size: .*$/m, '    size: 12\n    blockMapSize: 99999'),
        'not the text this release writes',
      ],
      [edit('latest-linux.yml', /^ {4}size: .*\n/m, ''), 'size undefined, the file has 12 bytes'],
      [edit('latest-linux.yml', /'(.*)'$/m, '$1'), 'is not one plain word'],
      [f => f.set('latest-linux.yml', Buffer.from('')), 'latest-linux.yml: no version'],
    ]
    for (const [change, problem] of cases) {
      const problems = release(change)
      expect(problems.join('\n')).toContain(problem)
    }
  })

  it('a file downloaded but not among the release files is not served', () => {
    const files = new Map([[ZIP, zip]])
    const problems = releaseProblems({
      version: '0.10.0',
      assets: ['latest-mac.yml'],
      read: (name: string) =>
        name === 'latest-mac.yml'
          ? Buffer.from(feedText({ version: '0.10.0', name: ZIP, bytes: zip, date: DATE }))
          : files.get(name) ?? null,
      legacy,
    })
    expect(problems).toContain(`latest-mac.yml: ${ZIP} is not served by the release`)
  })

  it('reads the feeds electron-builder wrote for 0.9.0, and the Windows one is the file LEGACY_WINDOWS names', () => {
    const bytes = readFileSync(join(__dirname, 'fixtures', 'v0.9.0-latest.yml'))
    expect(bytes.length).toBe(LEGACY_WINDOWS.feed.size)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(LEGACY_WINDOWS.feed.sha256)
    const feed = parseFeed(bytes.toString('utf8'))
    expect(feed.version).toBe('0.9.0')
    expect(feed.files.map((f: { url: string }) => f.url)).toEqual(
      LEGACY_WINDOWS.files.map((f: { name: string }) => f.name),
    )
  })

  it('refuses a feed with a key twice or out of order, a file without its sha512, or a value that is not one word', () => {
    const good = feedText({ version: '0.10.0', name: ZIP, bytes: zip, date: DATE })
    expect(() => parseFeed(good.replace('path:', 'version: 0.10.0\npath:'))).toThrow('version given twice')
    const lines = good.split('\n')
    const reordered = [lines[5], ...lines.slice(0, 5), ...lines.slice(6)].join('\n')
    expect(reordered.startsWith('path: ')).toBe(true)
    expect(() => parseFeed(reordered)).toThrow('path before version')
    const sizeFirst = [...lines.slice(0, 3), lines[4], lines[3], ...lines.slice(5)].join('\n')
    expect(sizeFirst).toContain('    size: 17\n    sha512:')
    expect(() => parseFeed(sizeFirst)).toThrow('size out of order')
    // without its sha512 a file is refused where its size comes, and with no other key at the end
    expect(() => parseFeed(good.replace(/^ {4}sha512: .*\n/m, ''))).toThrow('size out of order')
    expect(() => parseFeed(good.replace(/^ {4}sha512: .*\n {4}size: .*\n/m, ''))).toThrow('has no sha512')
    expect(() => parseFeed(good.replace('version: 0.10.0', 'version: 0.10.0 # x'))).toThrow('is not one plain word')
    expect(() => parseFeed('')).toThrow('no version')
  })
})
