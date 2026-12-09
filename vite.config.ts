import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'copy-falcon-reach-styles',
      closeBundle() {
        mkdirSync(resolve(import.meta.dirname, 'dist'), { recursive: true });
        copyFileSync(
          resolve(import.meta.dirname, 'src/styles.css'),
          resolve(import.meta.dirname, 'dist/styles.css'),
        );
      },
    },
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: true,
    lib: {
      entry: {
        index: resolve(import.meta.dirname, 'src/index.ts'),
        core: resolve(import.meta.dirname, 'src/core/index.ts'),
        react: resolve(import.meta.dirname, 'src/react/index.ts'),
        updater: resolve(import.meta.dirname, 'src/updater/index.ts'),
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rolldownOptions: {
      external: ['react', 'react-dom', 'react/jsx-runtime'],
    },
  },
});
