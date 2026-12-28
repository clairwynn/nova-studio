import { defineConfig } from 'vite';
import { brandMarkup } from './brand';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), {
    name: 'stelaxis-brand',
    transformIndexHtml: html => html.replace('<!-- stelaxis-brand -->', () => brandMarkup()),
  }],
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
  },
});
