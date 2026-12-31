import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { launchBrand } from './brand';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), launchBrand()],
  resolve: { alias: [{ find: /^@stelaxis\/ui$/, replacement: fileURLToPath(new URL('../../packages/ui/src/index.ts', import.meta.url)) }] },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8675',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    manifest: true,
    assetsInlineLimit: 0,
    // WebView2 natively supports class fields, optional chaining and modulepreload.
    target: 'es2022',
    modulePreload: { polyfill: false },
    // Application changes should not invalidate the shared renderer cached by WebView2.
    rollupOptions: {
      output: { manualChunks: { 'react-runtime': ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'] } },
    },
  },
});
