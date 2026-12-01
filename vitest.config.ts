import { defineConfig } from 'vitest/config'
import { createRequire } from 'module'
import * as path from 'path'

const require = createRequire(import.meta.url)
// the file the highlighter of @podlite/highlight really imports (esm/*, closed to outside imports by its exports
// map); a test replaces it under this name so the replacement and the library's own './shiki.js' are one file
const shiki = path.join(path.dirname(require.resolve('@podlite/highlight/package.json')), 'esm/shiki.js')

export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    // only these: a stray *.spec of another tree is not picked up
    include: ['app/**/*.spec.{ts,tsx}', 'src/**/*.spec.{ts,tsx}', 't/**/*.spec.{ts,tsx}'],
    alias: {
      'podlite-highlight-shiki': shiki,
      // the preview tests draw no diagrams; a test that does replaces mermaid itself
      mermaid: path.resolve(__dirname, 't/mermaidMock.js'),
    },
    // the Podlite libraries go through Vite, so a module a test replaces (nanoid, the highlighter) is replaced
    // for them too
    server: { deps: { inline: [/@podlite\//, /node_modules\/podlite\//] } },
    snapshotSerializers: ['jest-serializer-html'],
    // the format the inline snapshots were written in under jest 26
    snapshotFormat: { printBasicPrototype: true, escapeString: true },
    // jest 26 replaced only the timer functions; Date and performance stay real
    fakeTimers: {
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'],
    },
  },
})
