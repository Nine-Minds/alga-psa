import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { tenantDb } from '@alga-psa/db';

// The route authenticates a real API key against this file's disposable database.
const testDb = vi.hoisted(() => {
  process.env.DB_NAME_SERVER = 'ext_bundles_duplicate_test';
  return process.env.DB_NAME_SERVER;
});

vi.mock('server/src/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: vi.fn(async () => undefined) }));
vi.mock('@/lib/productAccess', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getTenantProduct: vi.fn(async () => 'psa'),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: vi.fn(async () => undefined) }));

import { boot, teardown, harness, createHuman, sha256 } from './helpers/spHarness';
import * as publication from '@ee/lib/extensions/bundles/publication';
import { DUPLICATE_EXTENSION_VERSION_CODE, DuplicateExtensionVersionError } from '@ee/lib/extensions/registry-v2';
import { POST } from '@ee/app/api/ext-bundles/finalize/route';

const apiKey = crypto.randomBytes(32).toString('hex');

beforeAll(async () => {
  await boot(testDb);
  const { db, tenant } = harness();
  await tenantDb(db, tenant).table('api_keys').insert({
    api_key: sha256(apiKey),
    user_id: await createHuman(),
    tenant,
    description: 'finalize duplicate test',
    active: true,
  });
}, 600_000);
afterAll(teardown);

describe('ext-bundles/finalize duplicate version response', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('T001: returns HTTP 409 and stable duplicate-version code when version already exists', async () => {
    vi.spyOn(publication, 'finalizeStagedBundle').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '1.2.3' })
    );

    const req = new Request('http://localhost/api/ext-bundles/finalize', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({ key: 'tenants/t/_staging/id/bundle.tar.zst' }),
    });

    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body?.success).toBe(false);
    expect(body?.error?.code).toBe(DUPLICATE_EXTENSION_VERSION_CODE);
  });

  it('T002: duplicate-version payload includes user-friendly message with conflicting version value', async () => {
    vi.spyOn(publication, 'finalizeStagedBundle').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '9.9.9' })
    );

    const req = new Request('http://localhost/api/ext-bundles/finalize', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({ key: 'tenants/t/_staging/id/bundle.tar.zst' }),
    });

    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(String(body?.error?.message ?? '')).toContain('9.9.9');
    expect(String(body?.error?.message ?? '')).toContain('already exists');
  });

  it('T008: HTTP route uses the same duplicate payload envelope shape as server action result mode', async () => {
    vi.spyOn(publication, 'finalizeStagedBundle').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '3.0.0' })
    );

    const req = new Request('http://localhost/api/ext-bundles/finalize', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({ key: 'tenants/t/_staging/id/bundle.tar.zst' }),
    });

    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      success: false,
      error: {
        message: 'Version "3.0.0" already exists for this extension. Publish a new version and try again.',
        code: DUPLICATE_EXTENSION_VERSION_CODE,
      },
    });
  });
});
