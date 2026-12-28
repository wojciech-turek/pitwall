import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** The Pitwall Remote website. Built into remote/dist/web, which the server serves. */
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: { alias: { '@shared': resolve(import.meta.dirname, '../../src/shared') } },
  build: { outDir: resolve(import.meta.dirname, '../dist/web'), emptyOutDir: true, target: 'es2022' },
  // `vite dev` for the website alone: the API and the live connection go to a server run beside it.
  server: { port: 5199, proxy: { '/api': 'http://127.0.0.1:8787', '/ws': { target: 'ws://127.0.0.1:8787', ws: true } } }
})
