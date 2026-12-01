// The configuration each kind of build gets, and the order of the release workflow's jobs.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-ignore the release scripts are plain modules
import {
  binaryProblems,
  merged,
  mergePatch,
  problems,
  STABLE_FEED,
} from '../../scripts/release/effective-config-lib.mjs'

const SRC = join(__dirname, '..', '..', 'src-tauri')
const RELEASE = join(SRC, 'tauri.release.conf.json')
const STORE = join(SRC, 'tauri.store.conf.json')

describe('the merged configuration', () => {
  test('merge patch: objects merge, arrays and values replace, null removes', () => {
    expect(mergePatch({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, d: null })).toEqual({ a: { b: 1, c: [3] } })
  })

  test('each kind of build gets what it must', () => {
    for (const os of ['macos', 'windows', 'linux']) {
      expect(problems('dev', merged(SRC, os, []))).toEqual([])
      expect(problems('stable', merged(SRC, os, [RELEASE]))).toEqual([])
      expect(problems('store', merged(SRC, os, [RELEASE, STORE]))).toEqual([])
    }
  })

  test('the release keeps the Tahoe icon of the macOS file and the file associations, with its own document type', () => {
    const config = merged(SRC, 'macos', [RELEASE])
    expect(config.build.beforeBundleCommand).toMatch(/make-tahoe-icon/)
    expect(config.bundle.fileAssociations.map((a: { ext: string[] }) => a.ext).flat()).toEqual(
      merged(SRC, 'macos', [])
        .bundle.fileAssociations.map((a: { ext: string[] }) => a.ext)
        .flat(),
    )
    expect(config.bundle.fileAssociations[0].exportedType.identifier).toBe('org.podlite.podlite.document')
  })

  test('a store build without its own file still has the updater: refused', () => {
    expect(problems('store', merged(SRC, 'windows', [RELEASE]))).toEqual([
      'a store build carries an updater configuration',
      'a store build makes updater artifacts',
    ])
  })

  test('another feed, another key or insecure transport in the release: refused', () => {
    const base = merged(SRC, 'linux', [RELEASE])
    const feeds = mergePatch(base, {
      plugins: { updater: { endpoints: ['https://example.org/feed.json', STABLE_FEED] } },
    })
    expect(problems('stable', feeds)[0]).toMatch(/^feeds are/)
    const otherKey = Buffer.from(
      'untrusted comment: minisign public key: 8551851605E68541\nRWRBheYFFoVRhciqNDuJ+ikOFOfwRxrW0CsZuCQsMGkgXDOP/HuGufsV\n',
    ).toString('base64')
    expect(problems('stable', mergePatch(base, { plugins: { updater: { pubkey: otherKey } } }))).toEqual([
      'updater key is 8551851605E68541, not the release key 0025CD8E21D33358',
    ])
    expect(
      problems('stable', mergePatch(base, { plugins: { updater: { dangerousInsecureTransportProtocol: true } } })),
    ).toEqual(['insecure transport allowed'])
    expect(problems('stable', merged(SRC, 'linux', []))).toContain('no updater configuration')
  })

  test('the built program carries the feed and the key of its configuration, a store one no feed', () => {
    const config = merged(SRC, 'macos', [RELEASE])
    const { endpoints, pubkey } = config.plugins.updater
    const program = Buffer.from(`code ${endpoints[0]} more ${pubkey} end`)
    expect(binaryProblems('stable', config, program)).toEqual([])
    expect(binaryProblems('stable', config, Buffer.from(`code ${endpoints[0]} end`))).toHaveLength(1)
    expect(binaryProblems('store', merged(SRC, 'windows', [RELEASE, STORE]), program)).toEqual([
      'a store program carries a feed address',
    ])
  })
})

// the needs of each job in the release workflow, read from its text (jobs at two spaces, needs at four)
function needs(text: string) {
  const out: Record<string, string[]> = {}
  let job = ''
  for (const line of text.split('\n')) {
    const name = /^ {2}([a-z-]+):\s*$/.exec(line)
    if (name) {
      job = name[1]
      out[job] = []
      continue
    }
    const need = /^ {4}needs:\s*(.+)$/.exec(line)
    if (job && need)
      out[job] = need[1]
        .replace(/[[\]]/g, '')
        .split(',')
        .map(s => s.trim())
  }
  return out
}

// the steps of each job in the release workflow, each as its own text (only under jobs:, steps at six spaces and a dash)
function steps(text: string) {
  const out: Record<string, string[]> = {}
  let job = ''
  let inJobs = false
  for (const line of text.split('\n')) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true
      continue
    }
    if (!inJobs) continue
    const name = /^ {2}([a-z-]+):\s*$/.exec(line)
    if (name) {
      job = name[1]
      out[job] = []
      continue
    }
    if (!job) continue
    if (/^ {6}- /.test(line)) out[job].push(line)
    else if (out[job].length) out[job][out[job].length - 1] += '\n' + line
  }
  return out
}

// the jobs that run tauri build before a step that builds the interface (the bundle takes dist, which is not in Git)
function unbuiltInterface(text: string) {
  return Object.entries(steps(text))
    .filter(([, list]) => list.some(step => /tauri build/.test(step)))
    .filter(([, list]) => {
      const build = list.findIndex(step => /^\s*(- )?run: yarn build\s*$/m.test(step))
      return build < 0 || build > list.findIndex(step => /tauri build/.test(step))
    })
    .map(([job]) => job)
}

describe('the release workflow', () => {
  const text = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')

  test('every build waits for prepare, and finalize waits for every direct-download build but not the store one', () => {
    const n = needs(text)
    for (const job of ['build-mac', 'build-windows', 'build-windows-store', 'build-linux'])
      expect(n[job]).toEqual(['prepare'])
    expect(n.finalize.sort()).toEqual(['build-linux', 'build-mac', 'build-windows', 'prepare'])
  })

  test('every job that runs tauri build builds the interface first', () => {
    const tauri = Object.entries(steps(text))
      .filter(([, list]) => list.some(step => /tauri build/.test(step)))
      .map(([job]) => job)
    expect(tauri.sort()).toEqual(['build-linux', 'build-mac', 'build-windows', 'build-windows-store'])
    expect(unbuiltInterface(text)).toEqual([])
  })

  test('a job without the interface step, or with it after tauri build, is caught', () => {
    // the interface step reads the same in every job: change the store job's text only
    const start = text.indexOf('\n  build-windows-store:\n')
    const end = text.indexOf('\n  build-linux:\n')
    const job = text.slice(start, end)
    const store = steps(text)['build-windows-store']
    const step = store.find(s => /run: yarn build/.test(s))!
    const tauri = store.find(s => /tauri build/.test(s))!
    const without = job.replace(step + '\n', '')
    const after = without.replace(tauri, tauri + '\n' + step)
    expect(start).toBeGreaterThan(0)
    expect(without).not.toBe(job)
    expect(after).not.toBe(without)
    expect(unbuiltInterface(text.slice(0, start) + without + text.slice(end))).toEqual(['build-windows-store'])
    expect(unbuiltInterface(text.slice(0, start) + after + text.slice(end))).toEqual(['build-windows-store'])
  })

  // the run's token may not create or change a release on a commit that changes workflow files against the default
  // branch: the run leaves the target alone, and the publish command the summary prints for the owner names the commit
  function targetProblems(text: string) {
    const out: string[] = []
    const prepare = steps(text).prepare.join('\n')
    if (!/gh release create "v\$VERSION" --draft/.test(prepare) || /--target/.test(prepare)) out.push('prepare')
    const finalize = steps(text).finalize.join('\n')
    const runs = finalize.split('\n').filter(line => /^\s*gh release /.test(line))
    if (runs.some(line => /--target|--draft=false/.test(line))) out.push('finalize runs')
    if (!/PUBLISH="gh release edit \$TAG -R \$GITHUB_REPOSITORY --target \$GITHUB_SHA --draft=false"/.test(finalize))
      out.push('publish command')
    // both commands printed, and the variable used nowhere else: the run must not publish
    const printed = (finalize.match(/echo "\$PUBLISH --latest(=false)?"/g) || []).length
    if (printed !== 2 || (finalize.match(/\$PUBLISH/g) || []).length !== printed) out.push('printed')
    return out
  }

  test('the draft is opened and edited without a target, and the printed publish command tags the built commit', () => {
    expect(targetProblems(text)).toEqual([])
  })

  test('a target in prepare or in the notes edit, or a publish command run instead of printed, is caught', () => {
    const cases: [string, string, string][] = [
      [
        'gh release create "v$VERSION" --draft',
        'gh release create "v$VERSION" --draft --target "$GITHUB_SHA"',
        'prepare',
      ],
      [
        'gh release edit "$TAG" --notes-file',
        'gh release edit "$TAG" --target "$GITHUB_SHA" --notes-file',
        'finalize runs',
      ],
      ['echo "$PUBLISH --latest=false"', '$PUBLISH --latest=false', 'printed'],
      ['echo "$PUBLISH --latest=false"', 'echo "$PUBLISH --latest=false"; $PUBLISH --latest=false', 'printed'],
    ]
    for (const [from, to, problem] of cases) {
      const broken = text.replace(from, to)
      expect(broken).not.toBe(text)
      expect(targetProblems(broken)).toContain(problem)
    }
  })

  test('a finalize that no longer waits for Windows is caught', () => {
    const broken = text.replace(
      'needs: [prepare, build-mac, build-windows, build-linux]',
      'needs: [prepare, build-mac, build-linux]',
    )
    expect(broken).not.toBe(text)
    expect(needs(broken).finalize).not.toContain('build-windows')
  })
})
