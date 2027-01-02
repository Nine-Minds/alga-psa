import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import pg from 'pg';

import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { TICKET_STATUS_FILTER_ALL } from '@alga-psa/tickets/lib';
import type { ITicketListFilters } from '@alga-psa/types';
import { loadTicketCandidates, ticketSmartSearch } from '../../../../ee/server/src/services/smartSearch/entities/ticket';
import { runSmartSearch } from '../../../../ee/server/src/services/smartSearch/runSmartSearch';
import * as typesafeClient from '../../../../ee/server/src/services/smartSearch/typesafeClient';
import { scoreBatch } from '../../../../ee/server/src/services/smartSearch/scoreBatch';
import { hiddenTicketFields } from '@alga-psa/tickets/lib/ticketFieldProjection';
import { runWithTenant } from '@alga-psa/db';
import * as bundleService from '@alga-psa/authorization/bundles/service';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { getTicketReadTargetsByIds } from '@alga-psa/tickets/actions/optimizedTicketActions';

/**
 * Chip tag hydration (T019, T020): list rows and expanded bundle children carry contact_tags and
 * client_tags restricted to the caller audience's display rules, in rule order.
 *
 * Fixture: client c1 tagged VIP (ruled) and Gold (unruled); contact k1 tagged VIP (ruled) and
 * Billing (unruled); contact k2 untagged. Internal rules: contact [VIP], client [VIP]. No client rules.
 *   A  c1/k1      B  c1/k2      M master (c1/k2) with child CH (c1/k1, ticket tag urgent)
 */

const authMocks = vi.hoisted(() => ({
  user: null as any,
  tenant: null as string | null,
  hasPermission: vi.fn(),
  scheduleJobAt: vi.fn(),
  cancelScheduledJob: vi.fn().mockResolvedValue(true),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) =>
    action(authMocks.user, { tenant: authMocks.tenant }, ...args),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn((...args: any[]) => authMocks.hasPermission(...args)),
}));
vi.mock('@alga-psa/auth/rbac', async () =>
  (await import('../../../test-utils/rbacStandIn')).rbacStandIn((...args: any[]) => authMocks.hasPermission(...args)));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: vi.fn().mockResolvedValue(null),
  getUserAvatarUrl: vi.fn().mockResolvedValue(null),
  getClientLogoUrlsBatch: vi.fn().mockResolvedValue(new Map()),
  getEntityImageUrlsBatch: vi.fn().mockResolvedValue(new Map()),
}));

const describeDb = await describeWithDb();

type OptimizedActions = typeof import('@alga-psa/tickets/actions/optimizedTicketActions');
let optimized: OptimizedActions;
let db: Knex;

const ids = { tenant: uuidv4(), actor: uuidv4(), c1: uuidv4(), k1: uuidv4(), k2: uuidv4(), A: uuidv4(), B: uuidv4(), C: uuidv4(), M: uuidv4(), CH: uuidv4() };
const defs = {
  contactVip: uuidv4(), contactBilling: uuidv4(), clientVip: uuidv4(), clientGold: uuidv4(), urgent: uuidv4(),
};

const base: ITicketListFilters = {
  boardFilterState: 'all',
  statusId: TICKET_STATUS_FILTER_ALL,
  showOpenOnly: false,
  bundleView: 'individual',
};

async function seed() {
  const { tenant, actor } = ids;
  await db('tenants').insert({ tenant, client_name: `Chips ${tenant.slice(0, 8)}`, email: `chips-${tenant.slice(0, 8)}@example.com`, product_code: 'psa' });
  await db('users').insert({
    tenant, user_id: actor, username: `actor-${actor.slice(0, 8)}`, hashed_password: 'not-used',
    email: `actor-${actor.slice(0, 8)}@example.com`, first_name: 'Actor', last_name: 'Chips',
    user_type: 'internal', is_inactive: false, timezone: 'UTC',
  });
  const board = uuidv4();
  const status = uuidv4();
  const priority = uuidv4();
  await db('boards').insert({ tenant, board_id: board, board_name: 'B', is_default: true, is_inactive: false });
  await db('statuses').insert({ tenant, status_id: status, board_id: board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, created_by: actor, order_number: 10 });
  await db('priorities').insert({ tenant, priority_id: priority, priority_name: 'High', created_by: actor, order_number: 10 });
  await db('clients').insert({ tenant, client_id: ids.c1, client_name: 'Client One', is_inactive: false });
  await db('contacts').insert([
    { tenant, contact_name_id: ids.k1, client_id: ids.c1, full_name: 'Kay One', email: 'k1@example.com' },
    { tenant, contact_name_id: ids.k2, client_id: ids.c1, full_name: 'Kay Two', email: 'k2@example.com' },
  ]);
  await db('tag_definitions').insert([
    { tenant, tag_id: defs.contactVip, tag_text: 'VIP', tagged_type: 'contact', background_color: '#fef3c7', text_color: '#92400e' },
    { tenant, tag_id: defs.contactBilling, tag_text: 'Billing', tagged_type: 'contact' },
    { tenant, tag_id: defs.clientVip, tag_text: 'VIP', tagged_type: 'client' },
    { tenant, tag_id: defs.clientGold, tag_text: 'Gold', tagged_type: 'client' },
    { tenant, tag_id: defs.urgent, tag_text: 'urgent', tagged_type: 'ticket' },
  ]);
  await db('tag_mappings').insert([
    { tenant, tag_id: defs.contactVip, tagged_id: ids.k1, tagged_type: 'contact' },
    { tenant, tag_id: defs.contactBilling, tagged_id: ids.k1, tagged_type: 'contact' },
    { tenant, tag_id: defs.clientVip, tagged_id: ids.c1, tagged_type: 'client' },
    { tenant, tag_id: defs.clientGold, tagged_id: ids.c1, tagged_type: 'client' },
  ]);
  await db('tag_display_rules').insert([
    { tenant, tagged_type: 'contact', audience: 'internal', tag_id: defs.contactVip, position: 0 },
    { tenant, tagged_type: 'client', audience: 'internal', tag_id: defs.clientVip, position: 0 },
  ]);
  const t = (id: string, n: number, contact: string, extra: Record<string, unknown> = {}) => ({
    tenant, ticket_id: id, ticket_number: `CH-${n}`, title: `Ticket ${n}`, client_id: ids.c1, contact_name_id: contact,
    board_id: board, status_id: status, priority_id: priority, entered_by: actor,
    entered_at: new Date(Date.UTC(2026, 0, 1, 0, 0, n)), ...extra,
  });
  await db('tickets').insert([
    t(ids.M, 1, ids.k2, { assigned_to: actor }),
    t(ids.A, 2, ids.k1, { title: 'DB-SECRET-TITLE', attributes: { description: 'DB-SECRET-DESCRIPTION', DESCRIPTION: 'SMOKE4050-ATTRIBUTE-DESCRIPTION', title: 'SMOKE4050-ATTRIBUTE-TITLE', status_id: 'SMOKE4050-ATTRIBUTE-STATUS', secret_alias: 'SMOKE4050-SECRET-ALIAS', SECRET_ALIAS: 'SMOKE4050-SECRET-ALIAS-UPPER', visible_alias: 'VISIBLE-CUSTOM-ATTRIBUTE' }, assigned_to: actor }),
    t(ids.B, 3, ids.k2, { attributes: { DESCRIPTION: 'SMOKE4050-B-DESCRIPTION', title: 'SMOKE4050-B-ATTRIBUTE-TITLE', status_id: 'SMOKE4050-B-ATTRIBUTE-STATUS', Secret_Alias: 'SMOKE4050-SECRET-ALIAS-MIXED', visible_alias: 'VISIBLE-B-CUSTOM-ATTRIBUTE' }, assigned_to: actor }),
    t(ids.C, 5, ids.k2, { attributes: { description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE' }, assigned_to: actor }),
  ]);
  await db('tickets').insert(t(ids.CH, 4, ids.k1, { master_ticket_id: ids.M }));
  await db('tag_mappings').insert([
    { tenant, tag_id: defs.urgent, tagged_id: ids.CH, tagged_type: 'ticket' },
    { tenant, tag_id: defs.urgent, tagged_id: ids.M, tagged_type: 'ticket' },
  ]);
  await db('app_search_index').insert({
    tenant, object_type: 'ticket_comment', object_id: uuidv4(), parent_type: 'ticket', parent_id: ids.A,
    title: 'DB secret comment', body: 'DB-SECRET-COMMENT', url: `/tickets/${ids.A}`,
    search_vector: db.raw("to_tsvector('english', ?)", ['DB-SECRET-COMMENT']), source_updated_at: new Date(),
  });
}

describeDb('ticket chip tag hydration (DB)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    optimized = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    await seed();
    authMocks.hasPermission.mockImplementation(async () => true);
    authMocks.tenant = ids.tenant;
    authMocks.user = { user_id: ids.actor, user_type: 'internal', tenant: ids.tenant };
  }, 300000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, 60000);

  const rowsById = async () => {
    const result: any = await optimized.getTicketsForList(base, 1, 50);
    expect(result.tickets).toBeDefined();
    return new Map<string, any>(result.tickets.map((row: any) => [row.ticket_id, row]));
  };

  it('T019: rows carry only the internal-ruled contact and client tags, with colors', async () => {
    const rows = await rowsById();
    const a = rows.get(ids.A);
    expect(a.contact_tags).toEqual([expect.objectContaining({ tag_id: defs.contactVip, tag_text: 'VIP', background_color: '#fef3c7', text_color: '#92400e' })]);
    expect(a.client_tags.map((t: any) => t.tag_text)).toEqual(['VIP']);
    const b = rows.get(ids.B);
    expect(b.contact_tags).toEqual([]);
    expect(b.client_tags.map((t: any) => t.tag_text)).toEqual(['VIP']);
  });

  it('display rules add no database round trips to listing or opening tickets', async () => {
    // Warm module/auth caches before measuring the real PostgreSQL calls across all pools.
    await rowsById();
    await optimized.getConsolidatedTicketData(ids.A);
    const rules = await db('tag_display_rules').where({ tenant: ids.tenant });
    const queries = vi.spyOn(pg.Client.prototype, 'query');
    const read = async () => {
      queries.mockClear();
      const rows = await rowsById();
      const listStatements = queries.mock.calls.length;
      queries.mockClear();
      const detail = await optimized.getConsolidatedTicketData(ids.A);
      const openStatements = queries.mock.calls.length;
      expect(listStatements).toBeGreaterThan(0);
      expect(openStatements).toBeGreaterThan(0);
      expect(detail.ticket.ticket_id).toBe(ids.A);
      return { rows, detail, listStatements, openStatements };
    };
    try {
      const enabled = await read();
      expect(enabled.rows.get(ids.A).contact_tags.map((t: any) => t.tag_id)).toEqual([defs.contactVip]);
      expect(enabled.detail.displayTags.contact.map((t: any) => t.tag_id)).toEqual([defs.contactVip]);
      expect(enabled.detail.displayTags.client.map((t: any) => t.tag_id)).toEqual([defs.clientVip]);
      expect(enabled.detail.contacts.find((c: any) => c.contact_name_id === ids.k1).displayTags)
        .toEqual(enabled.detail.displayTags.contact);
      expect(enabled.detail.contacts.find((c: any) => c.contact_name_id === ids.k2).displayTags).toEqual([]);

      await db('tag_display_rules').where({ tenant: ids.tenant }).del();
      const disabled = await read();
      expect(disabled.detail.displayTags).toEqual({ contact: [], client: [] });
      for (const row of disabled.rows.values()) {
        expect(row.contact_tags).toEqual([]);
        expect(row.client_tags).toEqual([]);
      }
      expect(enabled.listStatements).toBe(disabled.listStatements);
      expect(enabled.openStatements).toBe(disabled.openStatements);
    } finally {
      queries.mockRestore();
      await db('tag_display_rules').where({ tenant: ids.tenant }).del();
      await db('tag_display_rules').insert(rules);
    }
  });

  it('Smart Search hydration removes custom attribute redactions before returning rows and fails closed on unknown names', async () => {
    const redactionUser = uuidv4();
    await db('users').insert({
      tenant: ids.tenant, user_id: redactionUser, username: `redaction-${redactionUser.slice(0, 8)}`,
      email: `redaction-${redactionUser.slice(0, 8)}@example.com`, hashed_password: 'not-used',
      first_name: 'Redaction', last_name: 'Reader', user_type: 'internal', is_inactive: false, timezone: 'UTC',
    });
    await db('tickets').where({ tenant: ids.tenant }).whereIn('ticket_id', [ids.A, ids.B, ids.C]).update({ assigned_to: redactionUser });
    const bundle = await createAuthorizationBundle(db, { tenant: ids.tenant, name: `Smart Search redaction ${uuidv4()}`, actorUserId: ids.actor });
    await createBundleAssignment(db, {
      tenant: ids.tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: redactionUser, actorUserId: ids.actor,
    });
    await upsertBundleRule(db, {
      tenant: ids.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'ticket', action: 'read', templateKey: 'own_or_assigned', constraintKey: 'hide_sensitive_fields',
      config: { redactedFields: ['attributes.secret_alias'] }, position: 0, actorUserId: ids.actor,
    });
    await publishBundleRevision(db, { tenant: ids.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.actor });
    const previousUser = authMocks.user;
    authMocks.user = { user_id: redactionUser, user_type: 'internal', tenant: ids.tenant };
    const originalAttributes = await db('tickets').where({ tenant: ids.tenant }).whereIn('ticket_id', [ids.A, ids.B])
      .select('ticket_id', 'attributes');
    try {
      const authorized = await getTicketReadTargetsByIds([ids.A, ids.B, ids.C]);
      expect(authorized).toHaveLength(3);
      const redactions = new Map(authorized.map(({ id, redactedFields }) => [id, redactedFields]));
      const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
        trx, ids.tenant, authMocks.user, [ids.A, ids.B, ids.C], redactions
      )));
      expect(candidates.map(({ id }) => id)).toEqual(expect.arrayContaining([ids.A, ids.B, ids.C]));
      let scoreRequest: unknown;
      await scoreBatch({ systemOne: async (request: unknown) => {
        scoreRequest = request;
        return { model: 'db-test', answers: {
          c0: { type: 'noul', noul: 0.9 }, c1: { type: 'noul', noul: 0.9 }, c2: { type: 'noul', noul: 0.9 },
        }, usage: { input_tokens: 1 } } as never;
      } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);
      const scorerInput = JSON.stringify(scoreRequest);
      for (const restrictedKey of ['secret_alias', 'SECRET_ALIAS', 'Secret_Alias']) {
        expect(scorerInput).not.toContain(restrictedKey);
      }
      for (const secret of ['SMOKE4050-SECRET-ALIAS', 'SMOKE4050-SECRET-ALIAS-UPPER', 'SMOKE4050-SECRET-ALIAS-MIXED']) {
        expect(scorerInput).not.toContain(secret);
      }
      expect(scorerInput).toContain('DB-C-PERMITTED-DESCRIPTION');

      const candidateSubset = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
        trx, ids.tenant, authMocks.user, [ids.C], redactions
      )));
      expect(candidateSubset).toHaveLength(1);
      let subsetRequest: unknown;
      await scoreBatch({ systemOne: async (request: unknown) => {
        subsetRequest = request;
        return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
      } } as never, ticketSmartSearch.relevance, 'incident', candidateSubset, new AbortController().signal);
      expect(JSON.stringify(subsetRequest)).toContain('DB-C-PERMITTED-DESCRIPTION');
      expect(JSON.stringify(subsetRequest)).not.toContain('SMOKE4050-SECRET-ALIAS');

      const result: any = await ticketSmartSearch.hydrateRows(base, [ids.A, ids.B, ids.C], redactions);
      const serialized = JSON.stringify(result);
      for (const secret of ['SMOKE4050-SECRET-ALIAS', 'SMOKE4050-SECRET-ALIAS-UPPER', 'SMOKE4050-SECRET-ALIAS-MIXED']) {
        expect(serialized).not.toContain(secret);
      }
      for (const row of result.rows) {
        for (const restrictedKey of ['secret_alias', 'SECRET_ALIAS', 'Secret_Alias']) {
          expect(row.attributes).not.toHaveProperty(restrictedKey);
        }
      }
      expect(result.rows).toHaveLength(3);
      expect(result.rows[0]).toMatchObject({ title: 'DB-SECRET-TITLE', ticket_number: 'CH-2', status_name: 'Open' });
      expect(result.rows[0].attributes).toMatchObject({ description: 'DB-SECRET-DESCRIPTION', visible_alias: 'VISIBLE-CUSTOM-ATTRIBUTE' });
      expect(result.rows[1].attributes).toMatchObject({ visible_alias: 'VISIBLE-B-CUSTOM-ATTRIBUTE' });
      expect(result.rows.find((row: any) => row.ticket_id === ids.C).attributes).toMatchObject({ description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE' });
      expect(serialized).toContain('DB-SECRET-TITLE');
      expect(serialized).toContain('Open');

      const qualified: any = await ticketSmartSearch.hydrateRows(base, [ids.A], new Map([[ids.A, ['attributes.title', 'attributes.status_id']]]));
      expect(qualified.rows[0].attributes).toMatchObject({ description: 'DB-SECRET-DESCRIPTION', visible_alias: 'VISIBLE-CUSTOM-ATTRIBUTE' });
      expect(JSON.stringify(qualified)).not.toContain('SMOKE4050-ATTRIBUTE-TITLE');
      expect(JSON.stringify(qualified)).not.toContain('SMOKE4050-ATTRIBUTE-STATUS');

      const qualifiedSubset: any = await ticketSmartSearch.hydrateRows(base, [ids.C], new Map([
        [ids.A, ['attributes.title', 'attributes.status_id']],
        [ids.C, ['attributes.title', 'attributes.status_id']],
      ]));
      expect(qualifiedSubset.rows[0].attributes).toEqual({
        description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE',
      });

      const qualifiedMixed = new Map([
        [ids.A, ['attributes.title', 'attributes.status_id']],
        [ids.C, ['attributes.title', 'attributes.status_id']],
      ]);
      const qualifiedCandidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
        trx, ids.tenant, authMocks.user, [ids.A, ids.C], qualifiedMixed
      )));
      let qualifiedRequest: unknown;
      await scoreBatch({ systemOne: async (request: unknown) => {
        qualifiedRequest = request;
        return { model: 'db-test', answers: {
          c0: { type: 'noul', noul: 0.9 }, c1: { type: 'noul', noul: 0.9 },
        }, usage: { input_tokens: 1 } } as never;
      } } as never, ticketSmartSearch.relevance, 'incident', qualifiedCandidates, new AbortController().signal);
      const qualifiedScorer = JSON.stringify(qualifiedRequest);
      expect(qualifiedScorer).toContain('DB-C-PERMITTED-DESCRIPTION');
      expect(qualifiedScorer).toContain('DB-SECRET-TITLE');
      expect(qualifiedScorer).toContain('Open');
      expect(qualifiedScorer).not.toContain('SMOKE4050-ATTRIBUTE-TITLE');
      expect(qualifiedScorer).not.toContain('SMOKE4050-ATTRIBUTE-STATUS');
      expect(qualifiedScorer).not.toContain('"title":"SMOKE4050-ATTRIBUTE-TITLE"');
      expect(qualifiedScorer).not.toContain('"status_id":"SMOKE4050-ATTRIBUTE-STATUS"');
      const qualifiedHydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.A, ids.C], qualifiedMixed);
      const hydratedA = qualifiedHydrated.rows.find((row: any) => row.ticket_id === ids.A);
      const hydratedC = qualifiedHydrated.rows.find((row: any) => row.ticket_id === ids.C);
      expect(hydratedA).toMatchObject({ title: 'DB-SECRET-TITLE', status_name: 'Open' });
      expect(hydratedA.attributes).not.toHaveProperty('title');
      expect(hydratedA.attributes).not.toHaveProperty('status_id');
      expect(hydratedC).toMatchObject({ title: 'Ticket 5', status_name: 'Open' });
      expect(hydratedC.attributes).toEqual({ description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE' });

      const wildcard: any = await optimized.loadTicketListItemsByIds(base, [ids.A], { [ids.A]: ['attributes.*'] });
      expect(wildcard.tickets[0]).toMatchObject({ ticket_number: 'CH-2', title: 'DB-SECRET-TITLE', attributes: null });
      expect(JSON.stringify(wildcard)).not.toContain('SMOKE4050-SECRET-ALIAS');

      const unknownField: any = await optimized.loadTicketListItemsByIds(base, [ids.A], {
        [ids.A]: ['never_a_ticket_field'],
      });
      expect(unknownField.tickets).toEqual([]);
      expect(JSON.stringify(unknownField)).not.toContain('DB-SECRET-TITLE');
      const qualifiedCustomSubset: any = await optimized.loadTicketListItemsByIds(base, [ids.C], {
        [ids.C]: ['attributes.title', 'attributes.status_id'],
      });
      expect(qualifiedCustomSubset.tickets[0].attributes).toEqual({
        description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE',
      });

      // The published policy remains unchanged while the tenant loses all
      // stored examples of both its unqualified and qualified custom keys.
      for (const row of originalAttributes) {
        const attributes = row.attributes as Record<string, unknown>;
        const stripped = Object.fromEntries(Object.entries(attributes).filter(([key]) =>
          !['secret_alias', 'title', 'status_id'].includes(key.toLowerCase())));
        await db('tickets').where({ tenant: ids.tenant, ticket_id: row.ticket_id }).update({ attributes: stripped });
      }
      const remainingKeys = (await db('tickets').where({ tenant: ids.tenant }).select('attributes'))
        .flatMap((row: { attributes: Record<string, unknown> | null }) => Object.keys(row.attributes ?? {}).map((key) => key.toLowerCase()));
      for (const absent of ['secret_alias', 'title', 'status_id']) expect(remainingKeys).not.toContain(absent);

      const keylessRedactions = new Map([[ids.C, [
        ...(redactions.get(ids.C) ?? []), 'attributes.title', 'attributes.status_id',
      ]]]);
      const keylessCandidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
        trx, ids.tenant, authMocks.user, [ids.C], keylessRedactions
      )));
      expect(keylessCandidates).toHaveLength(1);
      let keylessScoreRequest: unknown;
      await scoreBatch({ systemOne: async (request: unknown) => {
        keylessScoreRequest = request;
        return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
      } } as never, ticketSmartSearch.relevance, 'incident', keylessCandidates, new AbortController().signal);
      const keylessScorerInput = JSON.stringify(keylessScoreRequest);
      expect(keylessScorerInput).toContain('DB-C-PERMITTED-DESCRIPTION');
      expect(keylessScorerInput).toContain('Ticket 5');
      expect(keylessScorerInput).toContain('Open');

      const keylessHydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.C], keylessRedactions);
      expect(keylessHydrated.rows[0]).toMatchObject({
        title: 'Ticket 5', status_name: 'Open',
        attributes: { description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE' },
      });
    } finally {
      authMocks.user = previousUser;
      await db('authorization_bundle_assignments').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundle_rules').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundles').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundles').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      for (const row of originalAttributes) {
        await db('tickets').where({ tenant: ids.tenant, ticket_id: row.ticket_id }).update({ attributes: row.attributes });
      }
      await db('tickets').where({ tenant: ids.tenant }).whereIn('ticket_id', [ids.A, ids.B, ids.C]).update({ assigned_to: ids.actor });
      await db('users').where({ tenant: ids.tenant, user_id: redactionUser }).del();
    }
  });

  it('keeps built-in title and status while redacting same-named attributes in Smart Search and hydration', async () => {
    const redactions = ['attributes.title', 'attributes.status_id'];
    const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
      trx, ids.tenant, authMocks.user, [ids.A], new Map([[ids.A, redactions]])
    )));
    expect(candidates).toHaveLength(1);

    // Capture the request at the scorer boundary, after candidate SQL and candidate assembly.
    let scoreRequest: unknown;
    await scoreBatch({ systemOne: async (request: unknown) => {
      scoreRequest = request;
      return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
    } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);

    const scorerInput = JSON.stringify(scoreRequest);
    expect(scorerInput).toContain('DB-SECRET-TITLE');
    expect(scorerInput).toContain('Open');
    expect(scorerInput).not.toContain('SMOKE4050-ATTRIBUTE-TITLE');
    expect(scorerInput).not.toContain('SMOKE4050-ATTRIBUTE-STATUS');

    // Hydration reauthorizes the row and unions these run-time redactions with fresh policy.
    const hydrated: any = await ticketSmartSearch.hydrateRows(
      base, [ids.A], new Map([[ids.A, redactions]])
    );
    expect(hydrated.rows).toHaveLength(1);
    const row = hydrated.rows[0];
    expect(row).toMatchObject({
      ticket_id: ids.A,
      title: 'DB-SECRET-TITLE',
      status_name: 'Open',
      attributes: { visible_alias: 'VISIBLE-CUSTOM-ATTRIBUTE' },
    });
    expect(row.attributes).not.toHaveProperty('title');
    expect(row.attributes).not.toHaveProperty('status_id');
    expect(JSON.stringify(row)).not.toContain('SMOKE4050-ATTRIBUTE-TITLE');
    expect(JSON.stringify(row)).not.toContain('SMOKE4050-ATTRIBUTE-STATUS');
  });

  it.each(['description', 'ticket.description', 'tickets.description'])(
    'suppresses scorer text for built-in %s restrictions', async (redaction) => {
      const original = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).first('attributes');
      await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).update({ attributes: {
        description: 'RESTRICTED-DESCRIPTION-LOWER',
        DESCRIPTION: 'RESTRICTED-DESCRIPTION-UPPER',
        DeScRiPtIoN: 'RESTRICTED-DESCRIPTION-MIXED',
        visible_alias: 'PRESERVED-DESCRIPTION-RELATED-ATTRIBUTE',
      } });
      try {
        const redactions = new Map([[ids.A, [redaction]]]);
        const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
          trx, ids.tenant, authMocks.user, [ids.A], redactions
        )));
        let scoreRequest: unknown;
        await scoreBatch({ systemOne: async (request: unknown) => {
          scoreRequest = request;
          return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
        } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);
        const scorerInput = JSON.stringify(scoreRequest);
        for (const secret of ['RESTRICTED-DESCRIPTION-LOWER', 'RESTRICTED-DESCRIPTION-UPPER', 'RESTRICTED-DESCRIPTION-MIXED']) {
          expect(scorerInput).not.toContain(secret);
        }
      } finally {
        await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).update({ attributes: original.attributes });
      }
    }
  );

  it.each(['description', 'ticket.description', 'tickets.description'])(
    'removes every description key from hydration for built-in %s restrictions', async (redaction) => {
      const original = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).first('attributes');
      await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).update({ attributes: {
        description: 'RESTRICTED-DESCRIPTION-LOWER',
        DESCRIPTION: 'RESTRICTED-DESCRIPTION-UPPER',
        DeScRiPtIoN: 'RESTRICTED-DESCRIPTION-MIXED',
        visible_alias: 'PRESERVED-DESCRIPTION-RELATED-ATTRIBUTE',
      } });
      try {
        const hydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.A], new Map([[ids.A, [redaction]]]));
        const row = hydrated.rows.find((ticket: any) => ticket.ticket_id === ids.A);
        expect(row.attributes).toEqual({ visible_alias: 'PRESERVED-DESCRIPTION-RELATED-ATTRIBUTE' });
        expect(JSON.stringify(row)).not.toContain('RESTRICTED-DESCRIPTION-');
      } finally {
        await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).update({ attributes: original.attributes });
      }
    }
  );

  it.each(['attributes.description', 'ticket.attributes.description', 'tickets.attributes.description'])(
    'masks scorer text derived from qualified %s restrictions', async (redaction) => {
      const original = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).first('attributes');
      await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({ attributes: {
        description: 'RESTRICTED-QUALIFIED-DESCRIPTION-LOWER',
        DESCRIPTION: 'RESTRICTED-QUALIFIED-DESCRIPTION-UPPER',
        DeScRiPtIoN: 'RESTRICTED-QUALIFIED-DESCRIPTION-MIXED',
        visible_alias: 'PRESERVED-QUALIFIED-ATTRIBUTE',
      } });
      try {
        const redactions = new Map([[ids.M, [redaction]]]);
        const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
          trx, ids.tenant, authMocks.user, [ids.M], redactions
        )));
        let scoreRequest: unknown;
        await scoreBatch({ systemOne: async (request: unknown) => {
          scoreRequest = request;
          return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
        } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);
        const scorerInput = JSON.stringify(scoreRequest);
        for (const secret of [
          'RESTRICTED-QUALIFIED-DESCRIPTION-LOWER',
          'RESTRICTED-QUALIFIED-DESCRIPTION-UPPER',
          'RESTRICTED-QUALIFIED-DESCRIPTION-MIXED',
        ]) expect(scorerInput).not.toContain(secret);
      } finally {
        await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({ attributes: original.attributes });
      }
    }
  );

  it.each(['attributes.description', 'ticket.attributes.description', 'tickets.attributes.description'])(
    'removes all description attribute casings for qualified %s restrictions', async (redaction) => {
      const original = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).first('attributes', 'updated_by', 'updated_at');
      await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({ attributes: {
        description: 'RESTRICTED-QUALIFIED-DESCRIPTION-LOWER',
        DESCRIPTION: 'RESTRICTED-QUALIFIED-DESCRIPTION-UPPER',
        DeScRiPtIoN: 'RESTRICTED-QUALIFIED-DESCRIPTION-MIXED',
        visible_alias: 'PRESERVED-QUALIFIED-ATTRIBUTE',
      }, updated_by: ids.actor, updated_at: new Date('2026-01-01T01:00:00.000Z') });
      try {
        const hydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.M], new Map([[ids.M, [redaction]]]));
        expect(hydrated.rows[0].attributes).toEqual({ visible_alias: 'PRESERVED-QUALIFIED-ATTRIBUTE' });
        expect(hydrated.rows[0].latest_activity_actor).toMatchObject({ name: 'Actor Chips' });
        expect(hydrated.metadata.ticketTags[ids.M]).toEqual([expect.objectContaining({ tag_text: 'urgent', tagged_id: ids.M })]);
        const serialized = JSON.stringify(hydrated);
        expect(serialized).not.toContain('RESTRICTED-QUALIFIED-DESCRIPTION-LOWER');
        expect(serialized).not.toContain('RESTRICTED-QUALIFIED-DESCRIPTION-UPPER');
        expect(serialized).not.toContain('RESTRICTED-QUALIFIED-DESCRIPTION-MIXED');
      } finally {
        await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({
          attributes: original.attributes, updated_by: original.updated_by, updated_at: original.updated_at,
        });
      }
    }
  );

  it('keeps derived metadata under qualified custom-key restrictions and suppresses it under built-in restrictions', async () => {
    const original = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).first('attributes', 'updated_by', 'updated_at');
    await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({ attributes: {
      visible_alias: 'PRESERVED-DERIVED-ATTRIBUTE',
      ticket_tags: 'RESTRICTED-TICKET-TAGS-CUSTOM-VALUE',
      latest_activity_actor: 'RESTRICTED-ACTIVITY-ACTOR-CUSTOM-VALUE',
    }, updated_by: ids.actor, updated_at: new Date('2026-01-01T01:00:00.000Z') });
    try {
      const customRedactions = new Map([[ids.M, ['attributes.ticket_tags', 'attributes.latest_activity_actor']]]);
      const custom: any = await ticketSmartSearch.hydrateRows(base, [ids.M], customRedactions);
      const customRow = custom.rows[0];
      expect(customRow.attributes).toEqual({ visible_alias: 'PRESERVED-DERIVED-ATTRIBUTE' });
      expect(customRow.latest_activity_actor).toMatchObject({ name: 'Actor Chips' });
      expect(custom.metadata.ticketTags[ids.M]).toEqual([expect.objectContaining({ tag_text: 'urgent', tagged_id: ids.M })]);
      expect(JSON.stringify(custom)).not.toContain('RESTRICTED-TICKET-TAGS-CUSTOM-VALUE');
      expect(JSON.stringify(custom)).not.toContain('RESTRICTED-ACTIVITY-ACTOR-CUSTOM-VALUE');

      const builtIn: any = await optimized.loadTicketListItemsByIds(base, [ids.M], {
        [ids.M]: ['ticket_tags', 'latest_activity_actor'],
      });
      expect(builtIn.tickets[0].latest_activity_actor).toBeNull();
      expect(builtIn.metadata.ticketTags[ids.M]).toBeUndefined();
    } finally {
      await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.M }).update({
        attributes: original.attributes, updated_by: original.updated_by, updated_at: original.updated_at,
      });
    }
  });

  it('preserves permitted attributes when qualified custom keys are absent from some authorized tickets', async () => {
    const redactions = new Map([
      [ids.A, ['attributes.title', 'attributes.status_id']],
      [ids.C, ['attributes.title', 'attributes.status_id']],
    ]);
    const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
      trx, ids.tenant, authMocks.user, [ids.A, ids.C], redactions
    )));
    expect(candidates).toHaveLength(2);
    let request: unknown;
    await scoreBatch({ systemOne: async (captured: unknown) => {
      request = captured;
      return { model: 'db-test', answers: {
        c0: { type: 'noul', noul: 0.9 }, c1: { type: 'noul', noul: 0.9 },
      }, usage: { input_tokens: 1 } } as never;
    } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);
    const scorerInput = JSON.stringify(request);
    expect(scorerInput).toContain('DB-C-PERMITTED-DESCRIPTION');
    expect(scorerInput).toContain('DB-SECRET-TITLE');
    expect(scorerInput).toContain('Open');
    expect(scorerInput).not.toContain('SMOKE4050-ATTRIBUTE-TITLE');
    expect(scorerInput).not.toContain('SMOKE4050-ATTRIBUTE-STATUS');

    const hydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.A, ids.C], redactions);
    const rowA = hydrated.rows.find((row: any) => row.ticket_id === ids.A);
    const rowC = hydrated.rows.find((row: any) => row.ticket_id === ids.C);
    expect(rowA).toMatchObject({ title: 'DB-SECRET-TITLE', status_name: 'Open' });
    expect(rowA.attributes).not.toHaveProperty('title');
    expect(rowA.attributes).not.toHaveProperty('status_id');
    expect(rowC).toMatchObject({ title: 'Ticket 5', status_name: 'Open' });
    expect(rowC.attributes).toEqual({ description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE' });
  });

  it('hydrates a keyless ticket when qualified restrictions are resolved from other tenant tickets', async () => {
    const hydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.C], new Map([
      [ids.C, ['attributes.title', 'attributes.status_id']],
    ]));
    expect(hydrated.rows).toHaveLength(1);
    expect(hydrated.rows[0]).toMatchObject({ title: 'Ticket 5', status_name: 'Open' });
    expect(hydrated.rows[0].attributes).toEqual({
      description: 'DB-C-PERMITTED-DESCRIPTION', visible_alias: 'VISIBLE-C-CUSTOM-ATTRIBUTE',
    });
  });

  it('completes streaming search when a scoring hydration batch has only tickets without a restricted key', async () => {
    const sample = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).first();
    const streamedIds = Array.from({ length: 11 }, () => uuidv4());
    await db('tickets').insert(streamedIds.map((ticketId, index) => ({
      tenant: ids.tenant,
      ticket_id: ticketId,
      ticket_number: `STREAM-${index + 1}`,
      title: `Streaming ticket ${index + 1}`,
      client_id: sample.client_id,
      contact_name_id: sample.contact_name_id,
      board_id: sample.board_id,
      status_id: sample.status_id,
      priority_id: sample.priority_id,
      entered_by: ids.actor,
      assigned_to: ids.actor,
      entered_at: new Date(Date.UTC(2026, 0, 2, 0, 0, index)),
      attributes: index < 10
        ? { description: `STREAM-PERMITTED-DESCRIPTION-${index + 1}`, secret_alias: `STREAM-SECRET-${index + 1}` }
        : { description: 'STREAM-KEYLESS-PERMITTED-DESCRIPTION', visible_alias: 'STREAM-KEYLESS-VISIBLE' },
    })));
    const bundle = await createAuthorizationBundle(db, { tenant: ids.tenant, name: `Streaming redaction ${uuidv4()}`, actorUserId: ids.actor });
    await createBundleAssignment(db, {
      tenant: ids.tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: ids.actor, actorUserId: ids.actor,
    });
    await upsertBundleRule(db, {
      tenant: ids.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'ticket', action: 'read', templateKey: 'own_or_assigned', constraintKey: 'hide_sensitive_fields',
      config: { redactedFields: ['attributes.secret_alias'] }, position: 0, actorUserId: ids.actor,
    });
    await publishBundleRevision(db, { tenant: ids.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.actor });
    const scorerRequests: unknown[] = [];
    const systemOne = vi.fn(async (request: any) => {
      scorerRequests.push(request);
      return {
        model: 'db-test',
        answers: Object.fromEntries(request.state.candidates.map((_: unknown, index: number) => [
          `c${index}`, { type: 'noul', noul: 0.9 },
        ])),
        usage: { input_tokens: 1 },
      };
    });
    const client = vi.spyOn(typesafeClient, 'resolveTypeSafeClient').mockResolvedValue({ systemOne } as never);
    try {
      const authorized = await getTicketReadTargetsByIds(streamedIds);
      expect(authorized).toHaveLength(11);
      const definition = {
        ...ticketSmartSearch,
        enumerate: async () => authorized.map(({ id, redactedFields }) => ({ id, redactedFields })),
      };
      const events = [];
      await runWithTenant(ids.tenant, async () => {
        for await (const event of runSmartSearch({
          definition, tenant: ids.tenant, user: authMocks.user, scope: base,
          query: 'streaming', signal: new AbortController().signal,
        })) events.push(event);
      });
      const done = events.at(-1);
      expect(done).toMatchObject({ type: 'done', total: 11, scored: 11, failed: 0, requests: 2 });
      expect(scorerRequests).toHaveLength(2);
      const captured = JSON.stringify(scorerRequests);
      expect(captured).toContain('STREAM-KEYLESS-PERMITTED-DESCRIPTION');
      expect(captured).not.toContain('STREAM-SECRET-');
      const scoredRows = events.flatMap((event: any) => event.type === 'scored' ? event.items.map((item: any) => item.row) : []);
      expect(scoredRows).toHaveLength(11);
      const keyless = scoredRows.find((row: any) => row.ticket_id === streamedIds[10]);
      expect(keyless.attributes).toMatchObject({ description: 'STREAM-KEYLESS-PERMITTED-DESCRIPTION', visible_alias: 'STREAM-KEYLESS-VISIBLE' });
      expect(JSON.stringify(scoredRows)).not.toContain('STREAM-SECRET-');
    } finally {
      client.mockRestore();
      await db('tickets').where({ tenant: ids.tenant }).whereIn('ticket_id', streamedIds).del();
      await db('authorization_bundle_assignments').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundle_rules').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundles').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
      await db('authorization_bundles').where({ tenant: ids.tenant, bundle_id: bundle.bundleId }).del();
    }
  });

  it.each(['attributes', 'ticket.attributes', 'tickets.attributes', 'attributes.*', 'ticket.attributes.*', 'tickets.attributes.*'])(
    'keeps whole-object redaction %s out of scorer inputs and hydrated rows', async (redaction) => {
      const redactions = new Map([[ids.A, [redaction]]]);
      const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
        trx, ids.tenant, authMocks.user, [ids.A], redactions
      )));
      expect(candidates).toHaveLength(1);
      let scoreRequest: unknown;
      await scoreBatch({ systemOne: async (request: unknown) => {
        scoreRequest = request;
        return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
      } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);

      const scorerInput = JSON.stringify(scoreRequest);
      expect(scorerInput).toContain('DB-SECRET-TITLE');
      expect(scorerInput).toContain('Open');
      expect(scorerInput).not.toContain('DB-SECRET-DESCRIPTION');
      expect(scorerInput).not.toContain('DB-SECRET-COMMENT');
      const hydrated: any = await ticketSmartSearch.hydrateRows(base, [ids.A], redactions);
      expect(hydrated.rows).toHaveLength(1);
      expect(hydrated.rows[0]).toMatchObject({ title: 'DB-SECRET-TITLE', status_name: 'Open', attributes: null });
      expect(JSON.stringify(hydrated)).not.toContain('DB-SECRET-DESCRIPTION');
    }
  );

  it('by-id loads preserve list rows and metadata, request order, deduplication and filters', async () => {
    const listed: any = await optimized.getTicketsForList(base, 1, 50);
    expect(listed.tickets).toHaveLength(5);
    const reloaded: any = await optimized.loadTicketListItemsByIds(base, [ids.CH, ids.A, ids.CH, uuidv4()]);
    expect(reloaded.tickets).toEqual([ids.CH, ids.A].map(id =>
      listed.tickets.find((row: any) => row.ticket_id === id)
    ));
    expect(reloaded.metadata).toEqual({
      ...listed.metadata,
      ticketTags: Object.fromEntries(Object.entries(listed.metadata.ticketTags).filter(([id]) => [ids.CH, ids.A].includes(id))),
    });
    expect(reloaded.metadata.ticketTags[ids.CH]).toEqual([
      expect.objectContaining({ tag_text: 'urgent', tagged_id: ids.CH, tagged_type: 'ticket' }),
    ]);
    const filtered: any = await optimized.loadTicketListItemsByIds(
      { ...base, contactId: ids.k2 }, [ids.A, ids.B, ids.CH]
    );
    expect(filtered.tickets).toEqual([listed.tickets.find((row: any) => row.ticket_id === ids.B)]);

    authMocks.hasPermission.mockResolvedValue(false);
    try {
      expect(await optimized.loadTicketListItemsByIds(base, [ids.A]))
        .toMatchObject({ permissionError: expect.any(String) });
    } finally {
      authMocks.hasPermission.mockResolvedValue(true);
    }
  });

  it('projects real candidate SQL before scoring and reprojects derived hydration fields and metadata', async () => {
    const scorerRedactions = ['client_id', 'assigned_to', 'attributes', 'title'];
    const captured: { value?: unknown } = {};
    const candidates = await runWithTenant(ids.tenant, () => db.transaction((trx) => loadTicketCandidates(
      trx, ids.tenant, authMocks.user, [ids.A], new Map([[ids.A, scorerRedactions]])
    )));
    await scoreBatch({ systemOne: async (request: unknown) => {
      captured.value = request;
      return { model: 'db-test', answers: { c0: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } } as never;
    } } as never, ticketSmartSearch.relevance, 'incident', candidates, new AbortController().signal);
    const scorerInput = JSON.stringify(captured.value);
    for (const hidden of ['DB-SECRET-TITLE', 'DB-SECRET-DESCRIPTION', 'Client One', 'Actor Chips', 'DB-SECRET-COMMENT']) {
      expect(scorerInput).not.toContain(hidden);
    }
    expect(scorerInput).toContain('Restricted ticket');
    expect(scorerInput).toContain('comments":[]');

    const loadSnapshot = bundleService.loadAuthorizationEvaluationSnapshot;
    const freshRules = vi.spyOn(bundleService, 'loadAuthorizationEvaluationSnapshot').mockImplementation(async (...args) => {
      const snapshot = await loadSnapshot(...args);
      return {
        ...snapshot,
        rules: [...snapshot.rules, {
          rule_id: 'fresh-redactions', resource_type: 'ticket', action: 'read',
          template_key: 'own_or_assigned', constraint_key: 'hide_sensitive_fields',
          config: { redactedFields: ['title', 'master_ticket_id', 'latest_activity_at', 'latest_activity_actor', 'ticket_tags'] },
        }],
      };
    });
    let hydrated: any;
    try {
      hydrated = await optimized.loadTicketListItemsByIds(base, [ids.M], {
        [ids.M]: ['client_id', 'assigned_to'],
      });
    } finally {
      freshRules.mockRestore();
    }
    expect(hydrated.tickets).toHaveLength(1);
    const master = hydrated.tickets[0];
    expect(master.client_id).toBeNull();
    expect(master.assigned_to).toBeNull();
    expect(master.title).toBe('Restricted ticket');
    expect(master.client_logo_url).toBeNull();
    expect(master.bundle_child_count).toBeNull();
    expect(master.bundle_open_child_count).toBeNull();
    expect(master.bundle_distinct_client_count).toBeNull();
    expect(master.latest_activity_at).toBeNull();
    expect(master.latest_activity_actor).toBeNull();
    expect(hydrated.metadata.agentAvatarUrls).toEqual({});
    expect(hydrated.metadata.ticketTags[ids.M]).toBeUndefined();
  });

  it('recognizes derived actor redaction without inventing a wildcard resource marker', () => {
    const hidden = hiddenTicketFields(['latest_activity_actor']);
    expect(hidden).toContain('latest_activity_actor');
    expect(hidden).not.toContain('*');
    expect(hidden).not.toContain('tickets');
  });

  it('projected tags follow rule order on list rows, reloaded rows and ticket details', async () => {
    await db('tag_display_rules').insert({
      tenant: ids.tenant, tagged_type: 'client', audience: 'internal', tag_id: defs.clientGold, position: 1,
    });
    try {
      const rows = await rowsById();
      const reloaded: any = await optimized.loadTicketListItemsByIds(base, [ids.A]);
      const detail = await optimized.getConsolidatedTicketData(ids.A);
      const expected = [defs.clientVip, defs.clientGold];
      expect(rows.get(ids.A).client_tags.map((t: any) => t.tag_id)).toEqual(expected);
      expect(reloaded.tickets[0].client_tags.map((t: any) => t.tag_id)).toEqual(expected);
      expect(detail.displayTags.client.map((t: any) => t.tag_id)).toEqual(expected);
    } finally {
      await db('tag_display_rules').where({ tenant: ids.tenant, tag_id: defs.clientGold }).del();
    }
  });

  it('display-tag projections and batch loads isolate tenants even when entity and tag ids collide', async () => {
    const { displayTagsForEntityQuery } = await import('../../../../packages/tags/src/lib/displayTagsQuery');
    const { loadDisplayTagsForEntities, displayTagKey } = await import('../../../../packages/tags/src/lib/loadDisplayTags');
    const trx = await db.transaction();
    try {
      const otherTenant = uuidv4();
      await trx('tenants').insert({ tenant: otherTenant, client_name: 'Other tenant', email: 'other@example.com', product_code: 'psa' });
      await trx('tag_definitions').insert({ tenant: otherTenant, tag_id: defs.clientVip, tag_text: 'Other VIP', tagged_type: 'client' });
      await trx('tag_mappings').insert({ tenant: otherTenant, tag_id: defs.clientVip, tagged_id: ids.c1, tagged_type: 'client' });
      await trx('tag_display_rules').insert({ tenant: otherTenant, tagged_type: 'client', audience: 'internal', tag_id: defs.clientVip, position: 0 });

      for (const [tenant, text] of [[ids.tenant, 'VIP'], [otherTenant, 'Other VIP']]) {
        const entity = trx.select(trx.raw('?::uuid as client_id', [ids.c1])).as('c');
        const projected = await trx.from(entity)
          .select(displayTagsForEntityQuery(trx, tenant, 'internal', 'client', 'c.client_id').as('tags')).first();
        const loaded = await loadDisplayTagsForEntities(trx, tenant, 'internal', [{ taggedType: 'client', ids: [ids.c1] }]);
        expect(projected.tags.map((t: any) => t.tag_text)).toEqual([text]);
        expect(projected.tags).toEqual(loaded.get(displayTagKey('client', ids.c1)));
      }
    } finally {
      await trx.rollback();
    }
  });

  it('T019: a client-audience load returns no chip tags without a client rule, and follows one once it exists', async () => {
    const { loadDisplayTagsForEntities, displayTagKey } = await import('../../../../packages/tags/src/lib/loadDisplayTags');
    const { displayAudienceForUser } = await import('../../../../packages/tags/src/lib/tagDisplayRules');
    const audience = displayAudienceForUser({ user_type: 'client' });
    expect(audience).toBe('client');
    const refs = [
      { taggedType: 'contact' as const, ids: [ids.k1] },
      { taggedType: 'client' as const, ids: [ids.c1] },
    ];

    // Same tagged entities as the internal test above; the internal rules must not leak to clients.
    expect((await loadDisplayTagsForEntities(db, ids.tenant, audience, refs)).size).toBe(0);

    await db('tag_display_rules').insert({ tenant: ids.tenant, tagged_type: 'client', audience: 'client', tag_id: defs.clientGold, position: 0 });
    try {
      const loaded = await loadDisplayTagsForEntities(db, ids.tenant, audience, refs);
      expect(loaded.get(displayTagKey('client', ids.c1))?.map((t) => t.tag_text)).toEqual(['Gold']);
      expect(loaded.has(displayTagKey('contact', ids.k1))).toBe(false);
    } finally {
      await db('tag_display_rules').where({ tenant: ids.tenant, audience: 'client' }).del();
    }
  });

  it('T019: rows served to a client-portal user never carry the internal chip tags', async () => {
    const portalUser = uuidv4();
    const groupId = uuidv4();
    const { board_id } = await db('tickets').where({ tenant: ids.tenant, ticket_id: ids.A }).first('board_id');
    await db('client_portal_visibility_groups').insert({
      tenant: ids.tenant, group_id: groupId, client_id: ids.c1, name: 'Own tickets', ticket_scope: 'contact',
    });
    await db('client_portal_visibility_group_boards').insert({ tenant: ids.tenant, group_id: groupId, board_id });
    await setContactGroups(db, ids.tenant, ids.k1, groupId);
    await db('users').insert({
      tenant: ids.tenant, user_id: portalUser, username: `portal-${portalUser.slice(0, 8)}`, hashed_password: 'not-used',
      email: `portal-${portalUser.slice(0, 8)}@example.com`, first_name: 'Portal', last_name: 'User', user_type: 'client', is_inactive: false, contact_id: ids.k1,
    });
    authMocks.user = { user_id: portalUser, user_type: 'client', clientId: ids.c1, contact_id: ids.k1, tenant: ids.tenant };
    try {
      const rows = await rowsById();
      expect(rows.has(ids.A)).toBe(true);
      expect(rows.has(ids.B)).toBe(false);
      for (const row of rows.values()) {
        expect(row.contact_tags).toEqual([]);
        expect(row.client_tags).toEqual([]);
      }
      const reloaded: any = await optimized.loadTicketListItemsByIds(base, [ids.A, ids.B]);
      expect(reloaded.tickets).toEqual([ids.A, ids.B]
        .filter(id => rows.has(id)).map(id => rows.get(id)));
      // The consolidated detail bundle is an MSP view: a portal user is refused outright
      // (the portal ticket page has its own loader), so no internal chips can ride along on it.
      const refused: any = await optimized.getConsolidatedTicketData(ids.A)
        .catch((error: Error) => ({ permissionError: error.message }));
      expect(refused.permissionError).toMatch(/consolidated ticket data is an MSP view/);
      expect(refused).not.toHaveProperty('displayTags');
      expect(refused).not.toHaveProperty('contacts');
      // The per-party chip read the ticket header uses follows the client audience, not the internal one.
      expect(await optimized.getTicketPartyDisplayTags(ids.A, ids.k1, ids.c1))
        .toEqual({ contact: [], client: [] });

      await db('tag_display_rules').insert({ tenant: ids.tenant, tagged_type: 'client', audience: 'client', tag_id: defs.clientGold, position: 0 });
      const withClientRule = await rowsById();
      expect(withClientRule.get(ids.A).client_tags.map((t: any) => t.tag_id)).toEqual([defs.clientGold]);
      const clientChips: any = await optimized.getTicketPartyDisplayTags(ids.A, ids.k1, ids.c1);
      expect(clientChips.client.map((t: any) => t.tag_id)).toEqual([defs.clientGold]);
      expect(clientChips.contact).toEqual([]);
    } finally {
      await db('tag_display_rules').where({ tenant: ids.tenant, audience: 'client' }).del();
      await setContactGroups(db, ids.tenant, ids.k1);
      await db('client_portal_visibility_group_boards').where({ tenant: ids.tenant, group_id: groupId }).del();
      await db('client_portal_visibility_groups').where({ tenant: ids.tenant, group_id: groupId }).del();
      authMocks.user = { user_id: ids.actor, user_type: 'internal', tenant: ids.tenant };
    }
  });

  it('T020: expanded bundle children include contact name, avatar and logo fields, ticket tags and chip tags', async () => {
    const result: any = await optimized.fetchBundleChildrenForMaster(ids.M);
    expect(result.tickets).toHaveLength(1);
    const child = result.tickets[0];
    expect(child.ticket_id).toBe(ids.CH);
    expect(child.contact_name).toBe('Kay One');
    expect(child).toHaveProperty('contact_avatar_url');
    expect(child).toHaveProperty('client_logo_url');
    expect(child.contact_tags.map((t: any) => t.tag_text)).toEqual(['VIP']);
    expect(child.client_tags.map((t: any) => t.tag_text)).toEqual(['VIP']);
    expect(result.metadata.ticketTags[ids.CH].map((t: any) => t.tag_text)).toEqual(['urgent']);
  });
});
