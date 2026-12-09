import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')) as {
  version: string;
};

let commitSha = process.env['GITHUB_SHA'] ?? 'dev';
if (commitSha === 'dev') {
  try {
    commitSha = execSync('git rev-parse HEAD', {
      cwd: import.meta.dirname,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
  } catch {
    /* keep dev */
  }
}

/**
 * Optional host React bridge so standalone ESM runtime builds reuse the host
 * page's React 18/19 instance when present, while also supporting vanilla mount.
 */
function hostReactShimPlugin(): Plugin {
  const virtualMap: Record<string, string> = {
    react: '\0frx-host-react',
    'react-dom': '\0frx-host-react-dom',
    'react/jsx-runtime': '\0frx-host-jsx-runtime',
    'react/jsx-dev-runtime': '\0frx-host-jsx-runtime',
  };

  return {
    name: 'frx-host-react-shim',
    enforce: 'pre',
    resolveId(id) {
      return virtualMap[id] ?? null;
    },
    load(id) {
      if (id === '\0frx-host-react') {
        return `
const h = globalThis.__FRX_HOST_REACT__?.React;
export default h;
export const Children = h?.Children;
export const Component = h?.Component;
export const Fragment = h?.Fragment;
export const StrictMode = h?.StrictMode;
export const cloneElement = h?.cloneElement;
export const createContext = h?.createContext;
export const createElement = h?.createElement;
export const forwardRef = h?.forwardRef;
export const isValidElement = h?.isValidElement;
export const memo = h?.memo;
export const useCallback = h?.useCallback;
export const useContext = h?.useContext;
export const useEffect = h?.useEffect;
export const useId = h?.useId;
export const useMemo = h?.useMemo;
export const useRef = h?.useRef;
export const useState = h?.useState;
`;
      }
      if (id === '\0frx-host-react-dom') {
        return `
const d = globalThis.__FRX_HOST_REACT__?.ReactDOM;
export default d;
export const createPortal = d?.createPortal;
export const flushSync = d?.flushSync;
`;
      }
      if (id === '\0frx-host-jsx-runtime') {
        return `
const j = globalThis.__FRX_HOST_REACT__?.jsxRuntime;
export default j;
export const Fragment = j?.Fragment;
export const jsx = j?.jsx;
export const jsxs = j?.jsxs;
export const jsxDEV = j?.jsxDEV ?? j?.jsx;
`;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [hostReactShimPlugin(), react()],
  define: {
    __FRX_VERSION__: JSON.stringify(pkg.version),
    __FRX_COMMIT_SHA__: JSON.stringify(commitSha),
  },
  build: {
    outDir: 'dist/runtime',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    lib: {
      entry: resolve(import.meta.dirname, 'src/runtimeEntry.ts'),
      formats: ['es'],
      fileName: () => 'falcon-reach-runtime.js',
    },
    rolldownOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith('.css')) return 'falcon-reach-runtime.css';
          return '[name][extname]';
        },
      },
    },
  },
});
