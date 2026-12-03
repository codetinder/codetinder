import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** The Worker (`pnpm -F @codetinder/worker-web dev`): the API and GitHub sign-in. */
const WORKER_ORIGIN = 'http://localhost:8791';

export default defineConfig({
  // The router plugin goes before react(): it writes src/routeTree.gen.ts from src/routes/.
  plugins: [tanstackRouter({ target: 'react', autoCodeSplitting: true }), react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: WORKER_ORIGIN, changeOrigin: true },
      '/auth': { target: WORKER_ORIGIN, changeOrigin: true },
    },
  },
});
