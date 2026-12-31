import { defineConfig } from 'tsup';

// The Yeastar emulator is loaded directly by Node.js in the algasim image. The
// only @alga-psa dependency it reaches at runtime is the pre-built
// emulator-host; the pure ee-yeastar route constants and signature helper are
// bundled in, so a route or signature change moves the emulator with it
// instead of shipping an unbuilt .ts import.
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
  // tsup auto-externalizes package.json dependencies; force the pure route
  // constants to bundle so the shipped dist has no unbuilt .ts import.
  noExternal: [/@alga-psa\/ee-yeastar/],
});
