// Keep build-tool dependencies outside src/, which billing's application
// typecheck includes. The normal typecheck command checks this file separately
// with tsconfig.tooling-tests.json; Vitest discovers it through tests/**/*.test.ts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';
import type { Configuration, Stats } from 'webpack';

const nodeRequire = createRequire(import.meta.url);
const { webpack } = nodeRequire('next/dist/compiled/webpack/webpack') as typeof import('webpack');

describe('preview polyfill lookup in a production bundle', () => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'preview-pagination-bundle-')));
  const buildRoot = path.join(directory, 'build');
  const runtimeRoot = path.join(directory, 'runtime');
  const packageRoot = path.join(runtimeRoot, 'node_modules/pagedjs');
  const polyfillPath = path.join(packageRoot, 'dist/paged.polyfill.min.js');
  const bundlePath = path.join(buildRoot, 'preview.cjs');

  beforeAll(async () => {
    mkdirSync(buildRoot, { recursive: true });
    mkdirSync(path.join(runtimeRoot, 'server'), { recursive: true });
    mkdirSync(path.join(packageRoot, 'lib'), { recursive: true });
    mkdirSync(path.dirname(polyfillPath), { recursive: true });
    writeFileSync(path.join(runtimeRoot, 'package.json'), '{}');
    writeFileSync(path.join(runtimeRoot, 'server/package.json'), '{}');
    // Match pagedjs's exports map: its dist bundle is not an exported subpath.
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'pagedjs', exports: { '.': { require: './lib/index.cjs' } },
    }));
    writeFileSync(path.join(packageRoot, 'lib/index.cjs'), 'module.exports = {};');
    writeFileSync(polyfillPath, '/* runtime polyfill fixture */');

    // Compile the real module with Next's production webpack. Source-only tests
    // miss webpack replacing createRequire(...).resolve(...) with a module ID.
    const source = readFileSync(path.join(__dirname, '../src/lib/invoice-template-ast/previewPagination.server.ts'), 'utf8');
    const entry = path.join(buildRoot, 'preview.mjs');
    writeFileSync(entry, ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
    const isolatedRendering = path.resolve(__dirname, '../../core/src/lib/rendering/isolatedRendering.ts');
    const transpileLoader = path.join(buildRoot, 'typescript.cjs');
    writeFileSync(transpileLoader, `
      const ts = require(${JSON.stringify(nodeRequire.resolve('typescript'))});
      module.exports = source => ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
    `);
    const unusedDependencies = path.join(buildRoot, 'unused.cjs');
    writeFileSync(unusedDependencies, 'module.exports = {};');
    const configuration: Configuration = {
      mode: 'production',
      target: 'node',
      context: buildRoot,
      entry,
      resolve: {
        alias: { '@alga-psa/core/rendering/isolatedRendering$': isolatedRendering },
        extensions: ['.ts', '.js', '.json'],
      },
      // Next compiles application modules as javascript/auto; native .mjs
      // parsing skips webpack's CommonJS/createRequire rewriting entirely.
      module: { rules: [
        { test: /preview\.mjs$/, type: 'javascript/auto' },
        { test: /\.ts$/, type: 'javascript/auto', use: transpileLoader },
      ] },
      output: { path: buildRoot, filename: 'preview.cjs', library: { type: 'commonjs2' } },
      optimization: { minimize: false },
      // Stub the preview's local collaborators. Include the core renderer's
      // source and resolve its installed packages from the workspace.
      externals: [({ context, request }, callback) => {
        if (request === 'pagedjs') return callback(null, 'commonjs pagedjs');
        if (context === path.dirname(entry) && request?.startsWith('.')) return callback(null, `commonjs ${unusedDependencies}`);
        if (request && !request.startsWith('.') && !request.startsWith('/') &&
            !request.startsWith('node:') && request !== '@alga-psa/core/rendering/isolatedRendering') {
          try {
            return callback(null, `commonjs ${nodeRequire.resolve(request)}`);
          } catch (error) {
            return callback(error as Error);
          }
        }
        callback();
      }],
    };
    const compiler = webpack(configuration)!;
    try {
      const stats = await new Promise<Stats>((resolve, reject) => {
        compiler.run((error, result) => error ? reject(error) : resolve(result!));
      });
      expect(stats.hasErrors(), stats.toString({ all: false, errors: true })).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        compiler.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const resolveFromBundle = (cwd: string) => {
    const output = execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { resolvePagedPolyfillPath } = require(${JSON.stringify(bundlePath)});
      const file = resolvePagedPolyfillPath();
      console.log(JSON.stringify({ file, contents: fs.readFileSync(file, 'utf8') }));
    `], { cwd, encoding: 'utf8' });
    return JSON.parse(output);
  };

  it.each(['.', 'server'])('resolves the repository installation when started from %s', (cwd) => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const installed = path.resolve(path.dirname(nodeRequire.resolve('pagedjs')), '../dist/paged.polyfill.min.js');
    expect(resolveFromBundle(path.join(repoRoot, cwd))).toEqual({
      file: realpathSync(installed), contents: readFileSync(installed, 'utf8'),
    });
  });

  it.each(['.', 'server'])('resolves the relocated runtime installation when started from %s', (cwd) => {
    expect(resolveFromBundle(path.join(runtimeRoot, cwd))).toEqual({ file: polyfillPath, contents: '/* runtime polyfill fixture */' });
  });
});
