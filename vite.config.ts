import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// the interface of the Tauri app; the shell loads the built page from relative paths
export default defineConfig({
  plugins: [react()],
  base: './',
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { outDir: 'dist', target: 'es2020' },
})
