/** Who gets the bytes of a list or REST export: its owner while they may read the records, and nobody else. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, runExport, startExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any, user: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({ ...await importOriginal<any>(), getCurrentUser: async () => ref.user }));

import { registerRecordsExportType } from '@alga-psa/jobs/lib/migrations/recordsExport/registry';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { GET } from '../../../app/api/migrations/exports/[exportJobId]/download/route';
import { EXPORT_DOWNLOAD_HEADERS, serveExportArtifact } from '../../../lib/migrations/exportDownload';
import { getTenantExportDetails, listTenantExports } from '../../../lib/migrations/tenantExportActions';

const letters = (source: string, origin: 'list' | 'api'): RecordsExportDefinition => ({
  source, origin, resource: 'contact', formats: ['csv'],
  parseParams: () => ({}), fileName: () => source,
  open: async () => ({ columns: [{ key: 'letter', header: 'Letter' }], rows: (async function* () { yield [{ letter: 'a' }, { letter: 'b' }]; })() }),
});

describe('downloading a records export', () => {
  let db: Knex;
  let tenant: string;
  let owner: string;
  let administrator: string;
  let role: string;
  let storage: ReturnType<typeof temporaryStorage>;
  const as = (userId: string) => { ref.user = { user_id: userId, tenant, user_type: 'internal', roles: [] }; };
  const download = (exportJobId: string, artifact = 'records_csv') => GET(
    new Request(`https://psa.example/api/migrations/exports/${exportJobId}/download?artifact=${artifact}`, { headers: { 'sec-fetch-site': 'same-origin' } }),
    { params: Promise.resolve({ exportJobId }) },
  );
  const viaApi = (exportJobId: string, apiKeyId: string) => serveExportArtifact({
    viewer: { user: { user_id: owner, tenant, user_type: 'internal', roles: [] } as any, apiKeyId },
    exportJobId, kind: 'records_csv', request: new Request('https://psa.example/'),
    failure: (status, error) => Response.json({ error }, { status, headers: EXPORT_DOWNLOAD_HEADERS }),
  });
  const run = (source = 'test_letters', input: object = {}) => runExport(db, storage.basePath, { tenant, userId: owner, source, ...input });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    storage = temporaryStorage();
    Object.assign(ref, { knex: db, provider: storage.provider });
    captureExports();
    for (const definition of [letters('test_letters', 'list'), letters('test_api_letters', 'api')]) registerRecordsExportType(definition);
    tenant = await createTenant(db, 'Export download');
    ref.tenant = tenant;
    [owner, administrator] = [await createUser(db, tenant), await createUser(db, tenant)];
    role = await grantUserPermissions(db, tenant, owner, [{ resource: 'contact', action: 'read' }]);
    await grantUserPermissions(db, tenant, administrator, [
      { resource: 'contact', action: 'read' }, { resource: 'import_export', action: 'read' }, { resource: 'import_export', action: 'manage' },
    ]);
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });
  beforeEach(() => db('tenant_export_jobs').where({ tenant }).whereIn('state', ['queued', 'running']).update({ state: 'cancelled' }));

  it('gives the owner the file and records the download, without import_export permission', async () => {
    const { exportJobId } = await run();
    as(owner);
    const response = await download(exportJobId);
    expect([response.status, await response.text()]).toEqual([200, 'Letter\na\nb']);
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="test_letters.csv"');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await db('tenant_export_downloads').where({ tenant, export_job_id: exportJobId }))
      .toEqual([expect.objectContaining({ user_id: owner, artifact_kind: 'records_csv' })]);

    // The history names it to an administrator, who still does not get the file.
    as(administrator);
    const { exports, active, viewerId } = await listTenantExports();
    expect(exports.find((entry) => entry.exportJobId === exportJobId)).toMatchObject({ exportKind: 'test_letters', requestedBy: owner, origin: 'list' });
    expect(JSON.stringify(exports)).not.toContain('sessionId');
    expect([active, viewerId]).toEqual([null, administrator]);
    expect((await getTenantExportDetails(exportJobId)).downloads).toHaveLength(1);
    expect((await download(exportJobId)).status).toBe(403);
    expect((await download(exportJobId, 'csv')).status).toBe(404);
  });

  it('refuses the owner who lost the right to read, a file that expired and one that is not ready', async () => {
    const { exportJobId } = await run();
    as(owner);
    await revokeTestRole(db, tenant, role);
    expect((await download(exportJobId)).status).toBe(403);
    role = await grantUserPermissions(db, tenant, owner, [{ resource: 'contact', action: 'read' }]);
    expect((await download(exportJobId)).status).toBe(200);
    await db('tenant_export_jobs').where({ tenant, export_job_id: exportJobId }).update({ expires_at: new Date(Date.now() - 1000) });
    expect((await download(exportJobId)).status).toBe(410);
    expect((await download(await startExport(db, { tenant, userId: owner, source: 'test_letters' }))).status).toBe(409);
    expect((await download(randomUUID())).status).toBe(404);
  });

  it('gives an API export only to the key that started it, while the key is active', async () => {
    const [key, other] = await Promise.all([1, 2].map(async () => {
      const [row] = await db('api_keys').insert({ tenant, user_id: owner, api_key: randomUUID(), active: true }).returning('api_key_id');
      return row.api_key_id as string;
    }));
    const { exportJobId } = await run('test_api_letters', { origin: 'api', apiKeyId: key });
    expect((await viaApi(exportJobId, key)).status).toBe(200);
    expect((await viaApi(exportJobId, other)).status).toBe(403);
    as(owner);
    expect((await download(exportJobId)).status).toBe(403);
    await db('api_keys').where({ tenant, api_key_id: key }).update({ active: false });
    expect((await run('test_api_letters', { origin: 'api', apiKeyId: key })).record).toMatchObject({ state: 'failed', errorCode: 'PERMISSION_DENIED' });
  });
});
