import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dashboard talks to the control plane on :4400. In dev, Vite proxies /api
// (including the Server-Sent Events stream) so the browser sees one origin.
// WF_API_URL points the proxy at another server; WF_WEB_PORT moves the dev server.
const apiUrl = process.env.WF_API_URL || 'http://localhost:4400';

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.WF_WEB_PORT) || 5173,
    proxy: {
      '/api': { target: apiUrl, changeOrigin: true },
    },
    // src/ imports ../../src/api/types.ts, which lives outside the web root.
    fs: { allow: ['..'] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
