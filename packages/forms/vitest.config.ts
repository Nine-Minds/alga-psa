import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    passWithNoTests: true,
  },
  resolve: {
    alias: [
      // The form vocabulary and the calendar-date helpers come from source, so
      // a test never needs a pre-built dist/.
      { find: /^@alga-psa\/ui(.*)$/, replacement: path.resolve(__dirname, '../ui/src$1') },
      { find: /^@alga-psa\/core\/calendarDate$/, replacement: path.resolve(__dirname, '../core/src/lib/calendarDate.ts') },
      { find: '@alga-psa/types', replacement: path.resolve(__dirname, '../types/src') },
    ],
  },
});
