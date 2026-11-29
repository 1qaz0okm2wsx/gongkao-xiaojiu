import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  { ignores: ['node_modules/', 'out/', 'release/', 'dist/', '.cache/', 'electron.vite.config.*.mjs'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn'
    }
  },
  {
    // CommonJS 配置文件（postcss.config.cjs 等）允许 Node 全局
    files: ['**/*.cjs'],
    languageOptions: {
      globals: { module: 'writable', require: 'writable', exports: 'writable', __dirname: 'readonly' }
    }
  },
  {
    // Node 脚本与 ESM 配置文件（scripts/*.mjs、*.config.mjs）允许 Node 全局
    files: ['scripts/**/*.mjs', '*.config.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', Buffer: 'readonly', URL: 'readonly' }
    }
  }
);
