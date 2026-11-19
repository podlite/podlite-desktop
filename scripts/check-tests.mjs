#!/usr/bin/env node
// A static look at the tests (plan D-35): the hints a reviewer reads, never a failure by itself. In the files vitest
// runs (app, src, t) and in the test modules of the Rust shell it points at:
//   ids       an internal task or requirement number (open tests carry none)
//   cyrillic  Cyrillic text, raw or escaped (a test input for a non-Latin keyboard layout is marked «check-tests: layout
//             input» on its line)
//   clock     any reading of the clock: what it is compared with may be on another line, the reader decides
//   pause     a pause on real time: setTimeout with a delay other than 0, thread::sleep (fake timers do not clear a
//             file: a test can turn them off again; the hint says when the file turns them on)
// The checker's own samples (t/check-tests.spec.ts) mark their lines «check-tests: sample»; the mark clears that line
// there and nowhere else. Prints «file:line: rule: text»; on GitHub Actions also an escaped warning annotation per hint
// and the list in the job summary. Exit 0, or 1 with --strict when there are hints.
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ID = /\b(?:D|DG|WB|IN|TK|DS|AED)-\d+\b|\bT\d{3,5}\b|\bR\d{1,3}\b/
const LAYOUT_MARK = 'check-tests: layout input'
const SAMPLE_MARK = 'check-tests: sample'
const SAMPLES = 't/check-tests.spec.ts'
const CLOCK = /\b(?:performance\.now|Date\.now)\(|\b(?:Instant|SystemTime)::now\(|\.elapsed\(\)/
const PAUSE_TS = /setTimeout\(\s*[^,)]+,\s*(?!0\s*\))[^)\s]/
const PAUSE_RS = /thread::sleep\(/
const FAKE_TIMERS = /\b(?:vi|jest)\.useFakeTimers\(/

const inCyrillic = code => code >= 0x0400 && code <= 0x04ff
// raw letters, \u04xx, and \u{…} as Rust and JavaScript write it (leading zeros allowed)
const cyrillic = line => {
  if (/[Ѐ-ӿ]/.test(line)) return true
  for (const m of line.matchAll(/\\u([0-9a-fA-F]{4})|\\u\{([0-9a-fA-F]{1,6})\}/g))
    if (inCyrillic(parseInt(m[1] ?? m[2], 16))) return true
  return false
}

// The lines of a Rust file's test modules: a #[cfg(test)] or #[cfg(all(test, …))] attribute followed by «mod name {»,
// up to the brace that closes that module. A field or an item with cfg(test) and the code after the module are not
// tests; nor is cfg(not(test)).
export const rustTestLines = text => {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const attr = lines[i].trim()
    if (!/^#\[cfg\((?:test|all\(test\b[^)]*\))\)\]$/.test(attr)) continue
    let j = i + 1
    while (j < lines.length && lines[j].trim().startsWith('#[')) j++
    if (j >= lines.length || !/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/.test(lines[j])) continue
    const state = { depth: 0, comment: 0, raw: null, string: false }
    for (let k = j; k < lines.length; k++) {
      braces(lines[k], state)
      out.push([k + 1, lines[k]])
      if (state.depth === 0 && !state.comment && state.raw === null && !state.string) {
        i = k
        break
      }
    }
  }
  return out
}

// The structural braces of one line, carried across lines in state: braces inside strings, raw strings, character
// literals and comments (line comments, and block comments, which nest in Rust) do not count.
const braces = (line, state) => {
  let n = 0
  while (n < line.length) {
    const rest = line.slice(n)
    if (state.comment) {
      if (rest.startsWith('/*')) state.comment++, (n += 2)
      else if (rest.startsWith('*/')) state.comment--, (n += 2)
      else n++
    } else if (state.raw !== null) {
      const end = '"' + '#'.repeat(state.raw)
      if (rest.startsWith(end)) (state.raw = null), (n += end.length)
      else n++
    } else if (state.string) {
      if (line[n] === '\\') n += 2
      else if (line[n] === '"') (state.string = false), n++
      else n++
    } else if (rest.startsWith('//')) {
      break
    } else if (rest.startsWith('/*')) {
      ;(state.comment = 1), (n += 2)
    } else {
      const raw = rest.match(/^b?r(#*)"/)
      const char = rest.match(/^b?'(?:\\.|[^'\\])'/)
      if (raw && (n === 0 || !/\w/.test(line[n - 1]))) (state.raw = raw[1].length), (n += raw[0].length)
      else if (line[n] === '"') (state.string = true), n++
      else if (char) n += char[0].length
      else {
        if (line[n] === '{') state.depth++
        else if (line[n] === '}') state.depth--
        n++
      }
    }
  }
}

export const hintsOf = (path, text) => {
  const rust = path.endsWith('.rs')
  const lines = rust ? rustTestLines(text) : text.split('\n').map((l, i) => [i + 1, l])
  const fakeTimers = !rust && FAKE_TIMERS.test(text)
  const samples = path === SAMPLES
  const hints = []
  for (const [n, line] of lines) {
    if (samples && line.includes(SAMPLE_MARK)) continue
    const id = line.match(ID)
    if (id) hints.push({ line: n, rule: 'ids', text: id[0] })
    if (cyrillic(line) && !line.includes(LAYOUT_MARK)) hints.push({ line: n, rule: 'cyrillic', text: line.trim() })
    if (CLOCK.test(line)) hints.push({ line: n, rule: 'clock', text: line.trim() })
    if (rust ? PAUSE_RS.test(line) : PAUSE_TS.test(line))
      hints.push({ line: n, rule: 'pause', text: line.trim() + (fakeTimers ? ' (the file turns fake timers on)' : '') })
  }
  return hints
}

// workflow command escaping, as @actions/core does it
const escapeData = s => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escapeProperty = s => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')

const walk = (dir, keep) => {
  let out = []
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out = out.concat(walk(path, keep))
    else if (keep(path)) out.push(path)
  }
  return out
}

export const run = (root, env = process.env, print = console.log) => {
  const files = [
    // the folders of vitest.config.ts's include
    ...walk(join(root, 'app'), p => /\.spec\.tsx?$/.test(p)),
    ...walk(join(root, 'src'), p => /\.spec\.tsx?$/.test(p)),
    ...walk(join(root, 't'), p => /\.(ts|tsx|js|mjs)$/.test(p)),
    ...walk(join(root, 'src-tauri', 'src'), p => p.endsWith('.rs')),
  ]
  const found = []
  for (const file of files) {
    const rel = relative(root, file).split(sep).join('/')
    for (const h of hintsOf(rel, readFileSync(file, 'utf8'))) {
      found.push({ file: rel, ...h })
      print(`${rel}:${h.line}: ${h.rule}: ${h.text}`)
      if (env.GITHUB_ACTIONS)
        print(
          `::warning file=${escapeProperty(rel)},line=${h.line},title=${escapeProperty(
            `test hint (${h.rule})`,
          )}::${escapeData(h.text)}`,
        )
    }
  }
  print(`${found.length} hint(s) in ${files.length} file(s)`)
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = found.map(
      h => `| \`${h.file}:${h.line}\` | ${h.rule} | ${h.text.replace(/\|/g, '\\|').slice(0, 120)} |`,
    )
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Test hints: ${found.length}\n\n` +
        (rows.length ? `| place | rule | text |\n|---|---|---|\n${rows.join('\n')}\n` : '') +
        '\n',
    )
  }
  return found.length
}

// run as a command (not imported): the script's own address against the one of the path it was started with, which
// on Windows has a drive and backslashes
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const count = run(process.cwd())
  process.exit(process.argv.includes('--strict') && count > 0 ? 1 : 0)
}
