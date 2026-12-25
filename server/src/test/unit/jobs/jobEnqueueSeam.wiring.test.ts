import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * enqueueImmediateJob is the seam feature packages use to schedule work without
 * importing @alga-psa/jobs. Two ways it silently stops working:
 *
 * 1. The registered enqueuer lands on the legacy pg-boss JobScheduler. On EE the
 *    runner is Temporal and nothing ever calls boss.work(), so the job row is
 *    created, the pg-boss row stays `created` forever, and the user watches a
 *    spinner that never settles.
 * 2. A caller adds a job name the Temporal worker does not know about. The
 *    workflow starts and fails with "No handler registered for job type".
 *
 * Both are EE-only and invisible to typecheck, so assert them on the sources.
 */

// Tests run with cwd=server; the wired sources span server/, packages/, and ee/.
const repoRoot = path.resolve(process.cwd(), '..');
const read = (relativePath: string): string =>
  readFileSync(path.resolve(repoRoot, relativePath), 'utf8');

const initializeAppSource = read('server/src/lib/initializeApp.ts');
const jobActivitiesSource = read('ee/temporal-workflows/src/activities/job-activities.ts');

function enqueuerBody(source: string): string {
  const start = source.indexOf('registerJobEnqueuer(');
  expect(start, 'registerJobEnqueuer is missing from initializeApp').toBeGreaterThan(-1);
  const end = source.indexOf('});', start);
  expect(end, 'could not find the end of the enqueuer').toBeGreaterThan(start);
  return source.slice(start, end);
}

/** Every `export const NAME = 'literal'` under packages/, so a job name a caller
 * imports from a sibling module still resolves. Without this the scanners only
 * saw same-file literals and passed blind over any name kept in its own module. */
function exportedLiterals(): Map<string, string> {
  const literals = new Map<string, string>();
  const stack = [path.join(repoRoot, 'packages')];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', '.next', 'tests'].includes(entry.name)) stack.push(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        for (const m of readFileSync(full, 'utf8').matchAll(
          /export\s+const\s+([A-Z0-9_]+)\s*=\s*'([^']+)'/g,
        )) {
          literals.set(m[1], m[2]);
        }
      }
    }
  }
  return literals;
}

/** Job names passed to enqueueImmediateJob, resolving const literals. */
function enqueuedJobNames(): string[] {
  const names: string[] = [];
  const exported = exportedLiterals();
  const stack = [path.join(repoRoot, 'packages')];

  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', '.next', 'tests'].includes(entry.name)) stack.push(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8');
        if (!text.includes('enqueueImmediateJob(')) continue;

        const literals = new Map(exported);
        for (const m of text.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*'([^']+)'/g)) {
          literals.set(m[1], m[2]);
        }
        for (const m of text.matchAll(/enqueueImmediateJob\(\s*'([^']+)'/g)) names.push(m[1]);
        for (const m of text.matchAll(/enqueueImmediateJob\(\s*([A-Z0-9_]+)\s*,/g)) {
          const value = literals.get(m[1]);
          if (value) names.push(value);
        }
      }
    }
  }
  return [...new Set(names)];
}

/** Job names passed through the future-dated scheduling seam. */
function scheduledJobNames(): string[] {
  const names: string[] = [];
  const exported = exportedLiterals();
  const stack = [path.join(repoRoot, 'packages')];

  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', '.next', 'tests'].includes(entry.name)) stack.push(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8');
        if (!text.includes('scheduleBackgroundJobAt(')) continue;

        const literals = new Map(exported);
        for (const m of text.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*'([^']+)'/g)) {
          literals.set(m[1], m[2]);
        }
        for (const m of text.matchAll(/scheduleBackgroundJobAt\(\s*'([^']+)'/g)) names.push(m[1]);
        for (const m of text.matchAll(/scheduleBackgroundJobAt\(\s*([A-Z0-9_]+)\s*,/g)) {
          const value = literals.get(m[1]);
          if (value) names.push(value);
        }
      }
    }
  }
  return [...new Set(names)];
}

/** Job names the Temporal worker can execute, run in-worker or forwarded. */
function workerHandledJobNames(source: string): string[] {
  const literals = new Map<string, string>();
  for (const m of source.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*'([^']+)'/g)) {
    literals.set(m[1], m[2]);
  }
  // Job names imported from @alga-psa/jobs and @alga-psa/workflows: resolve the
  // identifiers back to their exported literals.
  const stack = [
    path.join(repoRoot, 'packages/jobs/src'),
    path.join(repoRoot, 'ee/packages/workflows/src'),
  ];
  while (stack.length) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist'].includes(entry.name)) stack.push(full);
      } else if (/\.tsx?$/.test(entry.name)) {
        for (const c of readFileSync(full, 'utf8').matchAll(
          /export\s+const\s+([A-Z0-9_]+)\s*=\s*'([^']+)'/g,
        )) {
          literals.set(c[1], c[2]);
        }
      }
    }
  }

  const handled: string[] = [];
  for (const m of source.matchAll(/registerJobHandlerForActivities\(\s*'([^']+)'/g)) {
    handled.push(m[1]);
  }
  for (const m of source.matchAll(/registerJobHandlerForActivities\(\s*([A-Za-z0-9_]+)\s*,/g)) {
    const value = literals.get(m[1]);
    if (value) handled.push(value);
  }
  // Forwarded jobs are registered through the shared helper so the worker can
  // apply forwarded execution semantics consistently. Treat those registrations
  // as real worker handlers too.
  for (const m of source.matchAll(/registerForwardedJobHandler\(\s*([A-Za-z0-9_]+|'([^']+)')/g)) {
    const value = m[2] ?? literals.get(m[1]);
    if (value) handled.push(value);
  }
  return [...new Set(handled)];
}

describe('job enqueue seam wiring', () => {
  it('enqueues through the job runner, not the pg-boss-only scheduler', () => {
    const body = enqueuerBody(initializeAppSource);
    expect(body).toContain('await initializeJobRunner()');
    expect(body).toContain('runner.scheduleJob(');
    // JobService.createAndScheduleJob always sends via pg-boss, which has no
    // consumer on EE.
    expect(body).not.toContain('createAndScheduleJob');
  });

  it('refuses a job while a full import holds the tenant, before the runner skips it and reports success', () => {
    const body = enqueuerBody(initializeAppSource);
    const refusal = body.indexOf('throw new TenantImportActiveError()');
    expect(body).toContain('await isHeldForTenantImport(');
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(body.indexOf('runner.scheduleJob('));
  });

  it('every enqueued job name has a Temporal worker registration', () => {
    const enqueued = enqueuedJobNames();
    const handled = workerHandledJobNames(jobActivitiesSource);

    // Guards the scanners themselves against silently matching nothing.
    expect(enqueued).toContain('kb-article-import');
    expect(handled.length).toBeGreaterThan(5);

    const missing = enqueued.filter((name) => !handled.includes(name));
    expect(
      missing,
      missing.length === 0
        ? ''
        : `${missing.join(', ')} — enqueued via enqueueImmediateJob but not registered in ` +
          'ee/temporal-workflows/src/activities/job-activities.ts. On EE the workflow starts ' +
          'and fails with "No handler registered for job type".',
    ).toEqual([]);
  });

  it('every future-dated job name has a Temporal worker registration', () => {
    const scheduled = scheduledJobNames();
    const handled = workerHandledJobNames(jobActivitiesSource);

    // Guards the scanner and the scheduled-comment regression that motivated it.
    expect(scheduled).toContain('publish-scheduled-comment');

    const missing = scheduled.filter((name) => !handled.includes(name));
    expect(
      missing,
      missing.length === 0
        ? ''
        : `${missing.join(', ')} — enqueued through the future-dated job seam but not registered in ` +
          'ee/temporal-workflows/src/activities/job-activities.ts. On EE the delayed workflow starts ' +
          'and fails with "No handler registered for job type".',
    ).toEqual([]);
  });
});

it('exports jobEnqueue at the source path used by Next and the compiled worker path', () => {
  const manifest = JSON.parse(read('packages/core/package.json'));
  expect(manifest.exports['./jobEnqueue']).toEqual({
    import: './dist/lib/jobEnqueue.js', types: './src/lib/jobEnqueue.ts',
  });
  expect(existsSync(path.join(repoRoot, 'packages/core', manifest.exports['./jobEnqueue'].types))).toBe(true);
  const config = read('server/next.config.mjs');
  expect(config).toContain('...coreSourceAliases');
  expect(config).toContain('...coreWebpackAliases');
});
