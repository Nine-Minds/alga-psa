import { defineConfig } from 'vitest/config';
import pilot from './vitest.config';
import { suites } from './impact-scope.mjs';

export default defineConfig({
  ...pilot,
  test: { ...pilot.test, include: suites, isolate: true },
});
