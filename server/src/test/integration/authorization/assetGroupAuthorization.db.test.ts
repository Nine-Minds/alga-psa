import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const holder = vi.hoisted(() => ({ knex: undefined as unknown as Knex, tenant: '', userId: '' }));
const apiAccess = vi.hoisted(() => ({ permissions: new Set<string>(), principalUserId: '', principalPermissions: new Set<string>(), apiKeyId: '' }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn({ user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' }, { tenant: holder.tenant }, ...args),
    hasPermission: async () => true,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  withTransaction: (db: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(callback),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async () => undefined) }));
vi.mock('../../../../../server/src/lib/api/utils/requestContext', () => ({
  requireRequestContext: () => ({
    tenant: holder.tenant,
    userId: holder.userId,
    user: { user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' },
    viaPrincipalUserId: apiAccess.principalUserId || undefined,
    apiKeyId: apiAccess.apiKeyId || undefined,
  }),
}));
vi.mock('../../../../../server/src/lib/auth/rbac', () => ({
  hasPermission: async (user: { user_id: string }, resource: string, action: string) =>
    (user.user_id === apiAccess.principalUserId ? apiAccess.principalPermissions : apiAccess.permissions).has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/users/actions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findUserByIdForApi: async (userId: string) => ({ user_id: userId, tenant: holder.tenant, user_type: 'internal' }),
}));
vi.mock('../../../../../server/src/lib/db/db', () => ({ getConnection: async () => holder.knex }));

import {
  addAssetsToGroup,
  addAssetGroupUser,
  removeAssetGroupUser,
  createAssetGroup,
  deleteAssetGroup,
  getAssetGroup,
  removeAssetFromGroup,
  setAssetGroupOwner,
  updateAssetGroup,
  getAssetTicketContactOptions,
} from '../../../../../packages/assets/src/actions/assetGroupActions';
import { createAssetReadContext, isAssetActionAllowed, resolveAssetAuthorizationRecords } from '../../../../../packages/assets/src/lib/assetReadAuthorization';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { createTestApiKey } from '../../e2e/utils/apiTestHelpers';
import { wireLocalTestDbEnv } from '../../../../../server/test-utils/dbConfig';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { tenantDb } from '@alga-psa/db';
import { NextRequest } from 'next/server';
import { ApiAssetGroupController } from '../../../../../server/src/lib/api/controllers/ApiAssetGroupController';
import {
  addAssetsToGroupRows,
  addGroupUser,
  createGroup,
  setGroupOwner,
  updateGroupRow,
} from '../../../../../packages/assets/src/lib/assetGroups';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { resolveAssetTicketContactOptions } from '@alga-psa/shared/models/assetTicketContactModel';
import { isAssetGroupOperationAllowed, withAuthorizedAssetGroup } from '../../../../../packages/assets/src/lib/assetGroupAuthorization';

const database = (tenant = holder.tenant) => tenantDb(holder.knex, tenant);

describe('asset group mutation authorization', () => {
  let clientId: string;
  let excludedClientId: string;
  let teamId: string;
  let locationId: string;
  let oldOwnerId: string;
  let newOwnerId: string;

  async function createAsset(name: string, assetClientId = clientId): Promise<string> {
    const assetId = randomUUID();
    await insertTestAssets(holder.knex, {
      tenant: holder.tenant,
      asset_id: assetId,
      asset_type: 'unknown',
      client_id: assetClientId,
      asset_tag: `AG-${assetId.slice(0, 8)}`,
      name,
      serial_number: `S-${assetId.slice(0, 8)}`,
      status: 'active',
      location: 'Original location',
      location_id: null,
      contact_name_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return assetId;
  }

  async function assignAssetToTeam(assetId: string): Promise<void> {
    await database().table('asset_associations').insert({
      tenant: holder.tenant,
      asset_id: assetId,
      entity_type: 'team',
      entity_id: teamId,
      created_by: holder.userId,
    });
  }

  const snapshotGroupState = () => Promise.all([
    database().table('asset_groups').orderBy('group_id'),
    database().table('asset_group_members').orderBy(['group_id', 'asset_id']),
    database().table('asset_group_contacts').orderBy(['group_id', 'contact_name_id']),
    database().table('contacts').orderBy('contact_name_id'),
    database().table('asset_assignments').orderBy('assignment_id'),
    database().table('assets').orderBy('asset_id'),
    database().table('client_locations').orderBy('location_id'),
    database().table('asset_history').orderBy('history_id'),
  ]);

  async function createPolicy(): Promise<void> {
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await database().table('authorization_bundles').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      bundle_key: `asset-group-${bundleId.slice(0, 8)}`,
      name: 'Asset Group Restricted Operator',
      is_system: false,
      status: 'active',
    });
    await database().table('authorization_bundle_revisions').insert({
      tenant: holder.tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await database().table('authorization_bundles').where({ bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await database().table('authorization_bundle_rules').insert([
      {
        tenant: holder.tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'read',
        template_key: 'selected_clients',
        effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [clientId] }),
        position: 0,
      },
      {
        tenant: holder.tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'update',
        template_key: 'same_team',
        effect: 'narrow',
        config: '{}',
        position: 1,
      },
    ]);
    await database().table('authorization_bundle_assignments').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: holder.userId,
      status: 'active',
    });
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    holder.knex = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection(), pool: { min: 1, max: 4 } });
    holder.tenant = await createInventoryTestTenant(holder.knex);
    holder.userId = randomUUID();
    await database().table('users').insert({
      tenant: holder.tenant,
      user_id: holder.userId,
      username: `asset-group-${holder.userId}`,
      email: `${holder.userId}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      first_name: 'Restricted',
      last_name: 'Operator',
    });
    clientId = (await database().table('clients').first('client_id')).client_id;
    excludedClientId = randomUUID();
    await database().table('clients').insert({
      tenant: holder.tenant,
      client_id: excludedClientId,
      client_name: 'Outside the operator client scope',
    });
    teamId = randomUUID();
    await database().table('teams').insert({ tenant: holder.tenant, team_id: teamId, team_name: 'Asset team', manager_id: holder.userId });
    await database().table('team_members').insert({ tenant: holder.tenant, team_id: teamId, user_id: holder.userId });
    locationId = randomUUID();
    await database().table('client_locations').insert({
      tenant: holder.tenant,
      location_id: locationId,
      client_id: clientId,
      location_name: 'Authorized location',
      address_line1: '1 Main St',
      city: 'Boston',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });
    oldOwnerId = randomUUID();
    newOwnerId = randomUUID();
    await database().table('contacts').insert([oldOwnerId, newOwnerId].map((contactId) => ({
      tenant: holder.tenant,
      contact_name_id: contactId,
      client_id: clientId,
      full_name: `Contact ${contactId.slice(0, 6)}`,
      contact_kind: 'person',
      email: `${contactId}@example.invalid`,
    })));
    await createPolicy();
  }, 180_000);

  afterAll(async () => { await holder.knex?.destroy(); }, 180_000);

  it('denies empty-member mutations outside the group client scope', async () => {
    const before = await database().table('asset_groups').count('* as count').first();
    expect(await createAssetGroup({ clientId: excludedClientId, name: 'Denied empty group', kind: 'bundle', assetIds: [] }))
      .toHaveProperty('permissionError');
    expect(await database().table('asset_groups').count('* as count').first()).toEqual(before);

    const group = await holder.knex.transaction((trx) => createGroup(trx, holder.tenant, {
      clientId: excludedClientId, name: 'Existing excluded empty group', kind: 'shared_workspace',
    }));
    expect(await addAssetsToGroup(group.group_id, [])).toHaveProperty('permissionError');
    expect(await updateAssetGroup(group.group_id, { name: 'Must not change' })).toHaveProperty('permissionError');
    expect(await removeAssetFromGroup(group.group_id, randomUUID())).toHaveProperty('permissionError');
    expect(await deleteAssetGroup(group.group_id)).toHaveProperty('permissionError');
    expect(await database().table('asset_groups').where({ group_id: group.group_id }).first()).toMatchObject({
      group_id: group.group_id, client_id: excludedClientId, name: group.name, kind: group.kind,
    });
    expect(await database().table('asset_group_members').where({ group_id: group.group_id })).toHaveLength(0);
  });

  it('allows an empty member set as a no-op within the group client scope', async () => {
    const created = await createAssetGroup({ clientId, name: 'Authorized empty group', kind: 'bundle', assetIds: [] });
    expect(created).toMatchObject({ name: 'Authorized empty group' });
    const groupId = (created as { group_id: string }).group_id;
    const before = await database().table('asset_groups').where({ group_id: groupId }).first();
    const historyBefore = await database().table('asset_history').count('* as count').first();

    expect(await addAssetsToGroup(groupId, [])).toMatchObject({ group_id: groupId });
    expect(await database().table('asset_groups').where({ group_id: groupId }).first()).toEqual(before);
    expect(await database().table('asset_group_members').where({ group_id: groupId })).toHaveLength(0);
    expect(await database().table('asset_history').count('* as count').first()).toEqual(historyBefore);
  });

  it('denies a same-team member whose client matches the group but is outside the group client scope', async () => {
    const assetId = await createAsset('Matching client without scope', excludedClientId);
    await assignAssetToTeam(assetId);
    const context = await createAssetReadContext(holder.knex, holder.tenant, { user_id: holder.userId, user_type: 'internal' });
    const record = { asset_id: assetId, client_id: excludedClientId };
    const records = await resolveAssetAuthorizationRecords(holder.knex, holder.tenant, [record]);
    // The update rule alone allows the team, but mutations also need read visibility.
    expect(await context.authorizationKernel.authorizeResource({
      subject: context.subject,
      resource: { type: 'asset', action: 'update', id: assetId },
      record: records.get(assetId),
      requestCache: context.requestCache,
      knex: holder.knex,
    })).toHaveProperty('allowed', true);
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, context, record, 'update')).toBe(false);
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, context, record, 'read')).toBe(false);
    const group = await holder.knex.transaction((trx) => createGroup(trx, holder.tenant, {
      clientId: excludedClientId, name: 'Matching excluded client', kind: 'bundle',
    }));
    const before = await database().table('assets').where({ asset_id: assetId }).first();

    expect(await createAssetGroup({ clientId: excludedClientId, name: 'Denied matching client', kind: 'bundle', assetIds: [assetId] }))
      .toHaveProperty('permissionError');
    expect(await addAssetsToGroup(group.group_id, [assetId])).toHaveProperty('permissionError');
    expect(await database().table('asset_group_members').where({ asset_id: assetId })).toHaveLength(0);
    expect(await database().table('assets').where({ asset_id: assetId }).first()).toEqual(before);
  });

  it('allows membership when both the group client scope and member update rule authorize it', async () => {
    const assetId = await createAsset('Matching authorized client');
    await assignAssetToTeam(assetId);
    const created = await createAssetGroup({ clientId, name: 'Authorized matching client', kind: 'bundle' });
    expect(created).toMatchObject({ client_id: clientId });
    const groupId = (created as { group_id: string }).group_id;

    expect(await addAssetsToGroup(groupId, [assetId])).toMatchObject({ group_id: groupId });
    expect(await database().table('asset_group_members').where({ group_id: groupId, asset_id: assetId })).toHaveLength(1);
  });

  async function narrowUser(
    targetId: string, templateKey: 'same_team' | 'selected_clients', selectedClientIds: string[] = [], action = 'read',
    targetType: 'user' | 'api_key' = 'user',
  ) {
    const bundle = await createAuthorizationBundle(holder.knex, { tenant: holder.tenant, name: randomUUID(), actorUserId: holder.userId });
    await upsertBundleRule(holder.knex, {
      tenant: holder.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'asset', action, templateKey, config: { selectedClientIds }, actorUserId: holder.userId,
    });
    await publishBundleRevision(holder.knex, {
      tenant: holder.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: holder.userId,
    });
    await createBundleAssignment(holder.knex, {
      tenant: holder.tenant, bundleId: bundle.bundleId, targetType, targetId, actorUserId: holder.userId,
    });
    return async () => {
      await database().table('authorization_bundle_assignments').where({ bundle_id: bundle.bundleId }).del();
    };
  }

  it('T005 denies empty-group action writes when only client read scope allows access', async () => {
    const bundle = await createAssetGroup({ clientId, name: 'Empty owner fixture', kind: 'bundle' }) as { group_id: string };
    const workspace = await createAssetGroup({ clientId, name: 'Empty workspace fixture', kind: 'shared_workspace' }) as { group_id: string };
    const snapshot = async () => Promise.all([
      database().table('asset_groups').orderBy('group_id'),
      database().table('asset_group_members').orderBy(['group_id', 'asset_id']),
      database().table('asset_group_contacts').orderBy(['group_id', 'contact_name_id']),
      database().table('asset_history').orderBy('history_id'),
    ]);
    const before = await snapshot();
    const restore = await narrowUser(holder.userId, 'selected_clients', [excludedClientId], 'update');
    try {
      expect(await getAssetGroup(bundle.group_id)).toMatchObject({ group_id: bundle.group_id });
      for (const attempt of [
        () => createAssetGroup({ clientId, name: 'Denied empty group', kind: 'bundle' }),
        () => updateAssetGroup(bundle.group_id, { name: 'Denied name' }),
        () => deleteAssetGroup(bundle.group_id),
        () => setAssetGroupOwner(bundle.group_id, oldOwnerId),
        () => addAssetGroupUser(workspace.group_id, oldOwnerId),
        () => removeAssetGroupUser(workspace.group_id, oldOwnerId),
      ]) {
        expect(await attempt()).toHaveProperty('permissionError');
        expect(await snapshot()).toEqual(before);
      }
    } finally {
      await restore();
    }
  });

  it('T009 conceals inaccessible assets and mixed workspaces before resolving contacts', async () => {
    const outside = await createAsset('Hidden asset', excludedClientId);
    const allowed = await createAsset('Visible asset');
    const denied = await createAsset('Hidden workspace member');
    await assignAssetToTeam(allowed);
    const workspace = await holder.knex.transaction(async (trx) => {
      const group = await createGroup(trx, holder.tenant, { clientId, name: 'Mixed workspace', kind: 'shared_workspace' });
      await addAssetsToGroupRows(trx, holder.tenant, group.group_id, [allowed, denied]);
      await addGroupUser(trx, holder.tenant, group.group_id, oldOwnerId);
      return group;
    });
    expect(await getAssetTicketContactOptions(allowed)).toMatchObject({ preselect: oldOwnerId });
    const cleanup = await narrowUser(holder.userId, 'same_team');
    try {
      const absent = await getAssetTicketContactOptions(randomUUID());
      expect(absent).toEqual({ options: [], preselect: null });
      expect(await getAssetTicketContactOptions(outside)).toEqual(absent);
      expect(await getAssetTicketContactOptions(denied)).toEqual(absent);
      expect(await getAssetTicketContactOptions(allowed)).toEqual(absent);
      expect(await resolveAssetTicketContactOptions(holder.knex, holder.tenant, allowed))
        .toMatchObject([{ contact_name_id: oldOwnerId }]);
      await database().table('asset_group_members').where({ group_id: workspace.group_id, asset_id: denied }).delete();
      expect(await getAssetTicketContactOptions(allowed)).toMatchObject({ preselect: oldOwnerId });
    } finally {
      await cleanup();
    }
  });

  it('T007 applies the delegating principal’s record restrictions before every REST group operation', async () => {
    const controller = new ApiAssetGroupController();
    const root = 'http://localhost/api/v1/asset-groups';
    const request = (method: string, path = '', body?: object) => new NextRequest(`${root}${path}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const group = await holder.knex.transaction((trx) => createGroup(trx, holder.tenant, {
      clientId, name: 'Delegated visibility fixture', kind: 'shared_workspace',
    }));
    const asset = await createAsset('Delegation fixture member');
    await assignAssetToTeam(asset);
    const existingMember = await createAsset('Delegated workspace member');
    await assignAssetToTeam(existingMember);
    const workspace = await holder.knex.transaction(async (trx) => {
      const created = await createGroup(trx, holder.tenant, {
        clientId, name: 'Delegated member removal fixture', kind: 'shared_workspace',
      });
      await addAssetsToGroupRows(trx, holder.tenant, created.group_id, [existingMember]);
      return created;
    });
    const workspaceId = workspace.group_id;
    const workspaceMembership = () => database().table('asset_group_members')
      .where({ group_id: workspaceId, asset_id: existingMember }).first();
    const removeMember = (id: string) => controller.removeMember(
      request('DELETE', `/${id}/members?asset_id=${existingMember}`), { id },
    );
    const bundleAssets = [await createAsset('Delegated bundle device'), await createAsset('Delegated bundle accessory')];
    for (const assetId of bundleAssets) await assignAssetToTeam(assetId);
    const bundle = await holder.knex.transaction(async (trx) => {
      const created = await createGroup(trx, holder.tenant, { clientId, name: 'Delegated owner fixture', kind: 'bundle', locationId });
      await addAssetsToGroupRows(trx, holder.tenant, created.group_id, bundleAssets);
      await setGroupOwner(trx, holder.tenant, created.group_id, oldOwnerId);
      return created;
    });
    const bundleId = bundle.group_id;
    const replaceOwner = (id: string) => controller.addContact(
      request('POST', `/${id}/contacts`, { role: 'owner', contact_name_id: newOwnerId }), { id },
    );
    const removeOwner = (id: string) => controller.removeContact(
      request('DELETE', `/${id}/contacts?contact_name_id=${oldOwnerId}`), { id },
    );
    const expectOwner = async (ownerId: string | null) => {
      const contacts = await database().table('asset_group_contacts').where({ group_id: bundleId });
      expect(contacts).toEqual(ownerId ? [expect.objectContaining({ role: 'owner', contact_name_id: ownerId })] : []);
      expect(await database().table('assets').whereIn('asset_id', bundleAssets).pluck('contact_name_id'))
        .toEqual(bundleAssets.map(() => ownerId));
      const active = await database().table('asset_assignments').whereIn('asset_id', bundleAssets)
        .whereNull('unassigned_at').select('asset_id', 'contact_name_id').orderBy('asset_id');
      expect(active).toEqual(ownerId
        ? [...bundleAssets].sort().map((asset_id) => ({ asset_id, contact_name_id: ownerId }))
        : []);
    };
    await expectOwner(oldOwnerId);
    // The effective user's published client and team rules independently allow both mutations.
    const effectiveUser = { user_id: holder.userId, user_type: 'internal' } as const;
    expect(await isAssetGroupOperationAllowed(holder.knex, holder.tenant, effectiveUser,
      { action: 'update', groupId: bundleId })).toBe(true);
    expect(await workspaceMembership()).toBeDefined();
    expect(await isAssetGroupOperationAllowed(holder.knex, holder.tenant, effectiveUser, {
      action: 'update', groupId: workspaceId, assetIds: [existingMember], requireExistingMembers: true,
    })).toBe(true);
    const id = group.group_id;
    apiAccess.principalUserId = randomUUID();
    const principalId = apiAccess.principalUserId;
    apiAccess.permissions = new Set(['asset:read', 'asset:create', 'asset:update', 'asset:delete']);
    apiAccess.principalPermissions = new Set(apiAccess.permissions);
    let clearPolicy: (() => Promise<void>) | undefined;
    try {
      await database().table('users').insert({
        tenant: holder.tenant, user_id: principalId, user_type: 'internal', is_inactive: false,
        username: principalId, email: `${principalId}@example.invalid`, hashed_password: 'unused',
      });
      clearPolicy = await narrowUser(principalId, 'selected_clients', [excludedClientId]);
      const missing = await controller.getById(request('GET'), { id: randomUUID() });
      const missingBody = await missing.text();
      const before = await snapshotGroupState();
      const list = await controller.list(request('GET', `?client_id=${clientId}`));
      expect((await list.json()).data).toEqual([]);
      for (const invoke of [
        () => controller.getById(request('GET'), { id }),
        () => controller.create(request('POST', '', { client_id: clientId, name: 'Denied group', kind: 'bundle' })),
        () => controller.update(request('PUT', `/${id}`, { name: 'Denied group' }), { id }),
        () => controller.delete(request('DELETE', `/${id}`), { id }),
        () => controller.addMembers(request('POST', `/${id}/members`, { asset_ids: [asset] }), { id }),
        () => controller.addContact(request('POST', `/${id}/contacts`, { role: 'user', contact_name_id: oldOwnerId }), { id }),
        () => controller.removeContact(request('DELETE', `/${id}/contacts?contact_name_id=${oldOwnerId}`), { id }),
      ]) {
        const response = await invoke();
        expect(response.status).toBe(404);
        expect(await response.text()).toBe(missingBody);
      }
      expect(await snapshotGroupState()).toEqual(before);

      const missingMemberRemoval = await removeMember(randomUUID());
      expect(missingMemberRemoval.status).toBe(404);
      const missingMemberRemovalBody = await missingMemberRemoval.text();
      expect(JSON.parse(missingMemberRemovalBody)).toEqual({
        success: false, error: { message: 'Asset group not found', code: 'NOT_FOUND' },
      });
      const beforeMemberRemoval = await snapshotGroupState();
      const deniedMemberRemoval = await removeMember(workspaceId);
      const afterMemberRemoval = await snapshotGroupState();
      expect(deniedMemberRemoval.status).toBe(404);
      expect(await deniedMemberRemoval.text()).toBe(missingMemberRemovalBody);
      expect(afterMemberRemoval).toEqual(beforeMemberRemoval);
      expect(await workspaceMembership()).toBeDefined();

      for (const [operation, mutate] of [['replace owner', replaceOwner], ['remove owner', removeOwner]] as const) {
        const beforeAbsent = await snapshotGroupState();
        const absent = await mutate(randomUUID());
        expect(absent.status, operation).toBe(404);
        const absentBody = await absent.text();
        expect(JSON.parse(absentBody), operation).toEqual({
          success: false, error: { message: 'Asset group not found', code: 'NOT_FOUND' },
        });
        const beforeDenied = await snapshotGroupState();
        expect(beforeDenied, operation).toEqual(beforeAbsent);
        const denied = await mutate(bundleId);
        const afterDenied = await snapshotGroupState();
        expect(denied.status, operation).toBe(404);
        expect(await denied.text(), operation).toBe(absentBody);
        expect(afterDenied, operation).toEqual(beforeDenied);
      }

      await clearPolicy();
      expect((await removeMember(workspaceId)).status).toBe(200);
      expect(await workspaceMembership()).toBeUndefined();
      expect((await replaceOwner(bundleId)).status).toBe(200);
      await expectOwner(newOwnerId);
      await holder.knex.transaction((trx) => setGroupOwner(trx, holder.tenant, bundleId, oldOwnerId));
      await expectOwner(oldOwnerId);
      expect((await removeOwner(bundleId)).status).toBe(200);
      await expectOwner(null);

      apiAccess.principalUserId = '';
      expect((await controller.getById(request('GET'), { id })).status).toBe(200);
      expect((await controller.addMembers(request('POST', `/${id}/members`, { asset_ids: [asset] }), { id })).status).toBe(200);
      const key = await createTestApiKey(holder.knex, principalId, holder.tenant);
      apiAccess.apiKeyId = key.api_key_id;
      apiAccess.principalUserId = principalId;
      clearPolicy = await narrowUser(key.api_key_id, 'same_team', [], 'read', 'api_key');
      // The effective user's team contains the asset. The key owner's team does not.
      const keyDenied = await controller.getById(request('GET'), { id });
      expect(keyDenied.status).toBe(404);
      expect(await keyDenied.text()).toBe(missingBody);
    } finally {
      apiAccess.apiKeyId = '';
      await clearPolicy?.();
      apiAccess.principalUserId = '';
      apiAccess.permissions.clear();
      apiAccess.principalPermissions.clear();
    }
  });

  it('requires update permission and client scope for empty API groups', async () => {
    const controller = new ApiAssetGroupController();
    const create = (groupClientId: string) => controller.create(new NextRequest('http://localhost/api/v1/asset-groups', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: groupClientId, name: 'Empty API group', kind: 'bundle', asset_ids: [] }),
    }));
    const before = await database().table('asset_groups').count('* as count').first();
    try {
      apiAccess.permissions = new Set(['asset:create']);
      expect((await create(clientId)).status).toBe(403);
      apiAccess.permissions = new Set(['asset:create', 'asset:update']);
      expect((await create(excludedClientId)).status).toBe(404);
      expect(await database().table('asset_groups').count('* as count').first()).toEqual(before);
      const allowed = await create(clientId);
      expect(allowed.status).toBe(200);
      const { data: group } = await allowed.json();
      const remove = () => controller.delete(new NextRequest(`http://localhost/api/v1/asset-groups/${group.group_id}`, {
        method: 'DELETE',
      }), { id: group.group_id });
      apiAccess.permissions = new Set(['asset:delete']);
      expect((await remove()).status).toBe(403);
      expect(await database().table('asset_groups').where({ group_id: group.group_id })).toHaveLength(1);
      apiAccess.permissions = new Set(['asset:delete', 'asset:update']);
      expect((await remove()).status).toBe(200);
      expect(await database().table('asset_groups').where({ group_id: group.group_id })).toHaveLength(0);
    } finally {
      apiAccess.permissions.clear();
    }
  });

  it('requires both delegated API actors to hold update permission for group creation and deletion', async () => {
    const controller = new ApiAssetGroupController();
    const create = () => controller.create(new NextRequest('http://localhost/api/v1/asset-groups', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, name: 'Delegated API group', kind: 'bundle' }),
    }));
    const before = await database().table('asset_groups').count('* as count').first();
    const routePermissions = ['asset:create', 'asset:delete'];
    try {
      apiAccess.principalUserId = randomUUID();
      await database().table('users').insert({
        tenant: holder.tenant, user_id: apiAccess.principalUserId, user_type: 'internal',
        username: apiAccess.principalUserId, email: `${apiAccess.principalUserId}@example.test`, hashed_password: 'unused',
      });
      apiAccess.permissions = new Set([...routePermissions, 'asset:update']);
      apiAccess.principalPermissions = new Set(routePermissions);
      expect((await create()).status).toBe(403);
      apiAccess.permissions = new Set(routePermissions);
      apiAccess.principalPermissions.add('asset:update');
      expect((await create()).status).toBe(403);
      expect(await database().table('asset_groups').count('* as count').first()).toEqual(before);

      apiAccess.permissions.add('asset:update');
      const created = await create();
      expect(created.status).toBe(200);
      const { data: group } = await created.json();
      const remove = () => controller.delete(new NextRequest(`http://localhost/api/v1/asset-groups/${group.group_id}`, {
        method: 'DELETE',
      }), { id: group.group_id });
      apiAccess.principalPermissions.delete('asset:update');
      expect((await remove()).status).toBe(403);
      apiAccess.principalPermissions.add('asset:update');
      apiAccess.permissions.delete('asset:update');
      expect((await remove()).status).toBe(403);
      expect(await database().table('asset_groups').where({ group_id: group.group_id })).toHaveLength(1);

      apiAccess.permissions.add('asset:update');
      expect((await remove()).status).toBe(200);
      expect(await database().table('asset_groups').where({ group_id: group.group_id })).toHaveLength(0);
    } finally {
      apiAccess.principalUserId = '';
      apiAccess.permissions.clear();
      apiAccess.principalPermissions.clear();
    }
  });

  it('T006 authorizes same-team membership and propagation as one transaction', async () => {
    const inTeam = await createAsset('In-team asset');
    const outOfTeam = await createAsset('Readable out-of-team asset');
    await assignAssetToTeam(inTeam);

    const context = await createAssetReadContext(holder.knex, holder.tenant, { user_id: holder.userId, user_type: 'internal' });
    const inTeamRecord = { asset_id: inTeam, client_id: clientId };
    const outOfTeamRecord = { asset_id: outOfTeam, client_id: clientId };
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, context, outOfTeamRecord, 'read')).toBe(true);
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, context, outOfTeamRecord, 'update')).toBe(false);
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, context, inTeamRecord, 'update')).toBe(true);

    const assetState = (ids: string[]) => database().table('assets').whereIn('asset_id', ids)
      .select('asset_id', 'contact_name_id', 'location_id', 'location').orderBy('asset_id');
    const assignmentState = (ids: string[]) => database().table('asset_assignments').whereIn('asset_id', ids)
      .select('asset_id', 'contact_name_id', 'unassigned_at').orderBy('asset_id', 'contact_name_id');

    const groupsBefore = await database().table('asset_groups').count('* as count').first();
    const createAssetsBefore = await assetState([inTeam, outOfTeam]);
    const createAssignmentsBefore = await assignmentState([inTeam, outOfTeam]);
    const deniedCreate = await createAssetGroup({ clientId, name: 'Denied mixed create', kind: 'bundle', locationId, assetIds: [inTeam, outOfTeam] });
    expect(deniedCreate).toHaveProperty('permissionError');
    expect(await database().table('asset_groups').count('* as count').first()).toEqual(groupsBefore);
    expect(await database().table('asset_group_members').whereIn('asset_id', [inTeam, outOfTeam])).toHaveLength(0);
    expect(await assetState([inTeam, outOfTeam])).toEqual(createAssetsBefore);
    expect(await assignmentState([inTeam, outOfTeam])).toEqual(createAssignmentsBefore);

    const created = await createAssetGroup({ clientId, name: 'Authorized group', kind: 'bundle', assetIds: [inTeam] });
    expect(created).toMatchObject({ name: 'Authorized group' });
    const groupId = (created as any).group_id as string;
    const secondInTeam = await createAsset('Second in-team asset');
    await assignAssetToTeam(secondInTeam);

    const addAssetsBefore = await assetState([secondInTeam, outOfTeam]);
    const addAssignmentsBefore = await assignmentState([secondInTeam, outOfTeam]);
    const deniedAdd = await addAssetsToGroup(groupId, [secondInTeam, outOfTeam]);
    expect(deniedAdd).toHaveProperty('permissionError');
    expect(await database().table('asset_group_members').whereIn('asset_id', [secondInTeam, outOfTeam])).toHaveLength(0);
    expect(await assetState([secondInTeam, outOfTeam])).toEqual(addAssetsBefore);
    expect(await assignmentState([secondInTeam, outOfTeam])).toEqual(addAssignmentsBefore);

    const groupBeforePatch = await database().table('asset_groups').where({ group_id: groupId }).first();
    const historyBeforePatch = await database().table('asset_history').orderBy('history_id');
    const eventsBeforePatch = vi.mocked(publishWorkflowEvent).mock.calls.length;
    expect(await updateAssetGroup(groupId, {
      kind: 'shared_workspace', locationId, assetIds: [secondInTeam, outOfTeam],
    })).toHaveProperty('permissionError');
    expect(await database().table('asset_groups').where({ group_id: groupId }).first()).toEqual(groupBeforePatch);
    expect(await database().table('asset_group_members').whereIn('asset_id', [secondInTeam, outOfTeam])).toHaveLength(0);
    expect(await assetState([secondInTeam, outOfTeam])).toEqual(addAssetsBefore);
    expect(await assignmentState([secondInTeam, outOfTeam])).toEqual(addAssignmentsBefore);
    expect(await database().table('asset_history').orderBy('history_id')).toEqual(historyBeforePatch);
    expect(publishWorkflowEvent).toHaveBeenCalledTimes(eventsBeforePatch);

    const allowedAdd = await updateAssetGroup(groupId, { assetIds: [secondInTeam] });
    expect(allowedAdd).toMatchObject({ group_id: groupId });
    expect(await database().table('asset_group_members').where({ asset_id: secondInTeam, group_id: groupId })).toHaveLength(1);

    await expect(setAssetGroupOwner(groupId, oldOwnerId)).resolves.toMatchObject({ group_id: groupId });
    const allowedUpdate = await updateAssetGroup(groupId, { locationId });
    expect(allowedUpdate).toMatchObject({ group_id: groupId, location_id: locationId });
    expect(await database().table('assets').whereIn('asset_id', [inTeam, secondInTeam]).pluck('location_id')).toEqual([locationId, locationId]);

    await database().table('asset_group_members').insert({ tenant: holder.tenant, group_id: groupId, asset_id: outOfTeam });
    expect(await removeAssetFromGroup(groupId, outOfTeam)).toHaveProperty('permissionError');
    expect(await removeAssetFromGroup(groupId, randomUUID())).toHaveProperty('permissionError');
    const beforeLocation = await database().table('assets').whereIn('asset_id', [inTeam, secondInTeam, outOfTeam]).select('asset_id', 'location_id', 'location', 'contact_name_id');
    const beforeAssignments = await assignmentState([inTeam, secondInTeam, outOfTeam]);
    const beforeOwner = await database().table('asset_group_contacts').where({ group_id: groupId, role: 'owner' }).first('contact_name_id');

    const deniedUpdate = await updateAssetGroup(groupId, { locationId: null, description: 'must roll back' });
    expect(deniedUpdate).toHaveProperty('permissionError');
    const deniedOwnerChange = await setAssetGroupOwner(groupId, newOwnerId);
    expect(deniedOwnerChange).toHaveProperty('permissionError');
    const deniedDelete = await deleteAssetGroup(groupId);
    expect(deniedDelete).toHaveProperty('permissionError');

    expect(await database().table('asset_groups').where({ group_id: groupId }).first('location_id', 'description')).toMatchObject({ location_id: locationId, description: null });
    expect(await database().table('asset_group_members').where({ group_id: groupId }).pluck('asset_id')).toEqual(expect.arrayContaining([inTeam, secondInTeam, outOfTeam]));
    expect(await database().table('asset_group_contacts').where({ group_id: groupId, role: 'owner' }).first('contact_name_id')).toEqual(beforeOwner);
    expect(await database().table('assets').whereIn('asset_id', [inTeam, secondInTeam, outOfTeam]).select('asset_id', 'location_id', 'location', 'contact_name_id')).toEqual(beforeLocation);
    expect(await assignmentState([inTeam, secondInTeam, outOfTeam])).toEqual(beforeAssignments);

    const proposed = await createAsset('Eligible ungrouped asset');
    await assignAssetToTeam(proposed);
    const currentContext = await createAssetReadContext(holder.knex, holder.tenant, { user_id: holder.userId, user_type: 'internal' });
    expect(await getAssetGroup(groupId)).toMatchObject({ group_id: groupId, kind: 'bundle' });
    expect(await database().table('asset_group_members').where({ asset_id: proposed })).toHaveLength(0);
    expect(await isAssetActionAllowed(holder.knex, holder.tenant, currentContext, { asset_id: proposed, client_id: clientId }, 'update')).toBe(true);
    const addEligible = () => addAssetsToGroup(groupId, [proposed]);
    const changeKind = () => updateAssetGroup(groupId, { kind: 'shared_workspace' });
    for (const [operation, attempt] of [['add eligible asset', addEligible], ['change kind', changeKind]] as const) {
      const before = await snapshotGroupState();
      const eventsBefore = vi.mocked(publishWorkflowEvent).mock.calls.length;
      expect(await attempt(), operation).toEqual({
        permissionError: 'Permission denied: Cannot update assets',
        messageKey: 'msp/assets:errors.permissions.updateAssets',
      });
      expect(await snapshotGroupState(), operation).toEqual(before);
      expect(publishWorkflowEvent, operation).toHaveBeenCalledTimes(eventsBefore);
    }

    await assignAssetToTeam(outOfTeam);
    expect(await addEligible()).toMatchObject({ group_id: groupId });
    expect(await database().table('asset_group_members').where({ asset_id: proposed }).pluck('group_id')).toEqual([groupId]);
    expect(await changeKind()).toMatchObject({ group_id: groupId, kind: 'shared_workspace' });
    expect(await database().table('asset_groups').where({ group_id: groupId }).first('kind')).toEqual({ kind: 'shared_workspace' });
  });

  it('allows in-scope removal but denies every removal target once the group has a restricted member', async () => {
    const inTeam = await createAsset('Removable in-team asset');
    const outOfTeam = await createAsset('Restricted removal group member');
    await assignAssetToTeam(inTeam);
    const created = await createAssetGroup({ clientId, name: 'Removal authorization group', kind: 'bundle', assetIds: [inTeam] });
    expect(created).toMatchObject({ name: 'Removal authorization group' });
    const groupId = (created as { group_id: string }).group_id;

    expect(await removeAssetFromGroup(groupId, inTeam)).toMatchObject({ group_id: groupId, members: [] });
    expect(await database().table('asset_group_members').where({ group_id: groupId })).toHaveLength(0);
    expect(await addAssetsToGroup(groupId, [inTeam])).toMatchObject({ group_id: groupId });
    await database().table('asset_group_members').insert({ tenant: holder.tenant, group_id: groupId, asset_id: outOfTeam });

    const state = async () => ({
      group: await database().table('asset_groups').where({ group_id: groupId }).first(),
      members: await database().table('asset_group_members').where({ group_id: groupId }).orderBy('asset_id'),
      assets: await database().table('assets').whereIn('asset_id', [inTeam, outOfTeam]).orderBy('asset_id'),
      assignments: await database().table('asset_assignments').whereIn('asset_id', [inTeam, outOfTeam]).orderBy('assignment_id'),
      history: await database().table('asset_history').whereIn('asset_id', [inTeam, outOfTeam]).count('* as count').first(),
    });
    const before = await state();
    for (const assetId of [inTeam, outOfTeam, randomUUID()]) {
      expect(await removeAssetFromGroup(groupId, assetId)).toEqual({
        permissionError: 'Permission denied: Cannot update assets',
        messageKey: 'msp/assets:errors.permissions.updateAssets',
      });
      expect(await state()).toEqual(before);
    }
  });

  it('serializes membership insertion behind the update authorization and propagation transaction', async () => {
    const inTeam = await createAsset('In-team concurrency member');
    const outOfTeam = await createAsset('Out-of-team concurrency member');
    await assignAssetToTeam(inTeam);

    const group = await holder.knex.transaction(async (trx) => {
      const created = await createGroup(trx, holder.tenant, { clientId, name: 'Serialized group', kind: 'shared_workspace' });
      await addAssetsToGroupRows(trx, holder.tenant, created.group_id, [inTeam]);
      return created;
    });

    let authorized!: () => void;
    let continuePropagation!: () => void;
    const authorizationReached = new Promise<void>((resolve) => { authorized = resolve; });
    const propagationGate = new Promise<void>((resolve) => { continuePropagation = resolve; });
    const updateTransaction = holder.knex.transaction(async (trx) => {
      await withAuthorizedAssetGroup(trx, holder.tenant, { user_id: holder.userId, user_type: 'internal' },
        { action: 'update', groupId: group.group_id }, async () => {
          authorized();
          await propagationGate;
          await updateGroupRow(trx, holder.tenant, group.group_id, { locationId });
        });
    });

    await authorizationReached;
    let writerPid!: number;
    let writerStarted!: () => void;
    const writerHasPid = new Promise<void>((resolve) => { writerStarted = resolve; });
    let writerSettled = false;
    const membershipTransaction = holder.knex.transaction(async (trx) => {
      const result = await trx.raw('select pg_backend_pid() as pid');
      writerPid = Number(result.rows[0].pid);
      writerStarted();
      await addAssetsToGroupRows(trx, holder.tenant, group.group_id, [outOfTeam]);
    }).finally(() => { writerSettled = true; });

    try {
      await writerHasPid;
      let writerBlocked = false;
      const deadline = Date.now() + 5_000;
      while (!writerBlocked && !writerSettled && Date.now() < deadline) {
        const result = await holder.knex.raw('select pg_blocking_pids(?::int) as blockers', [writerPid]);
        writerBlocked = (result.rows[0].blockers as number[]).length > 0;
        if (!writerBlocked && !writerSettled) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(writerBlocked, 'membership writer should wait on the group row lock').toBe(true);
    } finally {
      continuePropagation();
    }

    await Promise.all([updateTransaction, membershipTransaction]);
    expect(await database().table('assets').where({ asset_id: outOfTeam }).first('location_id')).toEqual({ location_id: null });
    expect(await database().table('asset_group_members').where({ group_id: group.group_id, asset_id: outOfTeam })).toHaveLength(1);
  });

  it('requires coarse asset:update for API membership creation and deletion while preserving their route permissions', async () => {
    const assetId = await createAsset('API permission asset');
    await assignAssetToTeam(assetId);
    const body = JSON.stringify({ client_id: clientId, name: 'API create gate', kind: 'bundle', location_id: locationId, asset_ids: [assetId] });
    const controller = new ApiAssetGroupController();
    const groupsBefore = await database().table('asset_groups').count('* as count').first();
    const assetsBefore = await database().table('assets').where({ asset_id: assetId }).first('location_id', 'location', 'contact_name_id');

    apiAccess.permissions = new Set(['asset:create']);
    const deniedCreate = await controller.create(new NextRequest('http://localhost/api/v1/asset-groups', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }));
    expect(deniedCreate.status).toBe(403);
    expect(await database().table('asset_groups').count('* as count').first()).toEqual(groupsBefore);
    expect(await database().table('asset_group_members').where({ asset_id: assetId })).toHaveLength(0);
    expect(await database().table('assets').where({ asset_id: assetId }).first('location_id', 'location', 'contact_name_id')).toEqual(assetsBefore);

    apiAccess.permissions = new Set(['asset:create', 'asset:update']);
    const allowedCreate = await controller.create(new NextRequest('http://localhost/api/v1/asset-groups', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }));
    expect(allowedCreate.status).toBe(200);
    const createdBody = await allowedCreate.json();
    const groupId = createdBody.data.group_id as string;
    expect(await database().table('asset_group_members').where({ group_id: groupId, asset_id: assetId })).toHaveLength(1);

    apiAccess.permissions = new Set(['asset:delete']);
    const deniedDelete = await controller.delete(new NextRequest(`http://localhost/api/v1/asset-groups/${groupId}`, { method: 'DELETE' }), { id: groupId });
    expect(deniedDelete.status).toBe(403);
    expect(await database().table('asset_groups').where({ group_id: groupId })).toHaveLength(1);
    expect(await database().table('asset_group_members').where({ group_id: groupId, asset_id: assetId })).toHaveLength(1);

    apiAccess.permissions = new Set(['asset:delete', 'asset:update']);
    const allowedDelete = await controller.delete(new NextRequest(`http://localhost/api/v1/asset-groups/${groupId}`, { method: 'DELETE' }), { id: groupId });
    expect(allowedDelete.status).toBe(200);
    expect(await database().table('asset_groups').where({ group_id: groupId })).toHaveLength(0);
    expect(await database().table('asset_group_members').where({ group_id: groupId })).toHaveLength(0);
    apiAccess.permissions.clear();
  });
});
