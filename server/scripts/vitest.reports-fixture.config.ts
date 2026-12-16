import { defineConfig } from 'vitest/config';
import serverConfig from '../vitest.config';

// Opt-in review fixture. Use the server aliases, never its database setup or reset hooks.
export default defineConfig({
  esbuild: serverConfig.esbuild,
  resolve: serverConfig.resolve,
  test: {
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost:3112' } },
    include: ['src/test/fixtures/mspReports.mc12.tsx'],
    testTimeout: 30_000,
  },
});
