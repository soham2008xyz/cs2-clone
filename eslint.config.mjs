// ESLint 9 rules: `npm run lint` runs them, and so does Codacy once its ESLint 9 tool is set to
// "Configuration file" (repository → Code patterns). Without this file Codacy runs its default
// rules, which read TypeScript without type info and flag many false issues.
//
// typescript-eslint 8 supports TypeScript only below 6.1, which is why the packages pin
// TypeScript ~6.0 and Dependabot ignores 6.1 and up (.github/dependabot.yml).
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import security from 'eslint-plugin-security';

const readonly = (names) => Object.fromEntries(names.map((name) => [name, 'readonly']));

/** Globals the Node scripts and the site build use (`no-undef` is off for TypeScript, where tsc checks names). */
const NODE_GLOBALS = readonly([
  'AbortController',
  'Buffer',
  'URL',
  'clearInterval',
  'clearTimeout',
  'console',
  'fetch',
  'performance',
  'process',
  'setInterval',
  'setTimeout',
]);

export default [
  {
    // Some files keep `eslint-disable-next-line no-unused-vars` for Codacy's default patterns,
    // which apply until this file is switched on. Drop those comments, and this option, after that.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '.agents/**', '.claude/**', 'packages/client/public/**'],
  },
  js.configs.recommended,
  ...tsPlugin.configs['flat/recommended'],
  security.configs.recommended,
  {
    rules: {
      // flags every obj[key] and arr[i]; nearly all are plain indexing
      'security/detect-object-injection': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/array-type': 'warn',
      '@typescript-eslint/consistent-type-definitions': ['warn', 'interface'],
      '@typescript-eslint/no-inferrable-types': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
    },
  },
  {
    files: ['**/test/**/*.ts'],
    rules: {
      // tests reach into fakes and known-good fixtures
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // tests, scripts and the site build read fixtures and build output, never a path from a user
    files: ['**/test/**', 'scripts/**', 'site/**'],
    rules: { 'security/detect-non-literal-fs-filename': 'off' },
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { globals: NODE_GLOBALS },
  },
];
