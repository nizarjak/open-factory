import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dashboard talks to the control plane on :4400. In dev, Vite proxies /api
// (including the Server-Sent Events stream) so the browser sees one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:4400', changeOrigin: true },
    },
    // src/ imports ../../src/core/types.ts, which lives outside the web root.
    fs: { allow: ['..'] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
