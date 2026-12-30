import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

/**
 * S3 (T007, S3 cases): the creation rule through `createDocumentFromCommittedFile`, against the real schema.
 * The REST case of T007 (F026) arrives with S9. Authorization, events and previews are stubbed: they are
 * not under test. The seat resolution, folder lookup, rule and both stored columns are real. The
 * co-managed capability is stubbed per tenant ('served' toggles `shared_it`).
 */
const state = vi.hoisted(() => ({ served: true, served_seat: false }));
vi.mock('@alga-psa/core/capability', async (orig) => ({
  ...(await orig<typeof import('@alga-psa/core/capability')>()),
  serves: vi.fn(async (capability: string) => ({ served: capability === 'co-managed-seat' ? state.served_seat : state.served })),
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ isDocumentAssociationCreateAllowed: vi.fn(async () => true) }));
vi.mock('@alga-psa/documents/lib/documentPermissions', async (orig) => ({
  ...(await orig<typeof import('@alga-psa/documents/lib/documentPermissions')>()),
  areDocumentUploadTargetsAuthorized: vi.fn(async () => true),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/documents/lib/documentPreviewJob', () => ({ scheduleDocumentPreviews: vi.fn() }));

describe('document audience at creation (integration)', () => {
  let knex: Knex;
  let tenant: string;
  let clientId: string;
  let staffUser: any;
  let seatUser: any;
  let portalUser: any;
  let arrangementId: string;
  const folderIds: string[] = [];
  const documentIds: string[] = [];
  const fileIds: string[] = [];
  const t = (table: string) => tenantDb(knex, tenant).table(table);
  let create: typeof import('@alga-psa/documents/lib/createDocumentFromCommittedFile').createDocumentFromCommittedFile;

  async function folder(audience: string, isClientVisible = audience === 'requester') {
    const folder_id = randomUUID();
    const folder_path = `/audience-test-${folder_id}`;
    await t('document_folders').insert({
      tenant, folder_id, folder_path, folder_name: folder_path.slice(1),
      entity_id: clientId, entity_type: 'client', audience, is_client_visible: isClientVisible,
    });
    folderIds.push(folder_id);
    return folder_path;
  }

  async function upload(user: any, extra: { folderPath?: string; audience?: any; productId?: string } = {}) {
    const type = await knex('shared_document_types').first('type_id');
    const file = { file_id: randomUUID(), storage_path: `audience-test/${randomUUID()}` };
    // The committed object is already recorded in external_files (documents.file_id references it).
    await t('external_files').insert({
      tenant, file_id: file.file_id, file_name: 'audience.txt', original_name: 'audience.txt',
      mime_type: 'text/plain', file_size: 1, storage_path: file.storage_path, uploaded_by_id: user.user_id,
    });
    fileIds.push(file.file_id);
    // Production callers run inside the tenant context that DocumentAssociation resolves.
    const result = await runWithTenant(tenant, () => create({
      user, tenant, knex,
      file,
      name: 'audience.txt', mimeType: 'text/plain', size: 1,
      documentType: { typeId: type.type_id, isShared: true },
      options: { clientId, ...(extra.productId ? { productId: extra.productId } : {}), ...(extra.folderPath ? { folder_path: extra.folderPath } : {}) },
      ...(extra.audience ? { audience: extra.audience } : {}),
    }));
    if ('success' in result && result.success) {
      documentIds.push(result.document.document_id);
      const row = await t('documents').where({ document_id: result.document.document_id }).first('audience', 'is_client_visible');
      return { result, row };
    }
    return { result, row: undefined };
  }

  beforeAll(async () => {
    knex = await createTestDbConnection();
    ({ createDocumentFromCommittedFile: create } = await import('@alga-psa/documents/lib/createDocumentFromCommittedFile'));
    const found = await tenantDb(knex, '__test_discovery__').unscoped('clients as c', 'test discovery')
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_arrangements ar WHERE ar.tenant = c.tenant AND ar.client_id = c.client_id AND ar.state <> 'ended')`)
      .whereRaw(`(SELECT count(*) FROM users u WHERE u.tenant = c.tenant AND u.user_type = 'internal') >= 2`)
      .select('c.tenant', 'c.client_id').first() as { tenant: string; client_id: string } | undefined;
    if (!found) throw new Error('fixture: need a tenant with a client and two internal users');
    tenant = found.tenant; clientId = found.client_id;
    const users = await t('users').where({ user_type: 'internal' })
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_assignments sa WHERE sa.tenant = users.tenant AND sa.user_id = users.user_id AND sa.state <> 'revoked')`)
      .orderBy('user_id').limit(2);
    if (users.length < 2) throw new Error('fixture: two free internal users are required');
    [staffUser, seatUser] = users;
    portalUser = { ...staffUser, user_type: 'client', user_id: staffUser.user_id };

    arrangementId = randomUUID();
    await t('co_managed_seat_arrangements').insert({ tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active' });
    await knex.transaction(async trx => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: seatUser.user_id }, CO_MANAGED_SEAT_RESOLVER_ID);
      await tenantDb(trx, tenant).table('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: seatUser.user_id, state: 'active' });
    });
    // A loaded row carries `seat_reader` (database-maintained); the pre-assignment row says false, i.e. MSP staff.
    seatUser = await t('users').where({ user_id: seatUser.user_id }).first();
  });

  // Uploads with no folder_path auto-file into the client's first folder by path; folders left behind by an
  // earlier case would change where (and with which audience) a later case files, so each case cleans up.
  async function removeCreated() {
    if (documentIds.length) {
      await t('document_associations').whereIn('document_id', documentIds).delete();
      await t('documents').whereIn('document_id', documentIds).delete();
    }
    if (fileIds.length) await t('external_files').whereIn('file_id', fileIds).delete();
    if (folderIds.length) await t('document_folders').whereIn('folder_id', folderIds).delete();
    documentIds.length = 0; fileIds.length = 0; folderIds.length = 0;
  }

  afterEach(async () => {
    if (knex && tenant) await removeCreated();
  });

  afterAll(async () => {
    if (!knex) return;
    if (tenant) {
      await removeCreated();
      if (arrangementId) {
        await t('co_managed_seat_assignments').where({ arrangement_id: arrangementId }).delete();
        await t('authorization_resolver_subjects').where({ resolver_id: CO_MANAGED_SEAT_RESOLVER_ID, user_id: seatUser.user_id }).delete();
        await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).delete();
      }
    }
    await knex.destroy();
  });

  it('staff: organization_private by default, requester in a client-visible folder', async () => {
    state.served = true;
    expect((await upload(staffUser)).row).toMatchObject({ audience: 'organization_private', is_client_visible: false });
    expect((await upload(staffUser, { folderPath: await folder('requester') })).row).toMatchObject({ audience: 'requester', is_client_visible: true });
    expect((await upload(staffUser, { folderPath: await folder('organization_private') })).row).toMatchObject({ audience: 'organization_private', is_client_visible: false });
  });

  it('staff: a folder made client-visible by the visibility toggle alone (audience not yet updated) still gives requester', async () => {
    state.served = true;
    // Today's folder toggle writes only is_client_visible; uploads into such a folder stay client-visible, as before S3.
    expect((await upload(staffUser, { folderPath: await folder('organization_private', true) })).row).toMatchObject({ audience: 'requester', is_client_visible: true });
    expect((await upload(staffUser, { folderPath: await folder('requester', false) })).row).toMatchObject({ audience: 'organization_private', is_client_visible: false });
  });

  it('portal user: requester in both columns', async () => {
    expect((await upload(portalUser)).row).toMatchObject({ audience: 'requester', is_client_visible: true });
  });

  it('seat technician: shared_it by default, and an organization_private folder gives shared_it, never organization_private (T007)', async () => {
    state.served = true;
    expect((await upload(seatUser)).row).toMatchObject({ audience: 'shared_it', is_client_visible: false });
    expect((await upload(seatUser, { folderPath: await folder('organization_private') })).row).toMatchObject({ audience: 'shared_it', is_client_visible: false });
    expect((await upload(seatUser, { folderPath: await folder('requester') })).row).toMatchObject({ audience: 'requester', is_client_visible: true });
  });

  it('seat technician cannot choose organization_private explicitly (T007); nothing is stored', async () => {
    const before = await t('documents').where({ created_by: seatUser.user_id }).count('* as n').first();
    const { result } = await upload(seatUser, { audience: 'organization_private' });
    expect(result).toHaveProperty('permissionError', expect.stringContaining('(audience_not_allowed)'));
    const after = await t('documents').where({ created_by: seatUser.user_id }).count('* as n').first();
    expect(after?.n).toEqual(before?.n);
    expect((await upload(seatUser, { audience: 'requester' })).row).toMatchObject({ audience: 'requester', is_client_visible: true });
  });

  it('a seat in a tenant served only co-managed-seat stores shared_it', async () => {
    state.served = false; state.served_seat = true;
    expect((await upload(seatUser)).row).toMatchObject({ audience: 'shared_it', is_client_visible: false });
    state.served = true; state.served_seat = false;
  });

  it('shared_it is refused where neither co-managed capability is served (F025)', async () => {
    state.served = false; state.served_seat = false;
    // The refusal names its reason, so a caller can tell an unserved tenant from a choice the author may not make.
    expect((await upload(seatUser)).result).toHaveProperty('permissionError', expect.stringContaining('(shared_it_unavailable)'));
    expect((await upload(staffUser, { audience: 'shared_it' })).result).toHaveProperty('permissionError', expect.stringContaining('(shared_it_unavailable)'));
    expect((await upload(staffUser)).row).toMatchObject({ audience: 'organization_private', is_client_visible: false });
    state.served = true;
  });

  it('staff with an explicit shared_it choice stores shared_it where co-managed is served', async () => {
    state.served = true;
    expect((await upload(staffUser, { audience: 'shared_it' })).row).toMatchObject({ audience: 'shared_it', is_client_visible: false });
  });

  it('a client author with a productId is refused and writes nothing client-visible', async () => {
    const count = async () => Number((await t('documents').where({ created_by: portalUser.user_id, is_client_visible: true }).count('* as n').first() as any).n);
    const before = await count();
    const { result } = await upload(portalUser, { productId: randomUUID() });
    expect(result).toHaveProperty('permissionError');
    expect(await count()).toBe(before);
  });
});
