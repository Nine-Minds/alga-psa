/**
 * `tickets.link_entities` is the step the monthly pending-patch recipe ends
 * with, and for an asset it has to produce a link the product shows. Every
 * asset↔ticket surface reads `asset_associations` (entity_type 'ticket'); the
 * action's `ticket_entity_links` row is read by nothing, so a run reported a
 * linked device that appeared on neither the ticket's Assets panel nor the
 * device's own service history.
 *
 * The real tenantDb compiles the statements here — `recordingKnex` captures
 * the SQL and hands back canned rows instead of opening a connection — so what
 * is asserted is what production sends.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingKnex, type CapturedKnexQuery } from '@alga-psa/db/testing';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const TICKET = '33333333-3333-4333-8333-333333333333';
const ASSET = '44444444-4444-4444-8444-444444444444';
const PROJECT = '55555555-5555-4555-8555-555555555555';
const CLIENT = '66666666-6666-4666-8666-666666666666';
const NOW = '2026-12-08T12:00:00.000Z';

const state = vi.hoisted(() => ({
  actions: [] as any[],
  captured: [] as CapturedKnexQuery[],
  /** Rows the existence checks find; empty names a missing record. */
  missing: new Set<string>(),
  audits: [] as any[],
}));

vi.mock('../../../registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({ register: (action: any) => state.actions.push(action) }),
}));

const db = recordingKnex(state.captured, ({ sql }) => {
  if (/insert into/i.test(sql)) return { rows: [], command: 'INSERT' };
  if (/from "users"/i.test(sql)) return { rows: [{ user_type: 'internal' }], command: 'SELECT' };
  if (/from "tickets"/i.test(sql)) {
    return state.missing.has('tickets')
      ? { rows: [], command: 'SELECT' }
      : { rows: [{ ticket_id: TICKET, ticket_number: 'T-1', client_id: CLIENT }], command: 'SELECT' };
  }
  if (/from "assets"/i.test(sql)) {
    return state.missing.has('assets')
      ? { rows: [], command: 'SELECT' }
      : { rows: [{ asset_id: ASSET, name: 'Wd-40', asset_tag: 'NW-0001', client_id: CLIENT }], command: 'SELECT' };
  }
  if (/from "projects"/i.test(sql)) {
    return { rows: [{ project_id: PROJECT, project_name: 'Rollout' }], command: 'SELECT' };
  }
  return { rows: [], command: 'SELECT' };
});

// The record-level read decision and the same-client rule are exercised against Postgres in
// server/src/test/integration/ticketAssetLinkPaths.db.test.ts; here the actor may read every asset.
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({}),
  authorizeAssetsForAction: async (_trx: unknown, _tenant: string, _ctx: unknown, assets: unknown[]) => assets.map(() => ({ allowed: true })),
}));

vi.mock('../shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared')>();
  return {
    ...actual,
    withTenantTransaction: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({
      tenantId: TENANT,
      actorUserId: ACTOR,
      workflowId: 'wf-monthly-patch',
      lineage: [],
      trx: db,
    }),
    requirePermission: async () => undefined,
    authorizeWorkflowTicket: async () => ({ redactedFields: [] }),
    writeRunAudit: async (_ctx: unknown, _tx: unknown, audit: unknown) => { state.audits.push(audit); },
  };
});

import { registerTicketActions } from '../tickets';

const ctx = {
  tenantId: TENANT,
  runId: 'run-1',
  stepPath: 'root.steps[0]',
  idempotencyKey: 'key',
  attempt: 1,
  nowIso: () => NOW,
  env: {},
} as any;

const link = async (input: Record<string, unknown>) => {
  const action = state.actions.find((entry) => entry.id === 'tickets.link_entities');
  if (!action) throw new Error('tickets.link_entities is not registered');
  return action.outputSchema.parse(await action.handler(action.inputSchema.parse(input), ctx));
};

/** The one statement the product's asset↔ticket surfaces read. */
const associationInsert = () =>
  state.captured.filter((query) => /insert into "asset_associations"/i.test(query.sql));

const entityLinkInsert = () =>
  state.captured.filter((query) => /insert into "ticket_entity_links"/i.test(query.sql));

describe('tickets.link_entities for an asset', () => {
  beforeEach(() => {
    state.actions.length = 0;
    state.captured.length = 0;
    state.audits.length = 0;
    state.missing.clear();
    registerTicketActions();
  });

  it('writes the association the product reads, and no unread generic row', async () => {
    const result = await link({ ticket_id: TICKET, entity_type: 'asset', entity_id: ASSET, link_type: 'affected' });

    expect(result.linked_entity_summary).toMatchObject({ type: 'asset', id: ASSET, name: 'Wd-40' });
    // asset_associations is canonical; ticket_entity_links is not written for assets.
    expect(entityLinkInsert()).toEqual([]);

    const [association] = associationInsert();
    expect(association, 'an asset link must reach asset_associations').toBeDefined();
    // tenant, asset, the ticket as the linked entity, and the acting user:
    // created_by is NOT NULL with an FK to users, and naming the workflow's
    // actor beats standing in the tenant's oldest account.
    expect(association.bindings).toEqual(expect.arrayContaining([TENANT, ASSET, TICKET, 'ticket', 'affected', ACTOR]));
  });

  it('is idempotent: a repeated monthly run neither duplicates the link nor fails', async () => {
    await link({ ticket_id: TICKET, entity_type: 'asset', entity_id: ASSET, link_type: 'affected' });

    const [association] = associationInsert();
    expect(association.sql).toMatch(/on conflict \("tenant", "asset_id", "entity_id", "entity_type"\) do nothing/i);
  });

  it('keeps the asset vocabulary: related passes through, anything else is recorded as affected', async () => {
    await link({ ticket_id: TICKET, entity_type: 'asset', entity_id: ASSET, link_type: 'related' });
    expect(associationInsert()[0].bindings).toContain('related');

    state.captured.length = 0;
    await link({ ticket_id: TICKET, entity_type: 'asset', entity_id: ASSET, link_type: 'patch_batch' });
    expect(associationInsert()[0].bindings).toContain('affected');
    // The authored word is not lost: it is kept in the association's notes.
    expect(associationInsert()[0].bindings.join(' ')).toContain('link_type: patch_batch');
  });

  it('leaves other entity types alone — asset_associations is for assets', async () => {
    await link({ ticket_id: TICKET, entity_type: 'project', entity_id: PROJECT, link_type: 'related' });

    expect(entityLinkInsert()).toHaveLength(1);
    expect(associationInsert()).toEqual([]);
  });

  it('writes nothing when the asset is not in the tenant', async () => {
    state.missing.add('assets');

    await expect(link({ ticket_id: TICKET, entity_type: 'asset', entity_id: ASSET, link_type: 'affected' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(associationInsert()).toEqual([]);
    expect(entityLinkInsert()).toEqual([]);
  });
});
