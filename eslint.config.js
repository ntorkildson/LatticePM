// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

/**
 * Transport libraries that `packages/core` must never import.
 * See design doc §13: "packages/core imports no transport." This is the CI
 * enforcement of that rule, not a convention.
 */
const FORBIDDEN_IN_CORE = [
  'fastify',
  '@fastify/*',
  'express',
  'koa',
  'ws',
  'socket.io',
  'undici',
  'node-fetch',
  'http',
  'node:http',
  'https',
  'node:https',
  'net',
  'node:net',
  '@modelcontextprotocol/sdk',
  '@modelcontextprotocol/sdk/*',
  '@lattice/sdk',
];

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'pnpm-lock.yaml', '**/*.d.ts'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // The architectural boundary. packages/core is the domain service layer and
    // takes a principal plus plain arguments; it never sees a request object.
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: FORBIDDEN_IN_CORE,
              message:
                'packages/core must not import transport code (design doc §13). Put the adapter in apps/server or packages/cli.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/scripts/**/*.ts', '**/*.config.ts', 'eslint.config.js'],
    rules: { 'no-console': 'off' },
  },
  prettier,
);
