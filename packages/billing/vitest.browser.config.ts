import { defineConfig } from 'vitest/config';
import billing from './vitest.config';

export default defineConfig({
  ...billing,
  test: {
    ...billing.test,
    include: ['tests/**/*.browser.ts'],
  },
});
