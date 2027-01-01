/**
 * Ticket / ticket_comment search client scope, against a real DB:
 *  1. the migration backfills client_scope_id in SQL even after a live write moved the reconcile watermark;
 *  2. the SQL ACL predicate is strict for ticket types, so counts match results for a scoped principal;
 *  3. the origin-number migration makes an already-recorded source number searchable.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createRequire } from 'node:module';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import Comment from '../../../../packages/tickets/src/models/comment';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { ticketIndexer } from '@alga-psa/search/indexers/ticket';
import { ticketCommentIndexer } from '@alga-psa/search/indexers/ticket_comment';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { prepareSearchVisibility, verifyResultVisibility, type SearchAclPrincipal } from '@alga-psa/search/acl';
import {
  countSearchMatchesByType,
  encodeSearchCursor,
  runSearchPage,
  runSearchQuery,
  type SearchIndexHit,
} from '@alga-psa/search/query';
import {
  deleteRowsMissingFromSource,
  insertRowsMissingFromIndex,
  reindexRowsAfterWatermark,
} from '../../../../packages/jobs/src/lib/handlers/searchReconcileHandler';

const require = createRequire(import.meta.url);
const migration = require(
  path.resolve(__dirname, '../../../migrations/20261031120000_reindex_ticket_search_docs_client_scope.cjs'),
) as { up: (knex: Knex) => Promise<void> };
const originMigration = require(
  path.resolve(__dirname, '../../../migrations/20261204120000_backfill_ticket_search_origin_identifier.cjs'),
) as { up: (knex: Knex) => Promise<void> };

const TERM = 'pocketwatchzq';

describe('ticket search client scope (integration)', () => {
  let knex: Knex;
  let tenant: string;
  let ownClientId: string;
  let otherClientId: string;
  let ownTicketId: string;
  let otherTicketId: string;
  let newerTicketId: string;
  let ownCommentId: string;
  let otherCommentId: string;
  let tenantWideArticleId: string;
  let tenantWideDocumentId: string;
  let portalContactId: string;
  const createdTickets: string[] = [];
  const createdComments: string[] = [];

  const cloneRow = async (table: string, where: Record<string, unknown>, patch: Record<string, unknown>) => {
    const base = await knex(table).where(where).first();
    if (!base) throw new Error(`no seed row in ${table}`);
    await knex(table).insert({ ...base, ...patch });
  };

  const legacyDoc = (objectType: string, objectId: string, title: string) => ({
    tenant,
    object_type: objectType,
    object_id: objectId,
    title,
    url: `/x/${objectId}`,
    client_scope_id: null,
    required_permission: null,
    search_vector: knex.raw("to_tsvector('english', ?)", [title]),
    source_updated_at: new Date('2026-01-01T00:00:00.000Z'),
  });

  beforeAll(async () => {
    knex = await createTestDbConnection();
    const seed = await knex('tickets').first('tenant', 'ticket_id', 'client_id');
    tenant = seed.tenant;
    ownClientId = uuidv4();
    otherClientId = uuidv4();
    for (const [id, name] of [[ownClientId, 'Scope Own Co'], [otherClientId, 'Scope Other Co']] as const) {
      await cloneRow('clients', { tenant, client_id: seed.client_id }, { client_id: id, client_name: `${name} ${id.slice(0, 6)}` });
    }
    const mkTicket = async (clientId: string, title: string) => {
      const id = uuidv4();
      await cloneRow('tickets', { tenant, ticket_id: seed.ticket_id }, {
        ticket_id: id,
        client_id: clientId,
        title,
        ticket_number: `SC-${id.slice(0, 8)}`,
        updated_at: new Date('2026-01-01T00:00:00.000Z'),
      });
      createdTickets.push(id);
      return id;
    };
    portalContactId = uuidv4();
    await knex('contacts').insert({ tenant, contact_name_id: portalContactId, client_id: ownClientId,
      full_name: 'Scope Portal Contact', email: `scope-${portalContactId.slice(0, 8)}@example.com` });
    ownTicketId = await mkTicket(ownClientId, `${TERM} own ticket`);
    otherTicketId = await mkTicket(otherClientId, `${TERM} other ticket`);
    newerTicketId = await mkTicket(ownClientId, 'newer live ticket');

    const mkComment = async (ticketId: string, note: string) => {
      const userId = (await knex('users').where({ tenant }).first('user_id')).user_id;
      const id = await Comment.insert(knex, tenant, {
        ticket_id: ticketId,
        user_id: userId,
        author_type: 'internal',
        is_internal: false,
        note,
        markdown_content: note,
        is_resolution: false,
      } as any);
      createdComments.push(id);
      return id;
    };
    ownCommentId = await mkComment(ownTicketId, `${TERM} own comment`);
    otherCommentId = await mkComment(otherTicketId, `${TERM} other comment`);
    tenantWideArticleId = uuidv4();
    tenantWideDocumentId = uuidv4();
    const authorId = (await knex('users').where({ tenant }).first('user_id')).user_id;
    await knex('documents').insert({ tenant, document_id: tenantWideDocumentId, document_name: `${TERM} tenant wide article`,
      user_id: authorId, created_by: authorId, is_client_visible: true });
    await knex('kb_articles').insert({ tenant, article_id: tenantWideArticleId, document_id: tenantWideDocumentId,
      slug: `scope-${tenantWideArticleId}`, audience: 'client', status: 'published', client_scope: 'all' });

    await knex('app_search_index').insert([
      legacyDoc('ticket', ownTicketId, `${TERM} own ticket`),
      legacyDoc('ticket', otherTicketId, `${TERM} other ticket`),
      legacyDoc('ticket_comment', ownCommentId, `${TERM} own comment`),
      legacyDoc('ticket_comment', otherCommentId, `${TERM} other comment`),
      // A non-ticket NULL-scope doc: tenant-wide by design, must keep counting for scoped principals.
      legacyDoc('kb_article', tenantWideArticleId, `${TERM} tenant wide article`),
    ]);
  }, 300_000);

  afterAll(async () => {
    if (!knex) return;
    await knex('app_search_index').where({ tenant })
      .whereIn('object_id', [...createdTickets, ...createdComments, tenantWideArticleId]).delete().catch(() => undefined);
    await knex('kb_articles').where({ tenant, article_id: tenantWideArticleId }).delete().catch(() => undefined);
    await knex('documents').where({ tenant, document_id: tenantWideDocumentId }).delete().catch(() => undefined);
    await knex('comments').where({ tenant }).whereIn('comment_id', createdComments).delete().catch(() => undefined);
    await knex('tickets').where({ tenant }).whereIn('ticket_id', createdTickets).delete().catch(() => undefined);
    await knex('contacts').where({ tenant, contact_name_id: portalContactId }).delete().catch(() => undefined);
    await knex('clients').where({ tenant }).whereIn('client_id', [ownClientId, otherClientId]).delete().catch(() => undefined);
    await knex.destroy().catch(() => undefined);
  });

  const scopeOf = async (objectType: string, objectId: string) =>
    (await knex('app_search_index').where({ tenant, object_type: objectType, object_id: objectId }).first('client_scope_id'))
      ?.client_scope_id ?? null;

  const principal = (overrides: Partial<SearchAclPrincipal>): SearchAclPrincipal => ({
    userId: uuidv4(),
    tenant,
    permissions: ['ticket:read', 'kb:read'],
    roles: [],
    isInternal: false,
    ...overrides,
  });

  /** Attaches the ticket read policy as production does: an MSP user, or the portal contact of `ownClientId`. */
  const prepare = async (acl: SearchAclPrincipal) => {
    await prepareSearchVisibility(knex, acl, {
      user_id: acl.userId, tenant, roles: [],
      ...(acl.isInternal ? { user_type: 'internal' } : { user_type: 'client', contact_id: portalContactId }),
    } as any, ['ticket', 'ticket_comment']);
    return acl;
  };

  const searchAs = async (unprepared: SearchAclPrincipal) => {
    const acl = await prepare(unprepared);
    const base = { knex, tenant, query: TERM, allowedTypes: ['ticket', 'ticket_comment', 'kb_article'] as any, acl };
    const [hits, groups] = await Promise.all([
      runSearchQuery({ ...base, limit: 50 }),
      countSearchMatchesByType(base),
    ]);
    const visible = await verifyResultVisibility(knex, acl, hits);
    return { groups, results: visible.map((h) => `${h.type}:${h.id}`) };
  };

  it('migration backfills client_scope_id even after a live write moved the reconcile watermark', async () => {
    await migration.up(knex);

    // Live indexing after deploy: moves MAX(source_updated_at) for ticket past every legacy row.
    const doc = await ticketIndexer.loadOne(knex, tenant, newerTicketId);
    expect(doc).not.toBeNull();
    await upsertSearchDoc(knex, { ...doc!, sourceUpdatedAt: new Date() });

    for (const indexer of [ticketIndexer, ticketCommentIndexer]) {
      await reindexRowsAfterWatermark(knex, tenant, indexer);
      await deleteRowsMissingFromSource(knex, tenant, indexer);
      await insertRowsMissingFromIndex(knex, tenant, indexer);
    }

    expect(await scopeOf('ticket', ownTicketId)).toBe(ownClientId);
    expect(await scopeOf('ticket', otherTicketId)).toBe(otherClientId);
    expect(await scopeOf('ticket_comment', ownCommentId)).toBe(ownClientId);
    expect(await scopeOf('ticket_comment', otherCommentId)).toBe(otherClientId);
  });

  /**
   * Ticket docs now carry the number the ticket had in the system it came
   * from. Docs indexed before that keep their old row until the ticket is
   * touched, and reconcile's watermark skips them, so the migration rebuilds
   * them in place — a client quoting the old number has to find the ticket.
   */
  describe('origin number backfill', () => {
    const ORIGIN_NUMBER = 'SR-88102';
    const PRIVATE_ORIGIN_NUMBER = 'JIRA-55019';
    let publicOriginTicketId: string;
    let privateOriginTicketId: string;
    const legacyDocs: Array<{ ticketId: string; title: string; subtitle: string }> = [];

    const docRow = (objectId: string, title: string, subtitle: string) => ({
      tenant,
      object_type: 'ticket',
      object_id: objectId,
      title,
      subtitle,
      url: `/msp/tickets/${objectId}`,
      metadata: JSON.stringify({ identifier: subtitle.split(' | ').pop() }),
      client_scope_id: ownClientId,
      required_permission: 'ticket:read',
      search_vector: knex.raw("setweight(public.process_large_lexemes(?), 'A') || setweight(public.process_large_lexemes(?), 'B')", [title, subtitle]),
      source_updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });

    const originSearch = async (query: string, canSearchTicketOrigins = true) =>
      (await runSearchPage({
        knex, tenant, query, allowedTypes: ['ticket'],
        acl: await prepare({ userId: uuidv4(), tenant, permissions: ['ticket:read'], roles: [], isInternal: true,
          clientAccess: { mode: 'all' as const }, canSearchTicketOrigins } as SearchAclPrincipal),
      })).hits.map((hit) => hit.id);

    beforeAll(async () => {
      const seed = await knex('tickets').first('tenant', 'ticket_id');
      const createdBy = (await knex('users').where({ tenant }).first('user_id')).user_id;
      const mk = async (title: string, externalId: string, portalVisible: boolean) => {
        const ticketId = uuidv4();
        await cloneRow('tickets', { tenant, ticket_id: seed.ticket_id }, {
          ticket_id: ticketId, client_id: ownClientId, title,
          ticket_number: `OB-${ticketId.slice(0, 8)}`, updated_at: new Date('2026-01-01T00:00:00.000Z'),
        });
        createdTickets.push(ticketId);
        await knex('external_entity_links').insert({
          tenant, entity_type: 'ticket', entity_id: ticketId, ticket_id: ticketId,
          system: 'psa_import', external_id: externalId, relationship: 'origin',
          portal_visible: portalVisible, created_by: createdBy,
        });
        const number = (await knex('tickets').where({ tenant, ticket_id: ticketId }).first('ticket_number')).ticket_number;
        legacyDocs.push({ ticketId, title, subtitle: `Scope Own Co | ${number}` });
        return ticketId;
      };
      publicOriginTicketId = await mk('Migrated from the old helpdesk', ORIGIN_NUMBER, true);
      privateOriginTicketId = await mk('Mirrored from a private tracker', PRIVATE_ORIGIN_NUMBER, false);
    }, 300_000);

    // Both cases run the migration and this suite's order is shuffled, so each
    // one starts from the row an older indexer wrote — no origin number
    // anywhere in it — rather than from whatever the other case left behind.
    beforeEach(async () => {
      for (const { ticketId, title, subtitle } of legacyDocs) {
        await knex('app_search_index').where({ tenant, object_type: 'ticket', object_id: ticketId }).delete();
        await knex('app_search_index').insert(docRow(ticketId, title, subtitle));
      }
    });

    it('makes a recorded origin number searchable without waiting for a ticket event', async () => {
      expect(await originSearch(ORIGIN_NUMBER)).not.toContain(publicOriginTicketId);

      await originMigration.up(knex);

      expect(await originSearch(ORIGIN_NUMBER)).toContain(publicOriginTicketId);
      const doc = await knex('app_search_index')
        .where({ tenant, object_type: 'ticket', object_id: publicOriginTicketId }).first('subtitle', 'metadata');
      const metadata = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : doc.metadata;
      expect(doc.subtitle.endsWith(` | ${ORIGIN_NUMBER}`)).toBe(true);
      expect(metadata.originIdentifier).toBe(ORIGIN_NUMBER);
      // What the indexer itself would write for that ticket now.
      const rebuilt = await ticketIndexer.loadOne(knex, tenant, publicOriginTicketId);
      expect(doc.subtitle).toBe(rebuilt!.subtitle);
      expect(metadata).toEqual(rebuilt!.metadata);
      // A principal without origin search still cannot see the number.
      expect(await originSearch(ORIGIN_NUMBER, false)).not.toContain(publicOriginTicketId);
    });

    it('leaves a private origin link out of the index, and re-runs as a no-op', async () => {
      await originMigration.up(knex);
      const docOf = (objectId: string) => knex('app_search_index')
        .where({ tenant, object_type: 'ticket', object_id: objectId }).first('subtitle', 'metadata');

      const privateDoc = await docOf(privateOriginTicketId);
      expect(JSON.stringify(privateDoc)).not.toContain(PRIVATE_ORIGIN_NUMBER);
      expect(await originSearch(PRIVATE_ORIGIN_NUMBER)).not.toContain(privateOriginTicketId);

      const before = await docOf(publicOriginTicketId);
      await originMigration.up(knex);
      expect(await docOf(publicOriginTicketId)).toEqual(before);
    });
  });

  describe('strict NULL-scope ACL for ticket types', () => {
    beforeAll(async () => {
      // Independent of the migration test: own docs are scoped, the other client's docs are legacy NULL-scope.
      await knex('app_search_index').where({ tenant })
        .whereIn('object_id', [ownTicketId, ownCommentId]).update({ client_scope_id: ownClientId });
      await knex('app_search_index').where({ tenant })
        .whereIn('object_id', [otherTicketId, otherCommentId]).update({ client_scope_id: null });
    });

    it('scoped portal principal gets no ticket signal from NULL-scope docs (counts and results)', async () => {
      const { groups, results } = await searchAs(principal({ clientAccess: { mode: 'scoped', clientIds: [ownClientId] } }));
      expect(groups.ticket).toBe(1); // own ticket only
      expect(groups.ticket_comment).toBe(1); // own comment only
      expect(groups.kb_article).toBe(1); // non-ticket NULL-scope doc is still tenant-wide
      expect(results).not.toContain(`ticket:${otherTicketId}`);
      expect(results).not.toContain(`ticket_comment:${otherCommentId}`);
    });

    it('a scoped principal on an unrelated client sees zero ticket counts', async () => {
      const { groups } = await searchAs(principal({ clientAccess: { mode: 'scoped', clientIds: [uuidv4()] } }));
      expect(groups.ticket ?? 0).toBe(0);
      expect(groups.ticket_comment ?? 0).toBe(0);
      expect(groups.kb_article).toBe(1);
    });

    it('internal / mode:all principals still count and see the NULL-scope docs', async () => {
      const { groups, results } = await searchAs(principal({ isInternal: true, clientAccess: { mode: 'all' } }));
      expect(groups.ticket).toBe(2);
      expect(groups.ticket_comment).toBe(2);
      expect(results).toContain(`ticket:${otherTicketId}`);
      expect(results).toContain(`ticket_comment:${otherCommentId}`);
    });
  });

  describe('one-statement search page', () => {
    const statementsDuring = async <T>(work: () => Promise<T>): Promise<{ result: T; statements: number }> => {
      let statements = 0;
      const listener = () => { statements += 1; };
      knex.on('query', listener);
      try {
        return { result: await work(), statements };
      } finally {
        knex.removeListener('query', listener);
      }
    };

    // Score decays with now(), which moves between statements: compare it approximately, everything else exactly.
    const expectSameHits = (actual: SearchIndexHit[], expected: SearchIndexHit[]) => {
      expect(actual.map(({ score: _score, ...rest }) => rest)).toEqual(expected.map(({ score: _score, ...rest }) => rest));
      actual.forEach((hit, i) => expect(hit.score).toBeCloseTo(expected[i].score, 6));
    };

    it.each([
      ['an unrestricted principal', () => principal({ isInternal: true, clientAccess: { mode: 'all' } })],
      ['a client-scoped principal', () => principal({ clientAccess: { mode: 'scoped', clientIds: [ownClientId] } })],
    ])('reads the same hits and counts as the separate queries for %s, in one statement', async (_label, makeAcl) => {
      const acl = await prepare(makeAcl());
      const base = { knex, tenant, query: TERM, allowedTypes: ['ticket', 'ticket_comment', 'kb_article'] as any, acl };

      const { result: first, statements } = await statementsDuring(() => runSearchPage({ ...base, limit: 2 }));
      expect(statements).toBe(1);
      expect(first.countsByType).toEqual(await countSearchMatchesByType(base));
      expectSameHits(first.hits, await runSearchQuery({ ...base, limit: 2 }));

      // Counts cover every match, not the page; the cursor continues where the page stopped. The
      // continuation uses the recency order: a relevance cursor re-scores against a later now().
      const total = Object.values(first.countsByType).reduce((sum, n) => sum + n, 0);
      expect(total).toBeGreaterThan(first.hits.length);
      const recent = { ...base, sort: 'recent' as const };
      const head = await runSearchPage({ ...recent, limit: 2 });
      const cursor = encodeSearchCursor(head.hits[head.hits.length - 1]);
      const tail = await runSearchPage({ ...recent, limit: 50, cursor });
      expectSameHits(tail.hits, await runSearchQuery({ ...recent, limit: 50, cursor }));
      expect(tail.countsByType).toEqual(first.countsByType);
      expect([...head.hits, ...tail.hits].map((h) => `${h.type}:${h.id}`))
        .toEqual((await runSearchQuery({ ...recent, limit: 50 })).map((h) => `${h.type}:${h.id}`));
      expect(head.hits.length + tail.hits.length).toBe(total);
    });
  });
});
