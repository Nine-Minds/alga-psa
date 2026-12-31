import { defineConfig } from 'tsup';
import { makeConfig } from '../../build-tools/tsup-preset';

// addJsExtensions: the host (and its `algasim` bin) is run directly by
// Node.js ESM, not through webpack, so relative imports need .js extensions.
export default defineConfig({
  ...makeConfig({ addJsExtensions: true }),
  // Published packages need declarations, which the shared preset leaves out.
  // One bundled index.d.ts has no extensionless relative imports to break
  // nodenext consumers. The root tsconfig is incremental, which tsup rejects.
  dts: { entry: { index: 'src/index.ts' }, compilerOptions: { incremental: false } },
});
