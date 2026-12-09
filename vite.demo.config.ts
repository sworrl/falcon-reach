import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  root: resolve(import.meta.dirname, 'demo'),
  publicDir: resolve(import.meta.dirname, 'assets'),
  plugins: [react()],
  resolve: {
    alias: {
      '@falcontechnix/falcon-reach/styles.css': resolve(import.meta.dirname, 'src/styles.css'),
      '@falcontechnix/falcon-reach/core': resolve(import.meta.dirname, 'src/core/index.ts'),
      '@falcontechnix/falcon-reach/react': resolve(import.meta.dirname, 'src/react/index.ts'),
      '@falcontechnix/falcon-reach': resolve(import.meta.dirname, 'src/index.ts'),
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, 'demo-dist'),
    emptyOutDir: true,
  },
});
