import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: path.resolve(__dirname, '../ui/src/$1') },
      { find: /^@alga-psa\/ui$/, replacement: path.resolve(__dirname, '../ui/src/index.ts') },
      // The package imports itself by deep specifier, which the exports map
      // does not publish; tests resolve those to source like the app does.
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, 'src/$1') },
      { find: /^@alga-psa\/forms$/, replacement: path.resolve(__dirname, '../forms/src/index.ts') },
      { find: /^@alga-psa\/forms\/(.*)$/, replacement: path.resolve(__dirname, '../forms/src/$1') },
      { find: /^@alga-psa\/core\/calendarDate$/, replacement: path.resolve(__dirname, '../core/src/lib/calendarDate.ts') },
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
