/**
 * T003 (S3, F006): the integration find-or-create contact path goes through the shared create command.
 * `createOrFindIntegrationContactByEmail` (and its wrapper `createOrFindContact`) require `contact:create`,
 * respect the caller's client scope, and never name a client the caller cannot read.
 * Real DB, real kernel, real bundle service; only the session and the coarse RBAC grant are stood in for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

const rbac = vi.hoisted(() => ({ hasPermission: (async (..._a: unknown[]) => true) as (...a: any[]) => Promise<boolean> }));
const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: (...a: any[]) => rbac.hasPermission(...a),
  getApiKeyUserOverride: () => null,
  getSession: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...a: any[]) => rbac.hasPermission(...a) }));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: async (...args: Parameters<typeof import('@alga-psa/authorization/rbac').hasPermission>) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return hasPermission(args[0] as import('@alga-psa/types').IUser, args[1], args[2], args[3]);
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { createOrFindIntegrationContactByEmail } from '../../../../../packages/integrations/src/actions/clientLookupActions';
import { createOrFindContact } from '../../../../../packages/integrations/src/actions/email-actions/emailActions';
import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('T003: integration find-or-create contact requires contact:create and client scope', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);
  const ids = { clientA: uuidv4(), clientC: uuidv4(), admin: '', narrowed: '', unrestricted: '' };
  const email = (n: string) => `${n}-${mark}@example.com`;
  const heldByC = email('heldc');
  const clientCName = `Client C ${mark}`;
  const contactCount = async () =>
    Number((await db('contacts').where({ tenant }).count('* as n').first() as any).n);
  const rows = async (e: string) =>
    Number((await db('contacts').where({ tenant, email: e }).count('* as n').first() as any).n);

  const actAs = (userId: string, canCreate = true) => {
    ref.tenant = tenant;
    ref.user = { user_id: userId, user_type: 'internal', tenant, email: `${userId}@example.com` };
    rbac.hasPermission = async (_u: unknown, resource: string, action: string) =>
      canCreate || !(resource === 'contact' && action === 'create');
  };
  const run = <T>(fn: () => Promise<T>) => runWithTenant(tenant, fn);
  const call = (e: string, clientId: string) =>
    run(() => createOrFindIntegrationContactByEmail({ email: e, clientId, name: 'Finder' }));
  const permissionDenied = {
    actionError: 'You do not have permission to create contacts for this client',
    messageKey: 'msp/integrations:errors.clientLookup.permissionDenied',
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Integration contact ${mark}`);
    ids.admin = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    ids.narrowed = await createUser(db, tenant, { user_type: 'internal', first_name: 'Nora', last_name: 'Narrowed' });
    ids.unrestricted = await createUser(db, tenant, { user_type: 'internal', first_name: 'Uma', last_name: 'Unrestricted' });

    await db('clients').insert({ tenant, client_id: ids.clientA, client_name: `Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false });
    await db('clients').insert({ tenant, client_id: ids.clientC, client_name: clientCName, billing_cycle: 'monthly', is_tax_exempt: false });
    await db('contacts').insert({ tenant, contact_name_id: uuidv4(), full_name: `Held ${mark}`, client_id: ids.clientC, email: heldByC, is_inactive: false });

    const bundle = await createAuthorizationBundle(db, { tenant, name: `client-a-${mark}`, actorUserId: ids.admin });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'contact', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] }, actorUserId: ids.admin,
    });
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: ids.narrowed, actorUserId: ids.admin });
  }, 900_000);

  afterAll(async () => {
    if (!db) return;
    try { await db('contacts').where({ tenant }).del(); } catch { /* disposable tenant */ }
    await db.destroy();
  }, 120_000);

  it('(a) refuses a caller without contact:create and writes no contact row', async () => {
    actAs(ids.unrestricted, false);
    const before = await contactCount();
    const fresh = email('nocreate');
    expect(await call(fresh, ids.clientA)).toEqual(permissionDenied);
    expect(await rows(fresh)).toBe(0);
    expect(await contactCount()).toBe(before);
  });

  it('(b) refuses a restricted caller for a client outside their scope, writes nothing and names no client', async () => {
    actAs(ids.narrowed);
    const before = await contactCount();
    const fresh = email('outscope');
    const result = await call(fresh, ids.clientC);
    expect(result).toEqual(permissionDenied);
    expect(JSON.stringify(result)).not.toContain(clientCName);
    expect(await contactCount()).toBe(before);
  });

  it('(c) succeeds for a permitted caller: isNew true, then isNew false on a repeat call', async () => {
    actAs(ids.narrowed);
    const e = email('ok');
    const first = await call(e, ids.clientA) as any;
    expect(first.isNew).toBe(true);
    expect(first.contact.email).toBe(e);
    expect(first.contact.client_name).toBe(`Client A ${mark}`);
    const second = await call(e, ids.clientA) as any;
    expect(second.isNew).toBe(false);
    expect(second.contact.contact_name_id).toBe(first.contact.contact_name_id);
    expect(second.contact.client_name).toBe(`Client A ${mark}`);
    expect(await rows(e)).toBe(1);
  });

  it('(d) a restricted caller hitting an email held by an out-of-scope client gets the generic error with no client name', async () => {
    actAs(ids.narrowed);
    const result = await call(heldByC, ids.clientA);
    expect(result).toEqual({
      actionError: 'This email is already associated with another client',
      messageKey: 'msp/integrations:errors.clientLookup.emailOnAnotherClient',
    });
    expect(JSON.stringify(result)).not.toContain(clientCName);
    expect(await rows(heldByC)).toBe(1);
  });

  it('an unrestricted caller keeps the named-client message', async () => {
    actAs(ids.unrestricted);
    expect(await call(heldByC, ids.clientA)).toEqual({
      actionError: `This email is already associated with ${clientCName}`,
      messageKey: 'msp/integrations:errors.clientLookup.emailOnAnotherClientNamed',
      messageParams: { clientName: clientCName },
    });
  });

  it('createOrFindContact passes a refusal through and creates nothing', async () => {
    actAs(ids.unrestricted, false);
    const before = await contactCount();
    const result = await run(() => createOrFindContact({ email: email('wrapper'), name: 'W', client_id: ids.clientA } as any));
    expect(result).toEqual(permissionDenied);
    expect(await contactCount()).toBe(before);
  });

  it('createOrFindContact still returns the workflow shape for a permitted caller', async () => {
    actAs(ids.narrowed);
    const e = email('wrapper-ok');
    const result = await run(() => createOrFindContact({ email: e, name: 'W', client_id: ids.clientA } as any)) as any;
    expect(result).toMatchObject({ email: e, client_id: ids.clientA, is_new: true });
  });

  it('neither export remains in the pinned permission-coverage gaps', () => {
    const pinned = readFileSync(
      path.resolve(__dirname, '../../unit/product/support/permissionCoveragePinned.ts'), 'utf8');
    expect(pinned).not.toContain('createOrFindIntegrationContactByEmail');
    expect(pinned).not.toContain('export: "createOrFindContact"');
  });
});
