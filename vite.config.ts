import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

// Client lives in ./client; /api is proxied to the Express server (all local).
export default defineConfig({
  root: 'client',
  plugins: [react()],
  css: {
    postcss: { plugins: [tailwindcss('./tailwind.config.js'), autoprefixer()] },
  },
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3001' },
  },
});