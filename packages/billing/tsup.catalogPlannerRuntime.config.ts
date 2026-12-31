import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'lib/catalog/catalogPricePlannerRuntime': 'src/lib/catalog/catalogPricePlannerRuntime.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  dts: false,
  bundle: true,
  splitting: false,
  sourcemap: false,
  clean: false,
  external: [/^@alga-psa\//],
});
