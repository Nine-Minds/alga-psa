import { describe, expect, it } from 'vitest';
import { build, type Plugin } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import workflowsTsupConfig from '../../../../../ee/packages/workflows/tsup.config';

/**
 * The workflow-worker imports @alga-psa/workflows/runtime/core natively, i.e.
 * ee/packages/workflows/dist/runtime/core.mjs. tsup inlines every bare import
 * that is neither listed in `external` nor declared as a package dependency.
 * Inlining a CommonJS package that requires node built-ins (undici, reached
 * through shared/lib/net/safeFetch) leaves esbuild's ESM `__require` shim in
 * the bundle, and the runtime dies at load with `Dynamic require of "assert"
 * is not supported` — which failed every authored-workflow browser shard.
 *
 * This bundles the runtime entry with the package's real tsup external rules
 * and loads the result under native Node, so any newly inlined CommonJS
 * dependency fails here instead of in the worker image.
 */

type Pattern = string | RegExp;

const packageRoot = path.resolve(__dirname, '../../../../../ee/packages/workflows');
const config = workflowsTsupConfig as { external?: Pattern[]; noExternal?: Pattern[] };
const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})];

const matches = (patterns: Pattern[] | undefined, specifier: string) =>
  (patterns ?? []).some((p) => (typeof p === 'string' ? p === specifier || specifier.startsWith(`${p}/`) : p.test(specifier)));

// tsup semantics: noExternal wins; configured externals and declared
// dependencies stay runtime imports; every other bare specifier is inlined.
const tsupExternals: Plugin = {
  name: 'tsup-externals',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith('node:')) return { path: args.path, external: true };
      if (matches(config.noExternal, args.path)) return undefined;
      if (matches(config.external, args.path) || declared.some((name) => args.path === name || args.path.startsWith(`${name}/`))) {
        return { path: args.path, external: true };
      }
      return undefined;
    });
  },
};

describe('workflow runtime bundle', () => {
  it('loads under native Node with the package tsup external rules', async () => {
    // Emit inside the package so bare runtime imports resolve through its
    // node_modules chain exactly as dist/runtime/core.mjs does.
    const outDir = mkdtempSync(path.join(packageRoot, '.native-load-'));
    try {
      const outfile = path.join(outDir, 'core.mjs');
      await build({
        entryPoints: [path.join(packageRoot, 'src/runtime/core.ts')],
        absWorkingDir: packageRoot,
        tsconfig: path.join(packageRoot, 'tsconfig.json'),
        bundle: true,
        outfile,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        jsx: 'automatic',
        logLevel: 'silent',
        plugins: [tsupExternals],
      });

      const script = `const m = await import(${JSON.stringify(pathToFileURL(outfile).href)});
if (typeof m.initializeWorkflowRuntimeV2 !== 'function') throw new Error('runtime export missing');`;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: packageRoot,
        encoding: 'utf8',
      });
      expect(child.status, `${child.stderr}${child.stdout}`).toBe(0);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 180_000);
});
