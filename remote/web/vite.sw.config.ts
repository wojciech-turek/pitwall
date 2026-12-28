import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/** The website's service worker, as one file at /sw.js (built after the website, into the same folder). */
export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  resolve: { alias: { '@shared': resolve(import.meta.dirname, '../../src/shared') } },
  build: {
    outDir: resolve(import.meta.dirname, '../dist/web'), emptyOutDir: false, target: 'es2022',
    lib: { entry: resolve(import.meta.dirname, 'src/sw.ts'), formats: ['iife'], name: 'sw', fileName: () => 'sw.js' }
  }
})
