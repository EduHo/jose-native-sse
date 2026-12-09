// ESLint flat config (ESLint 9+/10).
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'lib/',
      'plugin/build/',
      'example-expo/',
      'node_modules/',
      'coverage/',
      'stress/bench/js/out/',
      'stress/bench/results/',
      // Native build output: Gradle writes JS into its HTML test reports.
      'android/build/',
      'ios/build/',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.es2021, ...globals.node },
    },
    rules: {
      // ── TypeScript ─────────────────────────────────────────────────────────
      // Warn rather than error — a few intentional any casts exist for
      // native module detection and optional peer-dependency loading.
      '@typescript-eslint/no-explicit-any': 'warn',

      // Unused vars: allow leading-underscore convention for intentional omissions.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],

      // Enforce `import type` for type-only imports (smaller bundles, clearer intent).
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', disallowTypeAnnotations: false },
      ],

      // Non-null assertions are sometimes unavoidable with RN native modules.
      '@typescript-eslint/no-non-null-assertion': 'warn',

      // Disallow empty catch blocks without a comment.
      'no-empty': ['error', { allowEmptyCatch: false }],

      // ── React Hooks ────────────────────────────────────────────────────────
      'react-hooks/rules-of-hooks': 'error',
      // Warn rather than error — the hook intentionally uses optsRef to avoid
      // closing over options (documented with eslint-disable-line comment).
      'react-hooks/exhaustive-deps': 'warn',

      // ── General quality ────────────────────────────────────────────────────
      // Allow console.log/warn/error — the library uses them for debug mode output.
      'no-console': 'off',
      'no-debugger': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': ['error', { destructuring: 'all' }],
    },
  },

  // Test files: relax some rules that are noisy in test code.
  {
    files: ['**/__tests__/**/*.ts', '**/__mocks__/**/*.ts', 'jest.setup.ts'],
    languageOptions: { globals: { ...globals.jest } },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  // CommonJS config/plugin files: allow require and module.exports.
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // Must be last — disables formatting rules that conflict with Prettier.
  prettier,
);
