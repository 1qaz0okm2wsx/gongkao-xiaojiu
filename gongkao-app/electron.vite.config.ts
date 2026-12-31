import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('shared'),
        '@main': resolve('src/main')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('shared')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react()],
    resolve: {
      alias: {
        '@shared': resolve('shared'),
        '@main': resolve('src/main'),
        '@renderer': resolve('src/renderer/src')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') },
        output: {
          // §7.3：重型依赖拆到独立 chunk（配合路由懒加载，首屏不再加载图表/编辑器/公式库）
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (/[\\/](recharts|victory-vendor|d3-[^\\/]+)[\\/]/.test(id)) return 'vendor-charts';
            if (/[\\/]katex[\\/]/.test(id)) return 'vendor-katex';
            if (/[\\/](@tiptap|prosemirror-[^\\/]+)[\\/]/.test(id)) return 'vendor-editor';
            if (/[\\/]react-virtuoso[\\/]/.test(id)) return 'vendor-virtuoso';
            if (/[\\/](react-markdown|remark-[^\\/]+|rehype-[^\\/]+|micromark[^\\/]*|mdast-[^\\/]+|hast-[^\\/]+|unified|unist-[^\\/]+)[\\/]/.test(id)) {
              return 'vendor-markdown';
            }
            if (/[\\/](react|react-dom|scheduler|react-router|react-router-dom|zustand)[\\/]/.test(id)) {
              return 'vendor-react';
            }
            return undefined;
          }
        }
      }
    }
  }
});
