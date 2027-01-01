import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';
import { queryGhostUsageReport, selectClassifiableCandidates } from './ghostUsage';

const boards = { a: randomUUID(), b: randomUUID(), custom: randomUUID() };
const categories = {
  a: { hardware: randomUUID(), server: randomUUID() },
  b: { hardware: randomUUID(), server: randomUUID() },
  custom: randomUUID(),
};

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, board_id text, status_id text,
      category_id text, subcategory_id text, client_id text, closed_by text, assigned_to text, is_closed integer, closed_at text);
    CREATE TABLE statuses (tenant text, status_id text, name text, is_closed integer);
    CREATE TABLE boards (tenant text, board_id text, board_name text, is_inactive integer);
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text, standard_category_id text);
    CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE users (tenant text, user_id text, first_name text, last_name text);
    CREATE TABLE ticket_materials (tenant text, ticket_id text);
    CREATE TABLE ghost_usage_reviews (tenant text, ticket_id text, review_id text, ai_classification text,
      ai_confidence real, ai_reason text, disposition text, reviewed_at text);
  `);
  for (const board of ['a', 'b'] as const) {
    await fixture.db('boards').insert({ tenant: 'tenant-1', board_id: boards[board], board_name: board, is_inactive: false });
    for (const category of ['hardware', 'server'] as const) await fixture.db('categories').insert({
      tenant: 'tenant-1', category_id: categories[board][category], category_name: category, board_id: boards[board],
      parent_category: category === 'server' ? categories[board].hardware : null, standard_category_id: category,
    });
    await fixture.db('tickets').insert({ tenant: 'tenant-1', ticket_id: board, ticket_number: board, title: board,
      board_id: boards[board], category_id: categories[board].hardware, subcategory_id: categories[board].server, is_closed: true });
  }
  await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: categories.custom, category_name: 'hardware', board_id: boards.custom });
  await fixture.db('tickets').insert({ tenant: 'tenant-1', ticket_id: 'custom', category_id: categories.custom, is_closed: true });
  await fixture.db('tickets').insert({ tenant: 'tenant-2', ticket_id: 'foreign', category_id: categories.a.hardware, is_closed: true });
});
afterEach(async () => fixture.close());

it.each(['hardware', 'server'] as const)('the grouped %s option includes both boards in counts, candidates and classification', async category => {
  const result = await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: [categories.a[category]] });
  expect(result.funnel).toMatchObject({ hardware_scoped: 2, candidates: 2 });
  expect(result.candidates.map(row => row.ticket_id).sort()).toEqual(['a', 'b']);
  expect(result.categories.filter(row => row.category_name === category && row.category_id !== categories.custom)).toHaveLength(1);
  expect((await selectClassifiableCandidates(fixture.db, 'tenant-1', { categoryIds: [categories.a[category]] }, 10)).sort()).toEqual(['a', 'b']);
});
it('retains board scope and exact matching for custom categories', async () => {
  expect((await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: [categories.a.hardware], boardIds: [boards.b] })).candidates.map(row => row.ticket_id)).toEqual(['b']);
  expect((await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: [categories.custom] })).candidates.map(row => row.ticket_id)).toEqual(['custom']);
});
