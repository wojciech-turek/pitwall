import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/** The Pitwall Remote server as one file (remote/dist/server.js) with its libraries inside: the machine needs only Node. */
export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: { '@shared': resolve(import.meta.dirname, '../../src/shared') } },
  ssr: { noExternal: true },
  build: {
    ssr: resolve(import.meta.dirname, 'src/index.ts'),
    outDir: resolve(import.meta.dirname, '../dist'),
    emptyOutDir: false,
    target: 'node22',
    rollupOptions: { output: { entryFileNames: 'server.js', format: 'es' } }
  }
})
