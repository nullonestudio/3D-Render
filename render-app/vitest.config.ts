import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // three.js loaders are ESM-only; let Vite transform them
    server: { deps: { inline: [/three/] } },
  },
});
