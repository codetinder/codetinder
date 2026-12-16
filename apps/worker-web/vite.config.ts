import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: './dist',
  server: {
    cors: false,
    port: Number(process.env.CODETINDER_WORKER_PORT ?? 8791),
    strictPort: true,
  },
  plugins: [
    cloudflare({
      inspectorPort: Number(process.env.CODETINDER_WORKER_INSPECTOR_PORT ?? 9241),
      experimental: { headersAndRedirectsDevModeSupport: true },
    }),
  ],
});
