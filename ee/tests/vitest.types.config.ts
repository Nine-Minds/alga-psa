import { defineConfig } from 'vitest/config';
import serverConfig from '../../server/vitest.config';

export default defineConfig({
  resolve: serverConfig.resolve,
  test: {
    typecheck: {
      include: ['integration/**/*.integration.test.ts'],
      // The imported applications and workers use their own TypeScript projects.
      ignoreSourceErrors: true,
    },
  },
});
