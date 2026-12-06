import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Node environment by default; component tests opt into jsdom with a
// `@vitest-environment jsdom` docblock.
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: {
    include: ['lib/**/*.test.ts', 'components/**/*.test.tsx'],
    environment: 'node',
  },
});
