import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { ticketFiltersToPredicates } from '@alga-psa/tickets/lib/ticketFilterPredicates';
import { ChangedSinceLoad } from '@alga-psa/tickets/lib/changedSinceLoad';
import { handleTicketListChangeForDashboard } from '@alga-psa/tickets/lib/liveTicketChangeWiring';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), first = randomUUID(), second = randomUUID(), custom = randomUUID(), old = randomUUID(), standard = randomUUID();
beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE categories (tenant text, category_id text, standard_category_id text);
    CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
    CREATE TABLE tickets (tenant text, ticket_id text, category_id text, subcategory_id text);
  `);
  await fixture.db('categories').insert([
    { tenant, category_id: first, standard_category_id: standard },
    { tenant, category_id: second, standard_category_id: standard },
    { tenant, category_id: custom, standard_category_id: null },
  ]);
  await fixture.db('itil_category_remap').insert({ tenant, old_category_id: old, standard_category_id: standard });
  await fixture.db('tickets').insert({ tenant, ticket_id: 'new-ticket', category_id: second });
  await fixture.db('tickets').insert({ tenant: randomUUID(), ticket_id: 'foreign', category_id: second });
});
afterEach(async () => fixture.close());

it.each(['include', 'exclude', 'saved'])('live %s uses the same standard-category SQL membership as a refreshed list', async kind => {
  const filters: any = {
    boardFilterState: 'all', statusId: 'all', showOpenOnly: false,
    ...(kind === 'include' ? { categoryIds: [first] } : kind === 'exclude' ? { excludeCategoryIds: [first] }
      : { where: { join: 'and', clauses: [{ path: 'category_id', operator: 'equals', value: old }] } }),
  };
  const state = new ChangedSinceLoad();
  state.load([], filters, 'viewer', 0);
  const event: any = { ticketId: 'new-ticket', changeKind: 'created', statusId: 'open', boardId: null, assigneeIds: [], categoryIds: [second], actorUserId: 'author', updatedAt: '2026-01-02', searchText: '' };
  let query: Promise<void> | undefined;
  const reconcile = () => {
    query = (async () => {
      const predicate = { join: 'and' as const, clauses: [ticketFiltersToPredicates(filters, {
        nowIso: new Date().toISOString(), timeZone: 'UTC', userId: 'viewer', assignedToMeBypass: false, ticketTagIdsByText: {},
      }), ...(filters.where?.clauses ?? [])] };
      const fragment = compilePredicateFragment(createTicketQuerySchema(), predicate, { rootAlias: 't', tenant });
      const rows = await fixture.db('tickets as t').where('t.tenant', tenant).whereRaw(fragment.sql, fragment.bindings).select('ticket_id');
      state.setFallbackSnapshot({ since: 0, asOf: Date.now(), newCount: rows.length, updatedCount: 0, boards: {} });
    })();
  };
  handleTicketListChangeForDashboard(event, state, '', () => {}, reconcile);
  expect(query).toBeDefined();
  await query;
  expect(state.getCounts().newCount).toBe(kind === 'exclude' ? 0 : 1);
  await fixture.db('tickets').where({ tenant }).update({ category_id: custom });
  handleTicketListChangeForDashboard({ ...event, categoryIds: [custom] }, state, '', () => {}, reconcile);
  await query;
  expect(state.getCounts().newCount).toBe(kind === 'exclude' ? 1 : 0);
});
