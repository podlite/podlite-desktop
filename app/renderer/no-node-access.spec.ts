import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

// the interface reaches files, dialogs and the window only through the platform layer
const BANNED = new Set(['require', 'vmd', 'Buffer', 'ipcRenderer', 'process', '__dirname', 'webUtils'])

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
    if (ts.isIdentifier(node) && BANNED.has(node.text)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      found.push(`${path.relative(process.cwd(), file)}:${line + 1} ${node.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

it('the interface code does not reach Node or Electron directly', () => {
  const root = path.join(__dirname)
  expect(sourceFiles(root).flatMap(bannedIdentifiers)).toEqual([])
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
