import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Workers compile shared sources with tsc rather than shared's tsup build.
// rrule's private ESM files contain extensionless imports, so bundle this leaf
// before native Node loads it. Preserve the period budget implementation.
const entry = path.resolve(process.argv[2]);
await build({
  entryPoints: [entry],
  outfile: entry,
  allowOverwrite: true,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
});
