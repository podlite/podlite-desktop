// The feeds of the installed Electron copies: the form electron-builder writes, and only the package each copy takes.
import { createHash } from 'node:crypto'
// @ts-ignore the release scripts are plain modules
import { feedText, makeFeeds } from '../../scripts/release/electron-feeds-lib.mjs'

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
    for (const old of ['0.9.0', '0.9.1', '0.0.1']) {
      const packages = [['mac', `/d/podlite-${old}-universal-mac.zip`]]
      expect(() => makeFeeds({ ...base, version: old, packageVersion: old, packages })).toThrow(
        'not newer than every Electron copy',
      )
    }
    expect(() => makeFeeds({ ...base, date: "2026-12-01'\nx: y", packages: zip })).toThrow('not an ISO time in UTC')
    expect(() => makeFeeds({ ...base, date: '2026-12-01', packages: zip })).toThrow('not an ISO time in UTC')
    expect(() => makeFeeds({ ...base, packages: [] })).toThrow('no package given')
    expect(() => makeFeeds({ ...base, packages: [...zip, ...zip] })).toThrow('given twice')
  })
})
