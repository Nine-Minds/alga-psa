import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

/**
 * S4 repair: `addDocument` stores the `is_client_visible` main stored for every author kind. Without
 * `is_client_visible: true` that is `false`, including for a client-portal author whose creation default is
 * `requester`; with `true` it is `requester`. The audience stored beside it always matches. Seat resolution, the
 * rule and both stored columns are real; auth and the connection are stubbed, the co-managed capability is served.
 */
const state = vi.hoisted(() => ({ user: null as any, knex: null as any, tenant: '' }));
vi.mock('@alga-psa/core/capability', async (orig) => ({
  ...(await orig<typeof import('@alga-psa/core/capability')>()),
  serves: vi.fn(async () => ({ served: true })),
}));
vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: state.knex, tenant: state.tenant })),
}));
vi.mock('@alga-psa/auth', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth')),
  withAuth: (action: any) => (...args: any[]) => action(state.user, { tenant: state.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

describe('addDocument stores main\'s is_client_visible for every author kind (integration)', () => {
  let knex: Knex;
  let tenant: string;
  let clientId: string;
  let staffUser: any;
  let seatUser: any;
  let portalUser: any;
  let arrangementId: string;
  const documentIds: string[] = [];
  const t = (table: string) => tenantDb(knex, tenant).table(table);
  let addDocument: typeof import('@alga-psa/documents/actions').addDocument;

  async function add(user: any, extra: Record<string, unknown> = {}) {
    state.user = user;
    const result: any = await addDocument({
      document_name: `add-audience-${randomUUID()}`, user_id: user.user_id, created_by: user.user_id,
      order_number: 0, type_id: null, ...extra,
    } as any);
    if (result?._id) documentIds.push(result._id);
    return { result, row: result?._id ? await t('documents').where({ document_id: result._id }).first('audience', 'is_client_visible') : undefined };
  }

  beforeAll(async () => {
    knex = await createTestDbConnection();
    const found = await tenantDb(knex, '__test_discovery__').unscoped('clients as c', 'test discovery')
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_arrangements ar WHERE ar.tenant = c.tenant AND ar.client_id = c.client_id AND ar.state <> 'ended')`)
      .whereRaw(`(SELECT count(*) FROM users u WHERE u.tenant = c.tenant AND u.user_type = 'internal') >= 2`)
      .select('c.tenant', 'c.client_id').first() as { tenant: string; client_id: string } | undefined;
    if (!found) throw new Error('fixture: need a tenant with a client and two internal users');
    tenant = found.tenant; clientId = found.client_id;
    state.knex = knex; state.tenant = tenant;
    ({ addDocument } = await import('@alga-psa/documents/actions'));
    const users = await t('users').where({ user_type: 'internal' })
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_assignments sa WHERE sa.tenant = users.tenant AND sa.user_id = users.user_id AND sa.state <> 'revoked')`)
      .orderBy('user_id').limit(2);
    if (users.length < 2) throw new Error('fixture: two free internal users are required');
    [staffUser, seatUser] = users;
    portalUser = { ...staffUser, user_type: 'client' };

    arrangementId = randomUUID();
    await t('co_managed_seat_arrangements').insert({ tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active' });
    await knex.transaction(async trx => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: seatUser.user_id }, CO_MANAGED_SEAT_RESOLVER_ID);
      await tenantDb(trx, tenant).table('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: seatUser.user_id, state: 'active' });
    });
    seatUser = await t('users').where({ user_id: seatUser.user_id }).first();
  });

  afterAll(async () => {
    if (!knex) return;
    if (tenant) {
      if (documentIds.length) await t('documents').whereIn('document_id', documentIds).delete();
      if (arrangementId) {
        await t('co_managed_seat_assignments').where({ arrangement_id: arrangementId }).delete();
        await t('authorization_resolver_subjects').where({ resolver_id: CO_MANAGED_SEAT_RESOLVER_ID, user_id: seatUser.user_id }).delete();
        await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).delete();
      }
    }
    await knex.destroy();
  });

  it('client-portal author without is_client_visible: stored false with organization_private (main stored false)', async () => {
    expect((await add(portalUser)).row).toEqual({ audience: 'organization_private', is_client_visible: false });
    expect((await add(portalUser, { is_client_visible: false })).row).toEqual({ audience: 'organization_private', is_client_visible: false });
  });

  it('client-portal author with is_client_visible: true stores requester', async () => {
    expect((await add(portalUser, { is_client_visible: true })).row).toEqual({ audience: 'requester', is_client_visible: true });
  });

  it('staff: organization_private without the flag, requester with it', async () => {
    expect((await add(staffUser)).row).toEqual({ audience: 'organization_private', is_client_visible: false });
    expect((await add(staffUser, { is_client_visible: true })).row).toEqual({ audience: 'requester', is_client_visible: true });
  });

  it('seat technician: shared_it without the flag, requester with it', async () => {
    expect((await add(seatUser)).row).toEqual({ audience: 'shared_it', is_client_visible: false });
    expect((await add(seatUser, { is_client_visible: true })).row).toEqual({ audience: 'requester', is_client_visible: true });
  });

  it('a caller-supplied audience is ignored', async () => {
    expect((await add(staffUser, { audience: 'requester' })).row).toEqual({ audience: 'organization_private', is_client_visible: false });
  });
});
