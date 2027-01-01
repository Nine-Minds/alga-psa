/**
 * Co-managed seat contact create, slice S7 (F010 / F011 / T007) on real Postgres.
 *
 * Nothing about permissions is mocked. The technician is a real internal user with a real seat arrangement and an
 * active assignment, holding a role with `contact:create` and `contact:read`; RBAC and the authorization kernel
 * (seat rules, `seatWriteAdmission`) run against their rows. Only the session is injected. The write is the
 * contact form action (`addContact`), which goes through the one contact create command.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
const session = vi.hoisted(() => ({ user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));
// The session only. `hasPermission` stays the real one and reads the principal's role rows.
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: vi.fn() })),
  ServerEventPublisher: class {},
}));
vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import '@alga-psa/co-managed/capability';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { coManagedSeatParticipants } from '@alga-psa/co-managed/seatCapability';
import { createCoManagedSeatArrangement, revokeCoManagedSeatAssignment } from '@alga-psa/co-managed';
import { admitCoManagedSeatRole } from '@alga-psa/co-managed/seatRole';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { tenantDb } from '@alga-psa/db';
import { addContact } from '../../../../packages/clients/src/actions/contact-actions/contactActions';
import { importContactRows } from '../../../test-utils/recordsImportHarness';
import { createCloseRulesFixture, type CloseRulesFixture } from './helpers/closeRulesFixture';

const HOOK_TIMEOUT = 240_000;
const DAY = 86_400_000;

let db: Knex;
let fixture: CloseRulesFixture;
let mspUser: any;
let technician: any;
let arrangementId: string;
let otherClientId: string;
let otherClientName: string;
let heldEmail: string;
let holderName: string;
const mark = randomUUID().slice(0, 8);

const tenant = () => fixture.tenantId;
const email = (label: string) => `s7-${label}-${mark}@example.com`;
const contactCount = async (e: string) =>
  Number((await db('contacts').where({ tenant: tenant(), email: e }).count('* as n').first())!.n);

async function principal(userId: string): Promise<any> {
  const user = await db('users').where({ tenant: dbRef.tenant, user_id: userId }).first();
  const roles = await db('user_roles as ur').join('roles as r', function () {
    this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id');
  }).where({ 'ur.tenant': dbRef.tenant, 'ur.user_id': userId }).select('r.*');
  return { ...user, roles };
}

/**
 * A seat technician of the arrangement: a real user holding the real Seat Technician role and an active assignment.
 * Vitest shuffles test order, and revoking an assignment removes the user's role, so a test that revokes seeds its
 * own technician rather than sharing the one the other cases use.
 */
async function seedTechnician(): Promise<{ principal: any; assignmentId: string }> {
  const userId = randomUUID();
  const assignmentId = randomUUID();
  await db('users').insert({ tenant: tenant(), user_id: userId, username: `s7-${userId.slice(0, 8)}`, first_name: 'Seat', last_name: 'Contact',
    hashed_password: 'not-used', user_type: 'internal', email: `s7-${userId.slice(0, 8)}@example.com` });
  await db.transaction(async (trx) => {
    // The real Seat Technician role, as seat admission writes it: the grant under test is the role's own.
    const roleId = await admitCoManagedSeatRole(trx, tenant());
    await trx('user_roles').insert({ tenant: tenant(), user_id: userId, role_id: roleId });
    const held = await trx('role_permissions as rp')
      .join('permissions as p', function () { this.on('p.tenant', 'rp.tenant').andOn('p.permission_id', 'rp.permission_id'); })
      .where({ 'rp.tenant': tenant(), 'rp.role_id': roleId, 'p.resource': 'contact', 'p.action': 'create', 'p.msp': true }).first();
    expect(held, 'the Seat Technician role holds contact:create').toBeTruthy();
    await retainBuiltinResolverSubject(trx, { tenant: tenant(), userId }, CO_MANAGED_SEAT_RESOLVER_ID);
    await trx('co_managed_seat_assignments').insert({ tenant: tenant(), assignment_id: assignmentId, arrangement_id: arrangementId,
      user_id: userId, state: 'active' });
  });
  return { principal: await principal(userId), assignmentId };
}

async function create(user: any, fields: { email: string; client_id?: string | null }) {
  session.user = user;
  try {
    return await addContact({ full_name: `S7 ${mark}`, ...fields } as any);
  } finally {
    session.user = null;
  }
}

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName: 's7_seat_contact_create_test' });
  registerCapabilityParticipation('co-managed-seat', ({ tenantIds }) => coManagedSeatParticipants(tenantIds, db));
  process.env.CAPABILITY_CACHE_TTL_MS = '0';
  dbRef.knex = db;

  const admin = await tenantDb(db, '__test_discovery__')
    .unscoped('users as u', 'test discovery of the seeded MSP administrator for seat contact create integration')
    .join('user_roles as ur', function () { this.on('ur.tenant', 'u.tenant').andOn('ur.user_id', 'u.user_id'); })
    .join('roles as r', function () { this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id'); })
    .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
    .select('u.tenant', 'u.user_id')
    .first();
  expect(admin).toBeTruthy();
  dbRef.tenant = admin.tenant;
  mspUser = await principal(admin.user_id);
  fixture = await createCloseRulesFixture(db, admin.tenant, admin.user_id);

  otherClientId = randomUUID();
  otherClientName = `S7 other client ${otherClientId.slice(0, 8)}`;
  const ownClient = await db('clients').where({ tenant: tenant(), client_id: fixture.clientId }).first();
  await db('clients').insert({ ...ownClient, client_id: otherClientId, client_name: otherClientName });
  heldEmail = email('held');
  holderName = `S7 Holder ${mark}`;
  const ownContact = await db('contacts').where({ tenant: tenant(), contact_name_id: fixture.contactId }).first();
  await db('contacts').insert({ ...ownContact, contact_name_id: randomUUID(), client_id: otherClientId,
    full_name: holderName, email: heldEmail });

  await db('co_managed_entitlements').insert({ tenant: tenant(), source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
    verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY) });
  const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: tenant(), clientId: fixture.clientId,
    operationId: randomUUID(), seats: 2 });
  arrangementId = arrangement.arrangement_id;

  technician = (await seedTechnician()).principal;
}, HOOK_TIMEOUT);

afterAll(async () => {
  delete process.env.CAPABILITY_CACHE_TTL_MS;
  await db?.destroy().catch(() => undefined);
});

describe('a seat technician creates a contact through the contact form action (F010 / F011)', () => {
  it('succeeds for the arrangement\'s client', async () => {
    const e = email('own');
    const result = await create(technician, { email: e, client_id: fixture.clientId });
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(await db('contacts').where({ tenant: tenant(), email: e }).first()).toMatchObject({ client_id: fixture.clientId });
  }, HOOK_TIMEOUT);

  it('is refused for another client, and writes nothing', async () => {
    const e = email('other');
    const result = await create(technician, { email: e, client_id: otherClientId });
    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).not.toContain(otherClientId);
    expect(await contactCount(e)).toBe(0);
  }, HOOK_TIMEOUT);

  it('is refused with no client, and writes nothing', async () => {
    const e = email('none');
    const result = await create(technician, { email: e, client_id: null });
    expect(result).toMatchObject({ success: false });
    expect(await contactCount(e)).toBe(0);
  }, HOOK_TIMEOUT);

  it('returns the generic duplicate result for an email held at another client, naming neither contact nor client', async () => {
    const result: any = await create(technician, { email: heldEmail, client_id: fixture.clientId });
    expect(result).toMatchObject({ success: false });
    const text = JSON.stringify(result);
    expect(text).toMatch(/already in use/i);
    expect(text).not.toContain(otherClientName);
    expect(text).not.toContain(otherClientId);
    expect(text).not.toContain(holderName);
    expect(await contactCount(heldEmail)).toBe(1);
  }, HOOK_TIMEOUT);

  it('is refused after the assignment is revoked (seatWriteAdmission)', async () => {
    const e = email('revoked');
    // Control: the same create succeeds first, so the refusal is the revoke's.
    const revokable = await seedTechnician();
    expect(await create(revokable.principal, { email: email('before-revoke'), client_id: fixture.clientId })).toMatchObject({ success: true });
    await revokeCoManagedSeatAssignment(db, { sponsorTenant: tenant(), assignmentId: revokable.assignmentId, arrangementId });
    const result = await create(revokable.principal, { email: e, client_id: fixture.clientId });
    expect(result).toMatchObject({ success: false });
    expect(await contactCount(e)).toBe(0);
  }, HOOK_TIMEOUT);
});

describe('a seat technician runs the contact CSV import (skip-existing mode)', () => {
  it('creates the contact of the arrangement\'s client, and writes nothing for another client', async () => {
    const own = email('import-own');
    const other = email('import-other');
    const seat = (await seedTechnician()).principal;
    const otherTags = `s7-other-tag-${mark}`;
    const rows = [
      { full_name: `S7 import own ${mark}`, email: own, phone_number: '+12125550141', client_id: fixture.clientId },
      { full_name: `S7 import other ${mark}`, email: other, phone_number: '+12125550142', client_id: otherClientId, tags: otherTags },
    ];

    // The real import (createRecordsImport, prepare, apply) as the seat; update-existing is off.
    const results = await importContactRows(db, { tenant: tenant(), userId: seat.user_id }, rows, false);
    expect(results).toHaveLength(2);

    // The own-client row is written, at the arrangement's client.
    expect(await db('contacts').where({ tenant: tenant(), email: own }).first()).toMatchObject({ client_id: fixture.clientId });

    // The other-client row writes no contact, no phone row and no tag.
    expect(await contactCount(other)).toBe(0);
    expect(await db('contacts').where({ tenant: tenant(), client_id: otherClientId }).whereIn('full_name', [rows[1].full_name]).count('* as n').first())
      .toMatchObject({ n: '0' });
    expect(await db('contact_phone_numbers').where({ tenant: tenant(), phone_number: '+12125550142' }).count('* as n').first()).toMatchObject({ n: '0' });
    expect(await db('tag_definitions').where({ tenant: tenant() }).whereIn('tag_text', [otherTags]).count('* as n').first()).toMatchObject({ n: '0' });

    // The result reports that row as refused, and names neither the other client nor its id.
    const refused = results.find((r) => !r.success && r.contact === null);
    expect(refused, JSON.stringify(results.map((r) => r.message))).toBeTruthy();
    expect(results.filter((r) => r.success)).toHaveLength(1);
    const text = JSON.stringify(results.map((r) => r.message));
    expect(text).not.toContain(otherClientId);
    expect(text).not.toContain(otherClientName);
    expect(text).not.toContain(holderName);
  }, HOOK_TIMEOUT);
});

describe('control: an ordinary MSP user', () => {
  it('creates a contact for any client', async () => {
    for (const [label, clientId] of [['msp-own', fixture.clientId], ['msp-other', otherClientId]] as const) {
      const e = email(label);
      const result = await create(mspUser, { email: e, client_id: clientId });
      expect(result, JSON.stringify(result)).toMatchObject({ success: true });
      expect(await db('contacts').where({ tenant: tenant(), email: e }).first()).toMatchObject({ client_id: clientId });
    }
  }, HOOK_TIMEOUT);
});
