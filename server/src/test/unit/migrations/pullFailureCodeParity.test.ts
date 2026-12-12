/**
 * The pull failure vocabulary exists twice, on purpose, and must not drift.
 *
 * A puller raises `PullError` with a code from
 * `@alga-psa/migration-sources`; the job writes that code to
 * `migration_jobs.failure_code`, and the browser turns it into a sentence from
 * `@alga-psa/jobs/lib/migrations/migrationFailure`. The second list cannot
 * import the first: the puller package carries an HTTP client, and
 * `migrationFailure` is read by the browser bundle. So the lists are repeated —
 * and this test is what keeps the repetition honest. A code added on one side
 * only would otherwise reach a job row that the UI renders as nothing.
 */
import { describe, expect, it } from 'vitest';
import { PULL_FAILURE_CODES } from '@alga-psa/migration-sources';
import { MIGRATION_FAILURE_CODES } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { migrationFailureMessage } from '@/components/settings/migrations/migrationUi';

describe('pull failure codes', () => {
  it('is a subset of the migration failure vocabulary the job row holds', () => {
    const known = new Set<string>(MIGRATION_FAILURE_CODES);
    for (const code of PULL_FAILURE_CODES) {
      expect(known.has(code), `${code} is raised by a puller but is not a migration failure code`).toBe(true);
    }
    expect(PULL_FAILURE_CODES).toHaveLength(12);
  });

  it('has operator-facing copy for every one of them', () => {
    for (const code of PULL_FAILURE_CODES) {
      const rendered = migrationFailureMessage(code, (key, options) => `${key}|${options?.defaultValue ?? ''}`);
      expect(rendered, code).toMatch(/^importExport\.migration\.failures\./);
      // The two proxy codes must never read as a credential problem: the fix is
      // the deployment's, not the operator's (FR34f).
      const [, sentence] = rendered!.split('|');
      if (code.startsWith('pull_proxy_')) {
        expect(sentence.toLowerCase(), code).not.toMatch(/wrong credential|invalid credential/);
      }
    }
  });
});
