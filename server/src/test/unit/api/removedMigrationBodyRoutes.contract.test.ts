import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard for the two migration endpoints that carried source bytes in a single
 * request body. They were removed when uploads moved to chunked upload sessions
 * and conversion moved to the `migration_prepare` job: a six-file ConnectWise
 * set posted to one of them is what blocked a web pod in production.
 *
 * The route files are gone, but `docs/openapi/route-inventory.json` kept
 * advertising them, and the inventory is what
 * `server/src/lib/api/openapi/backfill.ts` turns into placeholder paths in the
 * three published `sdk/docs/openapi` specs — so an SDK consumer was still told
 * to POST to endpoints that now 404. Keep the inventory and the specs honest
 * about both the removal and the endpoint that replaced them.
 */
const REMOVED_PATHS = ['/api/migrations/spreadsheet', '/api/migrations/upload'];
const REPLACEMENT_PATH = '/api/migrations/jobs';
const repoRoot = path.resolve(__dirname, '../../../../..');

const GENERATED_ARTIFACTS = [
  'docs/openapi/route-inventory.json',
  'docs/openapi/route-inventory.csv',
  'docs/openapi/schema-coverage.json',
  'sdk/docs/openapi/alga-openapi.json',
  'sdk/docs/openapi/alga-openapi.ce.json',
  'sdk/docs/openapi/alga-openapi.ee.json',
];

const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf-8');

describe('removed body-carrying migration routes', () => {
  it.each(REMOVED_PATHS)('has no route handler for %s', (removed) => {
    expect(fs.existsSync(path.join(repoRoot, 'server/src/app', removed, 'route.ts'))).toBe(false);
  });

  it.each(GENERATED_ARTIFACTS)('%s advertises neither of them', (artifact) => {
    const content = read(artifact);
    for (const removed of REMOVED_PATHS) expect(content).not.toContain(removed);
  });

  it.each(GENERATED_ARTIFACTS)('%s lists the job-creation endpoint that replaced them', (artifact) => {
    expect(read(artifact)).toContain(REPLACEMENT_PATH);
  });
});
