import { defineConfig } from 'tsup';

// Bundle @alga-psa/shared/lib/algapay into the emulator's dist so
// packages/emulators/build-image.sh produces a self-contained image with no
// runtime monorepo dependencies beyond @alga-psa/emulator-host.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  dts: false,
  bundle: true,
  splitting: false,
  sourcemap: false,
  clean: true,
  target: 'node20',
  external: ['@alga-psa/emulator-host', 'express', 'zod'],
  noExternal: [/^@alga-psa\/shared/],
});
