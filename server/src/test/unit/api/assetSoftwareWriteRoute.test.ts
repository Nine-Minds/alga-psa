import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PUT /api/v1/assets/{id}/software — the full-replace write.
 *
 * Every malformed body is a 400 settled BEFORE the action runs (a bad item must
 * never leave the list half-applied, and no malformed value may reach the
 * database as a 500), the asset gate still decides the record, and the response
 * carries counts only, never the tenant-wide catalog number.
 */

const state = vi.hoisted(() => ({
  redactions: [] as string[],
  keyOnly: false,
  writes: [] as Array<{ assetId: string; items: unknown[] }>,
  result: null as unknown,
  installations: [] as Array<Record<string, unknown>>,
}));
const principal = vi.hoisted(() => ({
  user_id: 'asset-software-write-user',
  tenant: 'asset-software-write-tenant',
  user_type: 'internal',
}));

vi.mock('@alga-psa/authorization/subject', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/subject')>(),
  resolveAuthorizationSubject: (await import('../../../../test-utils/authorizationSubjectFixture')).resolveFixtureAuthorizationSubject,
}));

vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(async () => principal),
  runWithApiKeyUser: vi.fn(async (_user: unknown, fn: () => Promise<unknown>) => fn()),
  withAuth: (fn: any) => (...args: any[]) => fn(principal, { tenant: principal.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn(principal, { tenant: principal.tenant }, ...args),
}));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  authenticateApiKeyRequest: vi.fn(async (request: any) => {
    request.context = {
      user: principal,
      tenant: principal.tenant,
      userId: principal.user_id,
      apiKeyId: 'assigned-write-key',
    };
    return request;
  }),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => () => {
  const query = { where: () => query, select: async () => [] };
  return query;
}) }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@/lib/api/services/AssetService', () => ({
  AssetService: class {
    getAuthorizationRecord = vi.fn(async () => ({ id: 'write-asset', clientId: 'write-client' }));
  },
}));
vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: vi.fn(async ({ subject }: any) => ({
      allowed: true,
      redactedFields: !state.keyOnly || subject.apiKeyId === 'assigned-write-key' ? state.redactions : [],
    })),
  })),
}));
vi.mock('@alga-psa/assets/actions/softwareActions', () => ({
  getAssetSoftwareForApi: vi.fn(async () => state.installations),
  replaceAssetSoftware: vi.fn(async (assetId: string, items: unknown[]) => {
    state.writes.push({ assetId, items });
    return state.result ?? { installed: 2, uninstalled: 1, total_current: 3 };
  }),
}));

import * as software from '../../../app/api/v1/assets/[id]/software/route';

beforeEach(() => {
  state.redactions = [];
  state.keyOnly = false;
  state.writes = [];
  state.result = null;
  state.installations = [];
});

const put = (body: unknown, options?: { raw?: string }) => software.PUT(
  new Request('http://localhost/api/v1/assets/write-asset/software', {
    method: 'PUT',
    headers: { 'x-api-key': 'key-secret', 'content-type': 'application/json' },
    body: options?.raw ?? JSON.stringify(body),
  }),
  { params: Promise.resolve({ id: 'write-asset' }) },
);

describe('asset software PUT body validation', () => {
  it.each([
    ['a body that is not JSON at all', undefined, '{not json'],
    ['a body that is not an object', [{ name: 'Slack' }], undefined],
    ['a missing software array', {}, undefined],
    ['a software value that is not an array', { software: 'Slack' }, undefined],
    ['an item that is not an object', { software: ['Slack'] }, undefined],
    ['an item array instead of an object', { software: [['Slack']] }, undefined],
    ['a missing name', { software: [{ version: '1.0' }] }, undefined],
    ['a blank name', { software: [{ name: '   ' }] }, undefined],
    ['a name that normalizes to nothing', { software: [{ name: '???' }] }, undefined],
    ['an oversize name', { software: [{ name: 'x'.repeat(501) }] }, undefined],
    ['an oversize publisher', { software: [{ name: 'Slack', publisher: 'x'.repeat(256) }] }, undefined],
    ['an oversize version', { software: [{ name: 'Slack', version: 'x'.repeat(101) }] }, undefined],
    ['a non-string publisher', { software: [{ name: 'Slack', publisher: 7 }] }, undefined],
    ['a non-string version', { software: [{ name: 'Slack', version: 7 }] }, undefined],
    ['an impossible install date', { software: [{ name: 'Slack', install_date: '2026-02-30' }] }, undefined],
    ['a month out of range', { software: [{ name: 'Slack', install_date: '2026-13-01' }] }, undefined],
    ['a non-ISO install date', { software: [{ name: 'Slack', install_date: '15-10-2026' }] }, undefined],
    ['a timestamp instead of a calendar date', { software: [{ name: 'Slack', install_date: '2026-10-15T00:00:00Z' }] }, undefined],
    ['a non-string install date', { software: [{ name: 'Slack', install_date: 20261015 }] }, undefined],
    ['a negative size', { software: [{ name: 'Slack', size_bytes: -1 }] }, undefined],
    ['a fractional size', { software: [{ name: 'Slack', size_bytes: 1.5 }] }, undefined],
    ['a non-numeric size', { software: [{ name: 'Slack', size_bytes: '10' }] }, undefined],
  ])('rejects %s with 400 and writes nothing', async (_label, body, raw) => {
    const response = await put(body, raw ? { raw } : undefined);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.any(String) });
    expect(state.writes).toEqual([]);
  });

  it('rejects a payload above the item cap with 400', async () => {
    const response = await put({ software: Array.from({ length: 5001 }, (_, i) => ({ name: `App ${i}` })) });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('5000');
    expect(state.writes).toEqual([]);
  });

  it('accepts a payload at the item cap', async () => {
    const response = await put({ software: Array.from({ length: 5000 }, (_, i) => ({ name: `App ${i}` })) });
    expect(response.status).toBe(200);
    expect(state.writes[0].items).toHaveLength(5000);
  });

  it('accepts an empty array, which marks everything uninstalled', async () => {
    const response = await put({ software: [] });
    expect(response.status).toBe(200);
    expect(state.writes).toEqual([{ assetId: 'write-asset', items: [] }]);
  });

  it('accepts explicit nulls and keeps an omitted field out of the item', async () => {
    const response = await put({
      software: [
        { name: 'Slack', version: null, install_date: null, size_bytes: null, publisher: null },
        { name: 'Google Chrome' },
      ],
    });
    expect(response.status).toBe(200);
    expect(state.writes[0].items).toEqual([
      { name: 'Slack', publisher: null, version: null, install_date: null, size_bytes: null },
      { name: 'Google Chrome' },
    ]);
  });

  it('passes a valid install date and size through unchanged', async () => {
    await put({ software: [{ name: 'Slack', install_date: '2026-10-15', size_bytes: 4938 }] });
    expect(state.writes[0].items[0]).toEqual({ name: 'Slack', install_date: '2026-10-15', size_bytes: 4938 });
  });
});

describe('asset software PUT response and authorization', () => {
  it('returns the counts without the tenant-wide catalog number', async () => {
    const response = await put({ software: [{ name: 'Slack' }] });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual({ installed: 2, uninstalled: 1, total_current: 3 });
    expect(JSON.stringify(body)).not.toContain('catalogCreated');
    expect(body._links.self.href).toBe('/api/v1/assets/write-asset/software');
  });

  it('answers 503 while the installation switch is still pending', async () => {
    state.result = {
      actionError: 'Software changes are paused until an administrator finishes the upgrade.',
      messageKey: 'msp/assets:errors.asset.softwareChangesPaused',
    };
    const response = await put({ software: [{ name: 'Example Runtime' }] });
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).toContain('until an administrator finishes the upgrade');
  });

  it('maps a permission error to 403', async () => {
    state.result = { permissionError: 'Permission denied: Cannot update assets' };
    const response = await put({ software: [] });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain('Permission denied');
  });

  it('maps a missing or unreadable asset to 404', async () => {
    state.result = { actionError: 'Asset not found. It may have been deleted. Please refresh and try again.' };
    const response = await put({ software: [] });
    expect(response.status).toBe(404);
  });

  /**
   * withAuth rewrites a keyed message into the caller's locale, so the German
   * sentence for a missing asset has to answer 404 like the English one.
   */
  it('still maps a localized missing-asset error to 404', async () => {
    state.result = {
      actionError: 'Asset nicht gefunden. Es wurde möglicherweise gelöscht. Bitte aktualisieren Sie die Seite.',
      messageKey: 'msp/assets:errors.asset.notFoundRefresh',
    };
    const response = await put({ software: [] });
    expect(response.status).toBe(404);
  });

  it('suppresses the asset before the write when the key-scoped rule hides it', async () => {
    state.keyOnly = true;
    state.redactions = ['assets'];
    const response = await put({ software: [{ name: 'Slack' }] });
    expect(response.status).toBe(404);
    expect(state.writes).toEqual([]);
  });

  it('does not echo counts a reader may not derive from install state', async () => {
    state.keyOnly = true;
    state.redactions = ['asset_software.is_current'];
    const response = await put({ software: [{ name: 'Slack' }] });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ installed: null, uninstalled: null, total_current: null });
  });
});

it('paginates same-title installation IDs independently and preserves targeting fields in PUT', async () => {
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  state.installations = [
    { software_id: 'title-id', install_id: second, name: 'Compiler', version: '2', is_current: true },
    { software_id: 'title-id', install_id: first, name: 'Compiler', version: '1', is_current: true },
  ];
  for (const [page, id] of [[1, first], [2, second]]) {
    const response = await software.GET(new Request(
      `http://localhost/api/v1/assets/write-asset/software?limit=1&page=${page}`,
      { headers: { 'x-api-key': 'key-secret' } },
    ), { params: Promise.resolve({ id: 'write-asset' }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: [{ install_id: id }], pagination: { total: 2 } });
  }
  const items = [{ install_id: first, name: 'Compiler', version: null, architecture: 'x64', install_path: '/opt/compiler' }];
  expect((await put({ software: items })).status).toBe(200);
  expect(state.writes[0].items).toEqual(items);
  expect((await put({ software: [{ name: 'Compiler', install_id: 'bad-id' }] })).status).toBe(400);
});
