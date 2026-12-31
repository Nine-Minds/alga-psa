import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.unit.config';

// Run the diagnostics unit suite offline. An explicitly supplied disposable,
// migrated database opts into the existing integration lane.
export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    include: process.env.ENTRA_DIAGNOSTICS_TEST_DB || process.env.TEST_DB_NAME
      ? ['src/__tests__/integration/entraDiagnostics.integration.test.ts']
      : ['src/__tests__/unit/entra{DiagnosticsDialog,SetupWizard,OperatorError,PreflightRoute}.test.{ts,tsx}'],
    exclude: ['**/node_modules/**'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
