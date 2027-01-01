import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { traceSuite, trackedInputs } from './impact-inputs.mjs';
import coverageV8 from '@vitest/coverage-v8';

// The v8 provider with the untested-file crawl moved out of the shards and into
// the single `--merge-reports` pass. Stock v8 has every shard glob the whole
// coverage.include tree (6,859 files here), transform and parse each file its
// partition never loaded, and print the parse failures (4,292 of them, the
// package and shared sources Vite never transforms) — four times over, for
// four maps the merge job then simply adds together. A shard now keeps the
// cost that is really its own, remapping the modules it loaded, and the merge
// crawls the files no shard loaded exactly once, so the merged report is the
// same map the stock provider produced.
//
// Used through coverage.provider = 'custom'; worker hooks delegate to V8.
// Observe the unmerged V8 payload, before test identity is lost. Function
// names are hints only (Vite transforms source offsets). Never interrupt
// normal coverage collection if this optional journal cannot be written.
function recordImpact(provider, server, output) {
  const root = repository;
  const filter = trackedInputs(root);
  const relative = file => path.relative(root, path.resolve(server, file)).split(path.sep).join('/');
  const sources = new Map();
  const original = provider.onAfterSuiteRun.bind(provider);
  writeFileSync(output, '');
  let enabled = true;
  provider.onAfterSuiteRun = meta => {
    const inputs = meta.coverage?.impactInputs;
    if (inputs) delete meta.coverage.impactInputs;
    const result = original(meta);
    if (enabled && meta.testFiles?.length === 1 && meta.coverage) {
      try {
        const test = relative(meta.testFiles[0]);
        const hits = [];
        for (const entry of meta.coverage.result) {
          let file = sources.get(entry.url);
          if (!file) {
            file = relative(fileURLToPath(entry.url));
            sources.set(entry.url, file);
          }
          if (file === 'scripts/lib/vitest-coverage-provider.mjs' || file === 'scripts/lib/impact-inputs.mjs') continue;
          if (file === test || file.startsWith('../') || !/\.[cm]?[jt]sx?$/.test(file)) continue;
          const names = new Set();
          let executed = false;
          for (const fn of entry.functions) {
            if (!(fn.ranges[0]?.count > 0)) continue;
            executed = true;
            if (/^[a-zA-Z_$][\w$]{0,100}$/.test(fn.functionName)) names.add(fn.functionName);
          }
          if (executed) hits.push([file, ...names]);
        }
        appendFileSync(output, JSON.stringify({ test, hits, inputs: inputs && filter(inputs, test) }) + '\n');
      } catch (error) {
        enabled = false;
        console.warn('Impact journal incomplete', error.message);
      }
    }
    return result;
  };
}

// Vite rewrites new URL(relative, import.meta.url) to an HTTP asset URL
// in jsdom. Both the coordinator and worker need a filesystem path.
const repository = path.resolve(import.meta.dirname, '../..');
// Vitest clears the module cache between worker setup and test execution.
const inputSession = Symbol.for('alga.impact.inputSession');
function flushInputs() {
  const finish = process[inputSession];
  delete process[inputSession];
  try { return finish?.(); }
  catch (error) { console.warn('Impact tracing unavailable', error.message); }
}

export default {
  ...coverageV8,
  async startCoverage(options) {
    await coverageV8.startCoverage(options);
    if (process.env.TEST_IMPACT_JOURNAL && options.isolate !== false) {
      try { process[inputSession] = traceSuite(repository); }
      catch (error) { console.warn('Impact tracing unavailable', error.message); }
    }
  },
  async takeCoverage(options) {
    const inputs = flushInputs();
    const coverage = await coverageV8.takeCoverage(options);
    if (inputs) coverage.impactInputs = inputs;
    return coverage;
  },
  async stopCoverage(options) {
    flushInputs();
    return coverageV8.stopCoverage(options);
  },
  async getProvider() {
    const provider = await coverageV8.getProvider();
    const initialize = provider.initialize.bind(provider);
    provider.initialize = (ctx) => {
      initialize(ctx);
      if (ctx.config.mergeReports) return;
      if (process.env.TEST_IMPACT_JOURNAL) {
        try {
          recordImpact(provider, ctx.config.root, path.resolve(ctx.config.root, process.env.TEST_IMPACT_JOURNAL));
          // V8 normalizes the provider name to "v8". Keep the worker on
          // this module too so its start/take hooks see the same suite.
          provider.options.provider = 'custom';
          provider.options.customProviderModule = fileURLToPath(import.meta.url);
        }
        catch (error) { console.warn('Impact journal unavailable', error.message); }
      }
      // A shard measures what it loaded; its blob carries that map and nothing
      // else, so it renders no report of its own either.
      provider.getUntestedFiles = async () => [];
      provider.generateReports = async () => {};
    };
    provider.mergeReports = async (coverageMaps) => {
      const coverageMap = provider.createCoverageMap();
      for (const coverage of coverageMaps) coverageMap.merge(coverage);
      // A partial run reports loaded sources only. Do not turn files outside
      // the selected execution into thousands of zero-coverage observations.
      if (process.env.SERVER_UNIT_COVERAGE_SCOPE !== 'impact' && provider.options.include != null) {
        coverageMap.merge(await provider.getCoverageMapForUncoveredFiles(coverageMap.files()));
      }
      coverageMap.filter((filename) => existsSync(filename)
        && (!provider.options.excludeAfterRemap || provider.isIncluded(filename)));
      await provider.generateReports(coverageMap, true);
    };
    return provider;
  },
};
