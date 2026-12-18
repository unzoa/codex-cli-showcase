import { defineConfig } from 'vite'
import { codexAppServer } from './server/vite-plugin.js'

export default defineConfig({
  server: { port: 5180 },
  plugins: [codexAppServer()],
})
