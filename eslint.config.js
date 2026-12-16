import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules', 'dist', '.remember'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/vsa/**/*.ts'],
    rules: {
      // VSA slices must stay platform-neutral (no Discord/WhatsApp adapter imports).
      'no-restricted-imports': ['error', { patterns: ['discord.js', 'discord.js/*', 'baileys', '@whiskeysockets/baileys', '**/hsa/adapters/**'] }],
    },
  },
);
