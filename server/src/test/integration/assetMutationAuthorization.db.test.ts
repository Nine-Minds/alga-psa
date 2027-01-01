import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  authorizeAssetCreate, authorizeAssetTransition, createAssetReadContext, createAssetReadContextWithRules,
} from '@alga-psa/authorization/assetReadAuthorization';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const state = vi.hoisted(() => ({
  db: null as unknown as Knex,
  user: null as unknown as IUserWithRoles,
  publish: vi.fn(async (_event: { eventType: string }) => undefined),
}));

// Work directly through the actions and route handlers. Identity and the
// outbound transport are the only behavior supplied by the test harness.
vi.mock('@alga-psa/auth', async original => ({
  ...await original<typeof import('@alga-psa/auth')>(),
  withAuth: (fn: Function) => (...args: unknown[]) => fn(state.user, { tenant: state.user.tenant }, ...args),
  getCurrentUser: async () => state.user,
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async (tenant?: string) => ({ knex: state.db, tenant: tenant ?? state.user.tenant }),
  getConnection: async () => state.db,
}));
vi.mock('@/lib/db/db', async original => ({
  ...await original<typeof import('@/lib/db/db')>(),
  getConnection: async () => state.db,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', async original => ({
  ...await original<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: state.publish,
}));

import {
  bulkDeleteAssets, bulkUpdateAssets, createAsset, createAssetAssociation, createAssetRecord,
  createOccurrenceTicket, deleteAsset, deleteMaintenanceSchedule, getAssetSummaryMetrics,
  getMaintenanceAggregates, listMaintenanceOccurrences, removeAssetAssociation,
  setOccurrenceTicketAssignee, updateAsset, updateAssetRecord,
} from '@alga-psa/assets/actions/assetActions';
import { assignAssetContact } from '@alga-psa/assets/actions/assetAssignmentActions';
import { associateDocumentWithAsset, removeDocumentFromAsset } from '@alga-psa/assets/actions/assetDocumentActions';
import { deleteAssetNote, saveAssetNote } from '@alga-psa/assets/actions/assetNoteActions';
import {
  activateAssetTagUniqueness, completeScannedAssetReservation, createMinimalAssetForLabelIntake,
  findAssetByScannedTag, getAssetSequenceContinuationReview, listAssetClientPrefixes, listAssetTagAudit,
  markAssetTagAuditReviewed, previewAssetNumber, releaseAssetNumberReservation,
  reserveAssetNumberForIntake, updateClientAssetPrefix,
} from '@alga-psa/assets/actions/assetNumberingActions';
import { assetInboundActions } from '@alga-psa/assets/actions/inboundActions';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { ApiAssetController } from '../../lib/api/controllers/ApiAssetController';
import { NextRequest } from 'next/server';
import { createEnterpriseAuthorizationKernel } from '../../../../ee/server/src/lib/authorization/kernel';
import { resetAuthorizationKernelForTests } from '../../lib/authorization/kernel';
import { GET as summaryGet } from '../../app/api/v1/assets/[id]/summary/route';
import { DELETE as noteDelete, PUT as notePut } from '../../app/api/v1/assets/[id]/notes/route';

const uid = randomUUID;
let tenant: string;
let clientA: string;
let clientB: string;
let operator: IUserWithRoles;
let statusId: string;
let roleId: string;
const table = (name: string) => tenantDb(state.db, tenant).table(name);
const events = (type: string) => state.publish.mock.calls.filter(([event]) => event.eventType === type);
const assetInput = (clientId: string) => ({
  name: 'Authorization test device', client_id: clientId, asset_type: 'unknown', status: 'active', asset_tag: `TAG-${uid()}`,
});

async function grant(permissions: string[], role = roleId, client = false) {
  for (const permission of permissions) {
    const [resource, action] = permission.split(':');
    let row = await table('permissions').where({ resource, action, msp: true, client }).first('permission_id');
    if (!row) {
      [row] = await table('permissions').insert({ tenant, resource, action, msp: true, client })
        .returning('permission_id');
    }
    await table('role_permissions').insert({ tenant, role_id: role, permission_id: row.permission_id })
      .onConflict(['tenant', 'role_id', 'permission_id']).ignore();
  }
}

type Rule = { resource: string; action: string; template?: 'selected_clients' | 'selected_boards' | 'assigned'; ids?: string[] };
async function narrow(...rules: Rule[]) {
  const actorUserId = state.user.user_id;
  const bundle = await createAuthorizationBundle(state.db, { tenant, name: uid(), actorUserId });
  for (const { resource, action, template = 'selected_clients', ids = [clientA] } of rules) {
    await upsertBundleRule(state.db, {
      tenant, ...bundle, resourceType: resource, action, templateKey: template, actorUserId,
      config: template === 'selected_boards' ? { selectedBoardIds: ids } : { selectedClientIds: ids },
    });
  }
  await publishBundleRevision(state.db, { tenant, ...bundle, actorUserId });
  await createBundleAssignment(state.db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: actorUserId, actorUserId });
  return bundle.bundleId;
}

async function allowUnrestricted() {
  const userId = await createUser(state.db, tenant);
  await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  state.user = { ...operator, user_id: userId };
}

async function seedAsset(clientId = clientA, extra: Record<string, unknown> = {}) {
  const assetId = uid();
  await insertTestAssets(state.db, { ...assetInput(clientId), tenant, asset_id: assetId, ...extra });
  return assetId;
}
async function seedTicket(clientId = clientA, extra: Record<string, unknown> = {}) {
  const ticketId = uid();
  await table('tickets').insert({
    tenant, client_id: clientId, ticket_id: ticketId, ticket_number: ticketId.slice(0, 12),
    title: 'Maintenance ticket', status_id: statusId, entered_by: operator.user_id, ...extra,
  });
  return ticketId;
}
async function seedProject(clientId = clientA, tenantId = tenant, projectStatusId = statusId) {
  const projectId = uid();
  await tenantDb(state.db, tenantId).table('projects').insert({
    tenant: tenantId, client_id: clientId, project_id: projectId, status: projectStatusId,
    project_name: 'Asset deployment', wbs_code: projectId.slice(0, 8), project_number: projectId.slice(0, 8),
  });
  return projectId;
}
async function seedOccurrence(assetId: string, options: {
  ticket?: string; status?: 'open' | 'completed' | 'skipped'; due?: Date; closed?: Date;
} = {}) {
  const scheduleId = uid();
  const occurrenceId = uid();
  const due = options.due ?? new Date();
  await table('asset_maintenance_schedules').insert({
    tenant, schedule_id: scheduleId, asset_id: assetId, schedule_name: 'Inspection',
    maintenance_type: 'inspection', frequency: 'monthly', frequency_interval: 1, schedule_config: {},
    next_maintenance: due, created_by: operator.user_id,
  });
  await table('asset_maintenance_occurrences').insert({
    tenant, occurrence_id: occurrenceId, schedule_id: scheduleId, asset_id: assetId,
    due_date: due, closed_at: options.closed, status: options.status ?? 'open', ticket_id: options.ticket,
  });
  return { scheduleId, occurrenceId };
}
async function snapshot(...names: string[]) {
  return Promise.all(names.map(name => table(name).select('*').orderByRaw('to_jsonb(??)::text', [name])));
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe('asset mutation authorization on migrated PostgreSQL', () => {
  beforeAll(async () => {
    state.db = await createTestDbConnection({ runSeeds: false });
    globalThis.__algaAuthorizationKernelSingleton = createEnterpriseAuthorizationKernel();
  }, 180_000);
  afterAll(async () => { resetAuthorizationKernelForTests(); await state.db?.destroy(); });

  beforeEach(async () => {
    tenant = await createTenant(state.db, 'Asset mutation authorization');
    clientA = await createClient(state.db, tenant, 'Allowed client');
    clientB = await createClient(state.db, tenant, 'Other client');
    const userId = await createUser(state.db, tenant);
    operator = { tenant, user_id: userId, user_type: 'internal' } as IUserWithRoles;
    state.user = operator;
    roleId = uid();
    await table('roles').insert({ tenant, role_id: roleId, role_name: 'Asset operator', msp: true, client: false });
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    statusId = uid();
    await table('statuses').insert({ tenant, status_id: statusId, status_type: 'ticket', name: 'Open', is_closed: false, order_number: 1 });
    await table('asset_statuses').insert({ tenant, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true });
    state.publish.mockClear();
  });

  it('T001 gates the full client transition before dependent writes and preserves the sessionless core', async () => {
    await grant(['asset:read', 'asset:update']);
    const profileId = uid();
    await table('client_billing_profiles').insert({ tenant, client_id: clientA, billing_profile_id: profileId, name: 'Lease', is_default: true });
    const assetId = await seedAsset(clientA, { billing_profile_id: profileId });
    const contactId = uid();
    await table('contacts').insert({ tenant, client_id: clientA, contact_name_id: contactId, full_name: 'Holder' });
    const groupId = uid();
    await table('asset_groups').insert({ tenant, group_id: groupId, client_id: clientA, name: 'Kit' });
    await table('asset_group_members').insert({ tenant, group_id: groupId, asset_id: assetId });
    await updateAssetRecord(state.db, tenant, operator.user_id, assetId, { contact_name_id: contactId });
    await narrow({ resource: 'asset', action: 'update' });

    const tables = ['assets', 'asset_history', 'asset_group_members', 'asset_assignments'];
    const before = await snapshot(...tables);
    expect(await updateAsset(assetId, { client_id: clientB })).toHaveProperty('permissionError');
    expect(await snapshot(...tables)).toEqual(before);
    await bulkUpdateAssets([assetId], { client_id: clientB, status: 'active' } as Parameters<typeof bulkUpdateAssets>[1]);
    expect(await table('assets').where({ asset_id: assetId }).first('client_id')).toEqual({ client_id: clientA });

    await allowUnrestricted();
    expect(await updateAsset(assetId, { client_id: clientB })).toMatchObject({ client_id: clientB, contact_name_id: null, billing_profile_id: null });
    expect(await table('asset_group_members').where({ asset_id: assetId })).toHaveLength(0);

    // The MSP ownership transition also retains its prior asset:create destination check.
    const mspAsset = await seedAsset();
    await table('tenant_companies').insert({ tenant, client_id: clientB, is_default: true });
    await narrow({ resource: 'asset', action: 'create' });
    expect(await updateAsset(mspAsset, { ownership: 'msp' })).toHaveProperty('permissionError');
    expect(await table('assets').where({ asset_id: mspAsset }).first('client_id', 'ownership'))
      .toEqual({ client_id: clientA, ownership: 'client' });
    state.user = operator;
    expect(await updateAssetRecord(state.db, tenant, operator.user_id, assetId, { name: 'Imported' })).toMatchObject({ name: 'Imported' });
  });

  it('T002 denies prospective creation and reservation consumption while preserving importer creation', async () => {
    await grant(['asset:create']);
    const reserved = await reserveAssetNumberForIntake(clientB);
    await narrow({ resource: 'asset', action: 'create' });
    const tables = ['assets', 'asset_number_reservations', 'next_number', 'asset_history'];
    const before = await snapshot(...tables);
    const reservedInput = { asset_tag: reserved.assetTag, asset_number_reservation_id: reserved.reservationId };
    expect(await createAsset({ ...assetInput(clientB), ...reservedInput })).toHaveProperty('permissionError');
    expect(await createAsset({ ...assetInput(clientA), ...reservedInput })).toHaveProperty('permissionError');
    expect(await snapshot(...tables)).toEqual(before);
    expect(events('ASSET_CREATED')).toHaveLength(0);
    expect(await createAsset(assetInput(clientA))).toMatchObject({ client_id: clientA });
    expect(await createAssetRecord(state.db, tenant, operator.user_id, assetInput(clientB))).toMatchObject({ client_id: clientB });
    expect(events('ASSET_CREATED')).toHaveLength(2);
  });

  it('T003 conceals out-of-scope reservations across lookup, completion, release and intake', async () => {
    await grant(['asset:create', 'asset:read']);
    const reserved = await reserveAssetNumberForIntake(clientB);
    await table('asset_number_reservations').where({ reservation_id: reserved.reservationId })
      .update({ expires_at: new Date(Date.now() - 1000) });
    await narrow({ resource: 'asset', action: 'create' });
    const tables = ['assets', 'asset_number_reservations', 'next_number'];
    const before = await snapshot(...tables);
    await expect(previewAssetNumber(clientB)).rejects.toThrow('Cannot create assets');
    await expect(reserveAssetNumberForIntake(clientB)).rejects.toThrow('Cannot create assets');
    await expect(createMinimalAssetForLabelIntake(clientB, 'Denied')).rejects.toThrow('Cannot create assets');
    await expect(completeScannedAssetReservation(reserved.reservationId)).rejects.toThrow('no longer available');
    await expect(releaseAssetNumberReservation(reserved.reservationId)).rejects.toThrow('not found');
    expect(await findAssetByScannedTag(reserved.assetTag)).toEqual({ kind: 'not_found' });
    expect(await snapshot(...tables)).toEqual(before);
    expect(await previewAssetNumber(clientA)).toBeDefined();
    expect(await createMinimalAssetForLabelIntake(clientA, 'Allowed')).toMatchObject({ client_id: clientA });
    const allowed = await reserveAssetNumberForIntake(clientA);
    expect(await findAssetByScannedTag(allowed.assetTag)).toMatchObject({ kind: 'reservation' });
    expect(await releaseAssetNumberReservation(allowed.reservationId)).toEqual({ success: true });
    expect(await completeScannedAssetReservation(allowed.reservationId)).toMatchObject({ client_id: clientA });
    await allowUnrestricted();
    const unbound = await reserveAssetNumberForIntake(null);
    expect(await findAssetByScannedTag(unbound.assetTag)).toMatchObject({ kind: 'reservation', reservation: { client_id: null } });
  });

  it('T004 gates every numbering administration entry point before enumeration or writes', async () => {
    await grant(['asset:read', 'settings:read', 'settings:update', 'system_settings:read', 'system_settings:update'], roleId, true);
    await table('roles').where({ role_id: roleId }).update({ client: true });
    const auditId = uid();
    await table('asset_tag_audit').insert({ tenant, audit_id: auditId, asset_id: await seedAsset(), asset_tag: 'OLD', normalized_tag: 'OLD', reason: 'legacy_duplicate' });
    const calls = [
      listAssetClientPrefixes, listAssetTagAudit, getAssetSequenceContinuationReview,
      () => updateClientAssetPrefix(clientB, 'NEW'),
      () => markAssetTagAuditReviewed(auditId, 'Reviewed old label'),
      activateAssetTagUniqueness,
    ];
    state.user = { ...operator, user_type: 'client' };
    const before = await snapshot('clients', 'asset_tag_audit', 'tenants');
    for (const call of calls) await expect(call()).rejects.toThrow('Permission denied');
    expect(await snapshot('clients', 'asset_tag_audit', 'tenants')).toEqual(before);
    state.user = operator;
    for (const call of calls) await expect(call()).resolves.toBeDefined();
  });

  it('T005 distinguishes update denial while concealing unreadable asset IDs', async () => {
    await grant(['asset:read', 'asset:update']);
    const assetId = await seedAsset();
    const hidden = await seedAsset(clientB);
    const contactId = uid();
    await table('contacts').insert({ tenant, client_id: clientA, contact_name_id: contactId, full_name: 'Holder' });
    await narrow({ resource: 'asset', action: 'read' }, { resource: 'asset', action: 'update', ids: [clientB] });
    const names = ['assets', 'asset_assignments', 'asset_history'];
    const before = await snapshot(...names);
    expect(await assignAssetContact(assetId, contactId)).toHaveProperty('permissionError');
    expect(await assignAssetContact(hidden, contactId)).toEqual(await assignAssetContact(uid(), contactId));
    expect(await snapshot(...names)).toEqual(before);
    await allowUnrestricted();
    expect(await assignAssetContact(assetId, contactId)).toMatchObject({ contact_name_id: contactId });
  });

  it('T006 applies document create, update and delete rules to each note branch', async () => {
    await grant(['asset:read', 'asset:update', 'asset:delete', 'document:read', 'document:create', 'document:update', 'document:delete']);
    const assetId = await seedAsset(clientB);
    const otherAsset = await seedAsset(clientB);
    const original = await saveAssetNote(assetId, [{ type: 'paragraph' }]) as { document_id: string };
    expect(original.document_id).toBeTruthy();
    await narrow(...['create', 'update', 'delete'].map(action => ({ resource: 'document', action })));
    const tables = ['assets', 'documents', 'document_block_content', 'document_associations'];
    const before = await snapshot(...tables);
    expect(await saveAssetNote(otherAsset, [])).toHaveProperty('permissionError');
    expect(await saveAssetNote(assetId, [])).toHaveProperty('permissionError');
    expect(await deleteAssetNote(assetId, false)).toHaveProperty('permissionError');
    expect(await deleteAssetNote(assetId, true)).toHaveProperty('permissionError');
    expect(await snapshot(...tables)).toEqual(before);
    await allowUnrestricted();
    expect(await saveAssetNote(assetId, [])).toEqual(original);
    expect(await deleteAssetNote(assetId, false)).toBeUndefined();
    expect(await table('documents').where(original).first()).toBeTruthy();
    expect(await saveAssetNote(otherAsset, [])).toHaveProperty('document_id');
    expect(await deleteAssetNote(otherAsset, true)).toBeUndefined();
    expect(await table('documents')).toHaveLength(1);
  });

  it('T007 enforces asset and document mutation authority through note PUT and DELETE', async () => {
    await grant(['asset:read', 'asset:update', 'asset:delete', 'document:read', 'document:create', 'document:update']);
    const assetId = await seedAsset();
    const request = (method: string) => new Request(`http://example.test/api/v1/assets/${assetId}/notes?delete_document=true`, {
      method, body: method === 'PUT' ? JSON.stringify({ blockData: [] }) : undefined,
    });
    expect((await notePut(request('PUT'), params(assetId))).status).toBe(200);
    expect((await noteDelete(request('DELETE'), params(assetId))).status).toBe(403);
    await grant(['document:delete']);
    const before = await snapshot('assets', 'documents', 'document_block_content', 'document_associations');
    await narrow(...['update', 'delete'].map(action => ({ resource: 'asset', action, ids: [clientB] })));
    expect((await notePut(request('PUT'), params(assetId))).status).toBe(403);
    expect((await noteDelete(request('DELETE'), params(assetId))).status).toBe(403);
    expect(await snapshot('assets', 'documents', 'document_block_content', 'document_associations')).toEqual(before);
    await allowUnrestricted();
    expect((await noteDelete(request('DELETE'), params(assetId))).status).toBe(200);
    expect(await table('documents')).toHaveLength(0);
  });

  it('T008 authorizes ticket and project targets symmetrically before association writes or events', async () => {
    await grant(['asset:update', 'asset:delete', 'ticket:update', 'project:update']);
    const assetId = await seedAsset();
    const ticket = await seedTicket();
    const project = await seedProject();
    const foreignTenant = await createTenant(state.db, 'Unrelated tenant');
    const foreignClient = await createClient(state.db, foreignTenant, 'Unrelated client');
    const foreignTicket = uid();
    await tenantDb(state.db, foreignTenant).table('tickets').insert({
      tenant: foreignTenant, client_id: foreignClient, ticket_id: foreignTicket, ticket_number: 'FOREIGN', title: 'Other tenant',
    });
    const foreignStatus = uid();
    await tenantDb(state.db, foreignTenant).table('statuses').insert({
      tenant: foreignTenant, status_id: foreignStatus, status_type: 'project', name: 'New', is_closed: false, order_number: 1,
    });
    const hiddenTargets = [
      ['ticket', await seedTicket(clientB)], ['project', await seedProject(clientB)],
      ['ticket', foreignTicket], ['project', await seedProject(foreignClient, foreignTenant, foreignStatus)],
      ['ticket', uid()], ['project', uid()],
    ] as const;
    await narrow({ resource: 'ticket', action: 'update' }, { resource: 'project', action: 'update' });
    const attach = (type: 'ticket' | 'project', id: string) => createAssetAssociation({
      asset_id: assetId, entity_type: type, entity_id: id, relationship_type: 'affected',
    });
    for (const [type, id] of hiddenTargets) expect(await attach(type, id)).toHaveProperty('actionError');
    expect(await table('asset_associations')).toHaveLength(0);
    expect(events('ASSET_ASSIGNED')).toHaveLength(0);

    // The publisher reads through a separate connection, so the new row must already be committed.
    let sawCommittedLink = false;
    state.publish.mockImplementationOnce(async event => {
      sawCommittedLink = event.eventType === 'ASSET_ASSIGNED'
        && Boolean(await table('asset_associations').where({ asset_id: assetId, entity_id: ticket }).first());
    });
    for (const [type, id] of [['ticket', ticket], ['project', project]] as const) {
      expect(await attach(type, id)).toMatchObject({ asset_id: assetId, entity_id: id });
      expect(await removeAssetAssociation(assetId, id, type)).toBeUndefined();
    }
    expect(events('ASSET_ASSIGNED')).toHaveLength(2);
    expect(sawCommittedLink).toBe(true);
    const [, hiddenTicket] = hiddenTargets[0];
    await table('asset_associations').insert({ tenant, asset_id: assetId, entity_id: hiddenTicket, entity_type: 'ticket', created_by: operator.user_id });
    expect(await removeAssetAssociation(assetId, hiddenTicket, 'ticket')).toHaveProperty('actionError');
    expect(await table('asset_associations')).toHaveLength(1);
    expect(events('ASSET_UNASSIGNED')).toHaveLength(2);
  });

  it('T009 gates summary action and route, including the linked open ticket count', async () => {
    const assetId = await seedAsset();
    const hidden = await seedAsset(clientB);
    const visibleTicket = await seedTicket();
    const hiddenTicket = await seedTicket(clientB);
    await table('asset_associations').insert([visibleTicket, hiddenTicket].map(entity_id => ({
      tenant, asset_id: assetId, entity_id, entity_type: 'ticket', created_by: operator.user_id,
    })));
    const read = (id: string) => summaryGet(new Request(`http://example.test/api/v1/assets/${id}/summary`), params(id));
    expect(await getAssetSummaryMetrics(assetId)).toHaveProperty('permissionError');
    expect((await read(assetId)).status).toBe(403);
    await grant(['asset:read', 'ticket:read']);
    await narrow({ resource: 'asset', action: 'read' }, { resource: 'ticket', action: 'read' });
    expect(await getAssetSummaryMetrics(hidden)).toEqual(await getAssetSummaryMetrics(uid()));
    const hiddenResponse = await read(hidden);
    expect(hiddenResponse.status).toBe(404);
    expect(await hiddenResponse.json()).not.toHaveProperty('data');
    expect(await getAssetSummaryMetrics(assetId)).toMatchObject({ open_tickets_count: 1 });
    expect((await (await read(assetId)).json()).data).toMatchObject({ open_tickets_count: 1 });
  });

  it('T010 derives every maintenance aggregate from the caller-visible occurrence set', async () => {
    await grant(['asset:read', 'ticket:read']);
    const visible = await seedAsset();
    const hidden = await seedAsset(clientB);
    const visibleTicket = await seedTicket();
    const hiddenTicket = await seedTicket(clientB);
    const now = Date.now();
    const yesterday = new Date(now - 86_400_000);
    const tomorrow = new Date(now + 86_400_000);
    await seedOccurrence(visible, { ticket: visibleTicket, due: yesterday });
    await seedOccurrence(visible, { due: tomorrow });
    await seedOccurrence(visible, { due: new Date(now) });
    await seedOccurrence(visible, { status: 'completed', due: yesterday, closed: yesterday });
    await seedOccurrence(visible, { status: 'skipped', due: yesterday, closed: yesterday });
    await seedOccurrence(hidden, { ticket: hiddenTicket, due: yesterday });
    await seedOccurrence(hidden, { status: 'completed', due: yesterday, closed: new Date(now) });
    await seedOccurrence(hidden, { status: 'skipped', due: yesterday, closed: yesterday });
    await narrow({ resource: 'asset', action: 'read' });
    expect(await listMaintenanceOccurrences()).toMatchObject({ total: 5 });
    expect(await getMaintenanceAggregates()).toEqual({
      overdue: 1, due_today: 1, upcoming_7d: 1, open_maintenance_tickets: 1, compliance_90d: 100,
    });
  });

  it('T011 preserves occurrences and redacts joined ticket data without ticket read scope', async () => {
    await grant(['asset:read']);
    const assetId = await seedAsset();
    const ticketId = await seedTicket(clientA, { assigned_to: operator.user_id });
    const { occurrenceId } = await seedOccurrence(assetId, { ticket: ticketId });
    const verifyRedacted = async () => {
      const result = await listMaintenanceOccurrences();
      expect(result).toMatchObject({ total: 1, occurrences: [{ occurrence_id: occurrenceId }] });
      expect(JSON.stringify(result)).not.toMatch(/ticket_(id|title|number|closed|assigned_to|assignee)/);
    };
    await verifyRedacted();
    await grant(['ticket:read']);
    await narrow({ resource: 'ticket', action: 'read', template: 'selected_boards', ids: [uid()] });
    await verifyRedacted();
    await allowUnrestricted();
    expect(await listMaintenanceOccurrences()).toMatchObject({ occurrences: [{
      ticket_id: ticketId, ticket_title: 'Maintenance ticket', ticket_closed: false, ticket_assigned_to: operator.user_id,
    }] });
  });

  it('T012 checks ticket placement and assignee eligibility and emits assignment activity once', async () => {
    await grant(['asset:read', 'asset:update', 'ticket:read']);
    const assetId = await seedAsset();
    const ticket = await seedTicket();
    const hiddenTicket = await seedTicket(clientB);
    const hiddenOccurrence = await seedOccurrence(assetId, { ticket: hiddenTicket });
    const { occurrenceId } = await seedOccurrence(assetId, { ticket });
    const unlinked = await seedOccurrence(assetId);
    const otherAsset = await seedAsset(clientB);
    const hiddenUnlinked = await seedOccurrence(otherAsset);
    const hiddenLinked = await seedOccurrence(otherAsset, { ticket });
    const assignee = await createUser(state.db, tenant);
    expect(await setOccurrenceTicketAssignee(occurrenceId, assignee))
      .toHaveProperty('permissionError', 'Permission denied: Cannot update tickets');
    expect(await createOccurrenceTicket(unlinked.occurrenceId, ticket))
      .toHaveProperty('permissionError', 'Permission denied: Cannot create maintenance ticket');
    await grant(['ticket:update']);
    await narrow({ resource: 'asset', action: 'read' }, { resource: 'ticket', action: 'update' });
    const hiddenLinkedResult = await setOccurrenceTicketAssignee(hiddenLinked.occurrenceId, assignee);
    expect(hiddenLinkedResult).toHaveProperty(
      'actionError', 'Asset not found. It may have been deleted. Please refresh and try again.',
    );
    expect(await setOccurrenceTicketAssignee(hiddenUnlinked.occurrenceId, assignee)).toEqual(hiddenLinkedResult);
    await expect(setOccurrenceTicketAssignee(unlinked.occurrenceId, assignee))
      .rejects.toThrow('Occurrence has no linked ticket to assign');
    expect(await setOccurrenceTicketAssignee(hiddenOccurrence.occurrenceId, assignee)).toHaveProperty('actionError');
    expect(await createOccurrenceTicket(unlinked.occurrenceId, hiddenTicket)).toHaveProperty('actionError');
    expect(await table('asset_maintenance_occurrences').where({ occurrence_id: unlinked.occurrenceId }).first('ticket_id')).toEqual({ ticket_id: null });
    expect(await createOccurrenceTicket(unlinked.occurrenceId, ticket)).toMatchObject({ ticket_id: ticket });
    const disallowed = [
      await createUser(state.db, tenant, { is_inactive: true }),
      await createUser(state.db, tenant, { user_type: 'client' }),
      await createUser(state.db, await createTenant(state.db, 'Foreign user')),
    ];
    for (const id of disallowed) {
      expect(await setOccurrenceTicketAssignee(occurrenceId, id))
        .toHaveProperty('messageKey', 'msp/assets:errors.asset.assigneeInvalid');
    }
    expect(await table('tickets').where({ ticket_id: ticket }).first('assigned_to')).toEqual({ assigned_to: null });
    expect(events('TICKET_ASSIGNED')).toHaveLength(0);
    expect(await setOccurrenceTicketAssignee(occurrenceId, assignee)).toBeUndefined();
    expect(await setOccurrenceTicketAssignee(occurrenceId, assignee)).toBeUndefined();
    expect(await table('tickets').where({ ticket_id: ticket }).first('assigned_to')).toEqual({ assigned_to: assignee });
    const { first_name: assigneeName } = await table('users').where({ user_id: assignee }).first('first_name');
    const activity = () => table('ticket_audit_logs').where({ ticket_id: ticket }).orderBy('occurred_at')
      .select('event_type', 'actor_user_id', 'changes');
    const assigned = {
      event_type: 'TICKET_ASSIGNED', actor_user_id: operator.user_id,
      changes: { assigned_to: { old: null, new: assignee, oldLabel: null, newLabel: assigneeName } },
    };
    expect(await activity()).toEqual([assigned]);
    expect(events('TICKET_ASSIGNED')).toHaveLength(1);
    expect(events('TICKET_UPDATED')).toHaveLength(0);
    expect(await setOccurrenceTicketAssignee(occurrenceId, null)).toBeUndefined();
    expect(await table('tickets').where({ ticket_id: ticket }).first('assigned_to')).toEqual({ assigned_to: null });
    expect(await activity()).toEqual([assigned, {
      event_type: 'TICKET_UNASSIGNED', actor_user_id: operator.user_id,
      changes: { assigned_to: { old: assignee, new: null, oldLabel: assigneeName, newLabel: null } },
    }]);
    expect(events('TICKET_ASSIGNED')).toHaveLength(1);
    expect(events('TICKET_UPDATED')).toHaveLength(1);

    // A bundled child locked by its master refuses every assignment, including a repeat of the current one.
    const master = await seedTicket();
    await table('tickets').where({ ticket_id: ticket }).update({ master_ticket_id: master });
    await table('ticket_bundle_settings').insert({ tenant, master_ticket_id: master, mode: 'sync_updates' });
    const lockedTables = ['tickets', 'ticket_resources', 'ticket_audit_logs'];
    const beforeLocked = await snapshot(...lockedTables);
    state.publish.mockClear();
    for (const id of [assignee, null]) {
      expect(await setOccurrenceTicketAssignee(occurrenceId, id))
        .toHaveProperty('messageKey', 'features/tickets:errors.action.bundledAssignmentLocked');
    }
    expect(await snapshot(...lockedTables)).toEqual(beforeLocked);
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('T008 keeps a ticket link internal and inside the asset client, and reveals no hidden ticket', async () => {
    await grant(['asset:update', 'ticket:update']);
    const assetId = await seedAsset(clientA);
    const otherClientTicket = await seedTicket(clientB);
    const attach = (id: string) => createAssetAssociation({
      asset_id: assetId, entity_type: 'ticket', entity_id: id, relationship_type: 'affected',
    });
    expect(await attach(otherClientTicket))
      .toHaveProperty('actionError', 'This asset belongs to a different client than the ticket.');
    state.user = { ...operator, user_type: 'client' };
    expect(await attach(await seedTicket())).toHaveProperty('permissionError');
    state.user = operator;
    // Outside the ticket scope the answer is the one for a missing ticket, not the client mismatch.
    await narrow({ resource: 'ticket', action: 'update' });
    const hidden = await attach(otherClientTicket);
    expect(hidden).toHaveProperty('messageKey', 'msp/assets:errors.asset.ticketNotFound');
    expect(await attach(uid())).toEqual(hidden);
    expect(await table('asset_associations')).toHaveLength(0);
    expect(events('ASSET_ASSIGNED')).toHaveLength(0);
  });

  it('T013 isolates native ingestion, webhook source namespaces and realms', async () => {
    const native = {
      provider: 'datto', integrationId: uid(), externalDeviceId: 'device-1', externalScopeId: 'branch',
      displayName: 'Native device', assetType: 'unknown', lifecycleState: 'online',
    } as const;
    const ingestion = (snapshot: Parameters<typeof ingestNormalizedRmmDeviceSnapshot>[0]['snapshot']) =>
      ingestNormalizedRmmDeviceSnapshot({ tenant, snapshot, resolvedClientId: clientA, knex: state.db });
    const original = await ingestion(native);
    expect(original.action).toBe('created');
    const before = await snapshot('assets', 'tenant_external_entity_mappings');
    const send = (slug: string, lifecycleState: string, realm: string = native.externalScopeId) => assetInboundActions[0].handle(
      { tenant, webhookSlug: slug, deliveryId: uid(), headers: {}, rawBody: null, idempotencyKey: null },
      { external_id: native.externalDeviceId, client_id: clientB, rmm_snapshot: { ...native, externalScopeId: realm, lifecycleState, displayName: 'Webhook device' } },
    );
    expect(await send('datto', 'deleted')).toMatchObject({ success: false });
    expect(await snapshot('assets', 'tenant_external_entity_mappings')).toEqual(before);
    const webhook = await send('datto', 'active');
    expect(webhook).toMatchObject({ success: true, metadata: { action: 'created' } });
    expect(webhook.entityId).not.toBe(original.assetId);
    expect(await send('other-source', 'deleted')).toMatchObject({ success: false });
    const beforeOtherRealm = await snapshot('assets', 'tenant_external_entity_mappings');
    expect(await send('datto', 'deleted', 'other-branch')).toMatchObject({ success: false });
    expect(await snapshot('assets', 'tenant_external_entity_mappings')).toEqual(beforeOtherRealm);
    const otherRealm = await send('datto', 'active', 'other-branch');
    expect(otherRealm).toMatchObject({ success: true, metadata: { action: 'created' } });
    expect(otherRealm.entityId).not.toBe(webhook.entityId);
    const otherRealmMapping = await table('tenant_external_entity_mappings').where({
      alga_entity_id: otherRealm.entityId, external_realm_id: 'other-branch',
    }).first();
    expect(otherRealmMapping).toBeDefined();
    expect(await send('datto', 'deleted')).toMatchObject({ success: true, entityId: webhook.entityId });
    expect(await table('assets').where({ asset_id: webhook.entityId }).first('status')).toEqual({ status: 'retired' });
    expect(await table('assets').where({ asset_id: otherRealm.entityId }).first('status')).toEqual({ status: 'active' });
    expect(await table('tenant_external_entity_mappings').where({ id: otherRealmMapping.id }).first()).toEqual(otherRealmMapping);
    expect(await table('assets').where({ asset_id: original.assetId }).first('status')).toEqual({ status: 'active' });
    expect(await ingestion({ ...native, displayName: 'Native refresh' })).toMatchObject({ action: 'updated', assetId: original.assetId });
  });

  it('T014 checks asset association ownership and document update and delete policy', async () => {
    await grant(['asset:read', 'asset:update', 'asset:delete', 'document:read', 'document:create', 'document:delete']);
    const assetId = await seedAsset(clientB);
    const doc = await saveAssetNote(assetId, []) as { document_id: string };
    const row = await table('document_associations').where(doc).first('association_id');
    const otherDoc = { document_id: uid() };
    await table('documents').insert({ tenant, ...otherDoc, document_name: 'Other document', created_by: operator.user_id, user_id: operator.user_id });
    const unrelated = [
      { entity_type: 'client', entity_id: clientB },
      { entity_type: 'ticket', entity_id: await seedTicket() },
      { entity_type: 'project', entity_id: await seedProject() },
    ].map(link => ({ tenant, association_id: uid(), ...link, ...otherDoc }));
    await table('document_associations').insert(unrelated);
    const before = await snapshot('document_associations');
    const destination = await seedAsset(clientB);
    const attachment = { entity_id: destination, document_id: doc.document_id };
    for (const link of unrelated) expect(await removeDocumentFromAsset(link.association_id)).toHaveProperty('permissionError');
    expect(await associateDocumentWithAsset(attachment)).toHaveProperty('permissionError');
    await grant(['document:update']);
    await narrow({ resource: 'document', action: 'delete' }, { resource: 'document', action: 'update' });
    expect(await associateDocumentWithAsset(attachment)).toHaveProperty('permissionError');
    expect(await removeDocumentFromAsset(row.association_id)).toHaveProperty('permissionError');
    await allowUnrestricted();
    await narrow({ resource: 'asset', action: 'delete' });
    expect(await removeDocumentFromAsset(row.association_id)).toHaveProperty('permissionError');
    expect(await snapshot('document_associations')).toEqual(before);
    await allowUnrestricted();
    expect(await removeDocumentFromAsset(row.association_id)).toBeUndefined();
    expect(await table('document_associations').where(doc)).toHaveLength(0);
    expect(await table('document_associations').where(otherDoc)).toHaveLength(3);
    expect(await associateDocumentWithAsset(attachment))
      .toMatchObject({ ...attachment, entity_type: 'asset' });
  });

  it('T015 selects asset:delete for single, bulk, association, and both schedule deletion branches', async () => {
    await grant(['asset:read', 'asset:update', 'asset:delete', 'ticket:update']);
    const assetId = await seedAsset(clientB);
    const [ticketId, bulkId] = await Promise.all([seedTicket(), seedAsset(clientB)]);
    await table('asset_associations').insert({ tenant, asset_id: assetId, entity_id: ticketId, entity_type: 'ticket', created_by: operator.user_id });
    const { scheduleId } = await seedOccurrence(assetId);
    const { scheduleId: archivalId } = await seedOccurrence(assetId, { status: 'completed' });
    await table('asset_maintenance_history').insert({
      tenant, schedule_id: archivalId, asset_id: assetId, maintenance_type: 'inspection',
      description: 'Past inspection', maintenance_data: {}, performed_at: new Date(), performed_by: operator.user_id,
    });
    await narrow({ resource: 'asset', action: 'delete' });
    const names = ['assets', 'asset_associations', 'asset_maintenance_schedules', 'asset_maintenance_occurrences'];
    const before = await snapshot(...names);
    expect(await deleteAsset(assetId)).toMatchObject({ success: false });
    expect(await bulkDeleteAssets([bulkId])).toMatchObject({ succeeded: 0, failed: 1 });
    expect(await removeAssetAssociation(assetId, ticketId, 'ticket')).toHaveProperty('permissionError');
    expect(await deleteMaintenanceSchedule(scheduleId)).toHaveProperty('permissionError');
    expect(await deleteMaintenanceSchedule(archivalId)).toHaveProperty('permissionError');
    expect(await snapshot(...names)).toEqual(before);
    await allowUnrestricted();
    expect(await removeAssetAssociation(assetId, ticketId, 'ticket')).toBeUndefined();
    expect(await deleteMaintenanceSchedule(scheduleId)).toBeUndefined();
    expect(await deleteMaintenanceSchedule(archivalId)).toBeUndefined();
    expect(await table('asset_maintenance_schedules').where({ schedule_id: archivalId }).first('archived_at'))
      .toEqual({ archived_at: expect.any(Date) });
    expect(await bulkDeleteAssets([bulkId])).toMatchObject({ succeeded: 1 });
    await deleteAsset(assetId);
    expect(await table('assets')).toHaveLength(0);
  });

  it('T016 exercises shared create and transition decisions with a real bundle and REST admission', async () => {
    await grant(['asset:create', 'asset:update', 'asset:read']);
    const assetId = await seedAsset();
    await narrow({ resource: 'asset', action: 'create' }, { resource: 'asset', action: 'update' });
    const context = await createAssetReadContext(state.db, tenant, operator);
    expect(await authorizeAssetCreate(state.db, context, { clientId: clientA })).toBe(true);
    expect(await authorizeAssetCreate(state.db, context, { clientId: clientB })).toBe(false);
    expect(await authorizeAssetTransition(state.db, context, {
      current: { id: assetId, clientId: clientA }, proposed: { clientId: clientB },
    })).toBe(false);
    expect(await authorizeAssetTransition(state.db, context, {
      current: { id: assetId, clientId: clientB }, proposed: { clientId: clientA },
    })).toBe(false);

    const portal = await createAssetReadContextWithRules(state.db, {
      ...context.subject, userType: 'client', clientId: clientA,
    }, []);
    expect(await authorizeAssetCreate(state.db, portal, { clientId: clientA })).toBe(true);
    expect(await authorizeAssetCreate(state.db, portal, { clientId: clientB })).toBe(false);

    const assigned = await createAssetReadContextWithRules(state.db, context.subject, [{
      id: uid(), resource: 'asset', action: 'update', templateKey: 'assigned',
    }]);
    const current = { id: assetId, clientId: clientA, assignedUserIds: [operator.user_id] };
    expect(await authorizeAssetTransition(state.db, assigned, { current, proposed: { clientId: clientB } })).toBe(true);
    expect(await authorizeAssetTransition(state.db, assigned, { current, proposed: { assignedUserIds: [] } })).toBe(false);

    const controller = new ApiAssetController();
    const request = (method: string, data: Record<string, unknown>, id?: string) => {
      const req = new NextRequest(`http://example.test/api/v1/assets${id ? `/${id}` : ''}`, {
        method, body: JSON.stringify(data),
      });
      Object.assign(req, { context: { tenant, user: operator, userId: operator.user_id, db: state.db } });
      return req;
    };
    expect((await controller.create(request('POST', assetInput(clientB)))).status).toBe(404);
    expect((await controller.update(request('PUT', { client_id: clientB }, assetId), { id: assetId })).status).toBe(404);
    expect(await table('assets').where({ asset_id: assetId }).first('client_id')).toEqual({ client_id: clientA });
  });
});
