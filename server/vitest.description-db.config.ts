import { defineConfig } from 'vitest/config';
import base from '../packages/projects/vitest.config';

// Deliberately independent of the shared database defaults in the workspace runner.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['src/test/integration/taskDescriptionUploads.db.test.ts'], exclude: ['**/node_modules/**'] },
});
