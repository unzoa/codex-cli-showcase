import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { codexAppServer } from './server/vite-plugin.js'

export default defineConfig({
  server: { port: 5180 },
  plugins: [react(), codexAppServer()],
})
