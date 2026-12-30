import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./vitest.setup.ts'],
    sequence: { concurrent: false, shuffle: false },
    coverage: { enabled: false },
  },
  resolve: {
    alias: [
      { find: '@alga-psa/core/i18n/config', replacement: path.resolve(__dirname, '../core/src/lib/i18n/config.ts') },
      // Components inside this package import their siblings through the
      // published package name; resolve those to src so tests don't need a
      // pre-built dist/.
      { find: /^@alga-psa\/ui(.*)$/, replacement: path.resolve(__dirname, 'src$1') },
      // Same reason: resolve the types package to its source so tests see the
      // current definitions rather than a stale dist/.
      { find: '@alga-psa/types', replacement: path.resolve(__dirname, '../types/src') },
      {
        find: /^@alga-psa\/core\/capability$/,
        replacement: path.resolve(__dirname, '../core/src/lib/capability.ts'),
      },
      {
        find: /^@alga-psa\/core\/i18n\/countryDateFormat$/,
        replacement: path.resolve(__dirname, '../core/src/lib/i18n/countryDateFormat.ts'),
      },
      {
        find: /^@alga-psa\/core\/csvFile$/,
        replacement: path.resolve(__dirname, '../core/src/lib/csvFile.ts'),
      },
      {
        find: /^@alga-psa\/core\/formatters$/,
        replacement: path.resolve(__dirname, '../core/src/lib/formatters.ts'),
      },
      {
        find: /^@alga-psa\/core\/timeZones$/,
        replacement: path.resolve(__dirname, '../core/src/lib/timeZones.ts'),
      },
      {
        find: /^@alga-psa\/core\/unitOfMeasure$/,
        replacement: path.resolve(__dirname, '../core/src/lib/unitOfMeasure.ts'),
      },
    ],
  },
});
