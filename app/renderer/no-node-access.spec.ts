import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

// @vitest-environment node
// the interface reaches files, dialogs and the window only through the platform layer: neither Node, nor
// Electron, nor Tauri directly (the Tauri API is for app/platform only)
const BANNED = new Set([
  'require',
  'vmd',
  'Buffer',
  'ipcRenderer',
  'process',
  '__dirname',
  'webUtils',
  '__TAURI__',
  '__TAURI_INTERNALS__',
])

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx|js|jsx)$/.test(entry.name) && !/\.spec\./.test(entry.name) ? [full] : []
  })

const bannedIdentifiers = (file: string): string[] => {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    const hit = (name: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      found.push(`${path.relative(process.cwd(), file)}:${line + 1} ${name}`)
    }
    if (ts.isIdentifier(node) && BANNED.has(node.text)) hit(node.text)
    // an import of the Tauri API, static or dynamic
    if (
      ts.isStringLiteral(node) &&
      node.text.startsWith('@tauri-apps/') &&
      node.parent &&
      (ts.isImportDeclaration(node.parent) || ts.isCallExpression(node.parent))
    )
      hit(node.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

it('the interface code and the Tauri entry do not reach Node, Electron or Tauri directly', () => {
  const roots = [path.join(__dirname), path.join(__dirname, '../../src')]
  expect(roots.flatMap(sourceFiles).flatMap(bannedIdentifiers)).toEqual([])
})

it('the check finds a direct reach for Tauri: the global and an import of its API', () => {
  const file = path.join(require('os').tmpdir(), `podlite-ban-tauri-${process.pid}.ts`)
  fs.writeFileSync(
    file,
    "import { invoke } from '@tauri-apps/api/core'\nconst t = window.__TAURI__\nconst e = import('@tauri-apps/api/event')\n",
  )
  try {
    expect(bannedIdentifiers(file).map(hit => hit.split(' ')[1])).toEqual([
      '@tauri-apps/api/core',
      '__TAURI__',
      '@tauri-apps/api/event',
    ])
  } finally {
    fs.unlinkSync(file)
  }
})

it('the check finds a banned name inside a template expression and ignores it in text', () => {
  const file = path.join(require('os').tmpdir(), `podlite-ban-${process.pid}.ts`)
  fs.writeFileSync(file, 'const a = `${process.cwd()}`\n// process in a comment\nconst b = "require"\n')
  try {
    expect(bannedIdentifiers(file).map(hit => hit.split(' ')[1])).toEqual(['process'])
  } finally {
    fs.unlinkSync(file)
  }
})
