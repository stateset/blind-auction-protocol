import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Dev mode proxies all /api/* requests to the production server (server.ts).
// Run `npx tsx server.ts` alongside `npm run dev` for the full stack.
// This eliminates the dev/prod logic drift that existed with the in-memory plugin.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})
