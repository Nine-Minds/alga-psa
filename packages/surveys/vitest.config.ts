import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: path.resolve(__dirname, '../ui/src/$1') },
      // This package's components reach its own actions through the deep
      // @alga-psa/surveys/... specifier its exports map does not list; tsconfig
      // paths resolve that for tsc/Next, and this does the same for vitest —
      // the self-alias billing's config already carries.
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, 'src/$1') },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    passWithNoTests: true,
    testTimeout: 10000,
  },
});
