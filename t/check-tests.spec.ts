// @ts-ignore: a plain ES module of the repository's scripts
import { hintsOf, run } from '../scripts/check-tests.mjs'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// Each sample sits on a line of its own with the samples' mark, so this file holds no hint itself; the mark works only
// here (the run below shows it does nothing elsewhere).
const S = {
  idInName: "it('the start (plan D-82)', () => {})", // check-tests: sample
  taskId: "it('task T1031 waits', () => {})", // check-tests: sample
  requirementId: "it('R85 holds', () => {})", // check-tests: sample
  dashWords: "it('a well-known x-ray', () => {})", // check-tests: sample
  // Cyrillic letters are made from their codes when the test runs: the file itself holds none
  cyrillicRaw: `const s = '${String.fromCharCode(0x442, 0x435, 0x441, 0x442)}'`,
  cyrillicLayout: `press('${String.fromCharCode(0x44b)}') // check-tests: layout input`,
  cyrillicEscaped: "const s = '\\u0442'", // check-tests: sample
  cyrillicBraced: "const s = '\\u{442}'", // check-tests: sample
  cyrillicBracedZeros: 'let s = "\\u{0442}";', // check-tests: sample
  latinEscaped: "const s = '\\u{41}'", // check-tests: sample
  clockCompared: 'expect(performance.now() - t0).toBeLessThan(50)', // check-tests: sample
  clockRead: 'const t0 = performance.now()', // check-tests: sample
  clockElapsed: 'assert!(start.elapsed() < limit);', // check-tests: sample
  clockRust: 'let start = Instant::now();', // check-tests: sample
  pauseLiteral: 'await new Promise(r => setTimeout(r, 200))', // check-tests: sample
  pauseVariable: 'await new Promise(r => setTimeout(r, ms))', // check-tests: sample
  yieldOnly: 'await new Promise(r => setTimeout(r, 0))', // check-tests: sample
  fakeOn: 'vi.useFakeTimers()', // check-tests: sample
  fakeOff: 'vi.useRealTimers()', // check-tests: sample
  fakeInComment: '// vi.useFakeTimers()', // check-tests: sample
  sleepRust: 'std::thread::sleep(d);', // check-tests: sample
}

const rules = (path: string, text: string) => hintsOf(path, text).map((h: { rule: string }) => h.rule)
const rustModule = (body: string, attr = '#[cfg(test)]') => `${attr}\nmod tests {\n    ${body}\n}\n`

describe('the static look at the tests', () => {
  it('internal numbers are hints, words with dashes are not', () => {
    expect(rules('a.spec.ts', S.idInName)).toEqual(['ids'])
    expect(rules('a.spec.ts', S.taskId)).toEqual(['ids'])
    expect(rules('a.spec.ts', S.requirementId)).toEqual(['ids'])
    expect(rules('a.spec.ts', S.dashWords)).toEqual([])
  })

  it('Cyrillic, raw or escaped, is a hint unless marked as a layout input', () => {
    expect(rules('a.spec.ts', S.cyrillicRaw)).toEqual(['cyrillic'])
    expect(rules('a.spec.ts', S.cyrillicLayout)).toEqual([])
    expect(rules('a.spec.ts', S.cyrillicEscaped)).toEqual(['cyrillic'])
    expect(rules('a.spec.ts', S.cyrillicBraced)).toEqual(['cyrillic'])
    expect(rules('x.rs', rustModule(S.cyrillicBracedZeros))).toEqual(['cyrillic'])
    expect(rules('a.spec.ts', S.latinEscaped)).toEqual([])
  })

  it('every reading of the clock is a hint, wherever it is compared', () => {
    expect(rules('a.spec.ts', S.clockCompared)).toEqual(['clock'])
    expect(rules('a.spec.ts', S.clockRead)).toEqual(['clock'])
    expect(rules('x.rs', rustModule(S.clockElapsed))).toEqual(['clock'])
    expect(rules('x.rs', rustModule(S.clockRust))).toEqual(['clock'])
  })

  it('a pause on real time is a hint, fake timers in the file do not clear it; a 0 ms yield is not', () => {
    expect(rules('a.spec.ts', S.pauseLiteral)).toEqual(['pause'])
    expect(rules('a.spec.ts', S.pauseVariable)).toEqual(['pause'])
    expect(rules('a.spec.ts', S.yieldOnly)).toEqual([])
    for (const before of [S.fakeOn, `${S.fakeOn}\n${S.fakeOff}`, S.fakeInComment])
      expect(rules('a.spec.ts', `${before}\n${S.pauseLiteral}`)).toEqual(['pause'])
    expect(hintsOf('a.spec.ts', `${S.fakeOn}\n${S.pauseLiteral}`)[0].text).toContain('fake timers on')
    expect(rules('x.rs', rustModule(S.sleepRust))).toEqual(['pause'])
  })

  it('in a Rust file only a test module is looked at: not a cfg(test) field, not cfg(not(test)), not the code after it', () => {
    const sleep = `fn work() { ${S.sleepRust} }`
    expect(rules('x.rs', rustModule(S.sleepRust, '#[cfg(all(test, target_os = "macos"))]'))).toEqual(['pause'])
    expect(rules('x.rs', `struct A {\n    #[cfg(test)]\n    seen: u32,\n}\n${sleep}\n`)).toEqual([])
    expect(rules('x.rs', `#[cfg(not(test))]\nmod real {\n    ${sleep}\n}\n`)).toEqual([])
    expect(rules('x.rs', `${rustModule('fn t() {}')}${sleep}\n`)).toEqual([])
  })

  it('the end of a Rust test module is its own brace, not one in a string, a raw string, a character or a comment', () => {
    const after = `fn probe() {\n        ${S.sleepRust}\n    }`
    for (const tricky of [
      'const A: &str = "}";',
      'const A: &str = r#"}"#;',
      "const A: char = '}';",
      '// }',
      '/* } /* } */ } */',
    ])
      expect(rules('x.rs', rustModule(`${tricky}\n    ${after}`))).toEqual(['pause'])
    // a brace that opens in a string does not carry the module over the code after it
    expect(rules('x.rs', `${rustModule('const A: &str = "{";')}fn work() { ${S.sleepRust} }\n`)).toEqual([])
  })

  it('started as a command it runs: the hints and the count come out', () => {
    const out = execFileSync(process.execPath, [join(__dirname, '..', 'scripts', 'check-tests.mjs')], {
      cwd: join(__dirname, '..'),
      env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '' },
    }).toString()
    expect(out).toMatch(/\d+ hint\(s\) in \d+ file\(s\)\n$/)
  })

  it('a run reads the folders vitest runs, prints and annotates each hint escaped, writes the summary, and exits 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-tests-'))
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      mkdirSync(join(root, 't'), { recursive: true })
      mkdirSync(join(root, 'src-tauri', 'src'), { recursive: true })
      // the samples' mark outside the samples' file clears nothing
      writeFileSync(join(root, 'src', 'a,b.spec.ts'), `${S.pauseLiteral} // check-tests: sample\n`) // check-tests: sample
      writeFileSync(join(root, 't', 'check-tests.spec.ts'), `${S.pauseLiteral} // check-tests: sample\n`) // check-tests: sample
      writeFileSync(join(root, 'src-tauri', 'src', 'x.rs'), rustModule(S.clockRust))
      const summary = join(root, 'summary.md')
      const out: string[] = []
      const count = run(root, { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary }, (l: string) => out.push(l))
      expect(count).toBe(2)
      expect(out).toContain(`src/a,b.spec.ts:1: pause: ${S.pauseLiteral} // check-tests: sample`)
      expect(out.some(l => l.startsWith('::warning file=src/a%2Cb.spec.ts,line=1,title=test hint (pause)::'))).toBe(
        true,
      )
      expect(out.some(l => l.startsWith('src-tauri/src/x.rs:3: clock:'))).toBe(true)
      expect(out[out.length - 1]).toBe('2 hint(s) in 3 file(s)')
      expect(readFileSync(summary, 'utf8')).toContain('### Test hints: 2')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
