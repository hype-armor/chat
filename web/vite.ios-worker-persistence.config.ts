import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('./ios-worker-persistence', import.meta.url)),
  base: '/worker-persistence/',
  publicDir: false,
  worker: { format: 'es' },
  build: { target: 'es2022', outDir: '../dist-ios-worker-persistence', emptyOutDir: true },
})
