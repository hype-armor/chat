// Dedicated CI bundle. The normal Vite entry does not import these files.
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('./ios-composition', import.meta.url)),
  base: '/compose/',
  publicDir: false,
  worker: { format: 'es' },
  build: { target: 'es2022', outDir: '../dist-ios-composition', emptyOutDir: true },
})
