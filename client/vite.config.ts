import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const backend = process.env.BACKEND_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Proxy API and WebSocket traffic so the browser sees a single origin in dev too.
    proxy: {
      '/api': backend,
      '/collab': { target: backend, ws: true },
    },
  },
});
