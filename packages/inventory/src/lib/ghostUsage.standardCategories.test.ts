import { afterEach, beforeEach, expect, it } from 'vitest';
import { itilSqliteKnex } from '../../../../server/test-utils/itilSqliteKnex';
import { queryGhostUsageReport, selectClassifiableCandidates } from './ghostUsage';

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
  for (const board of ['a', 'b']) {
    await fixture.db('boards').insert({ tenant: 'tenant-1', board_id: board, board_name: board, is_inactive: false });
    for (const category of ['hardware', 'server']) await fixture.db('categories').insert({
      tenant: 'tenant-1', category_id: `${board}-${category}`, category_name: category, board_id: board,
      parent_category: category === 'server' ? `${board}-hardware` : null, standard_category_id: category,
    });
    await fixture.db('tickets').insert({ tenant: 'tenant-1', ticket_id: board, ticket_number: board, title: board,
      board_id: board, category_id: `${board}-hardware`, subcategory_id: `${board}-server`, is_closed: true });
  }
  await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: 'custom', category_name: 'hardware', board_id: 'custom' });
  await fixture.db('tickets').insert({ tenant: 'tenant-1', ticket_id: 'custom', category_id: 'custom', is_closed: true });
  await fixture.db('tickets').insert({ tenant: 'tenant-2', ticket_id: 'foreign', category_id: 'a-hardware', is_closed: true });
});
afterEach(async () => fixture.close());

it.each(['hardware', 'server'])('the grouped %s option includes both boards in counts, candidates and classification', async category => {
  const result = await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: [`a-${category}`] });
  expect(result.funnel).toMatchObject({ hardware_scoped: 2, candidates: 2 });
  expect(result.candidates.map(row => row.ticket_id).sort()).toEqual(['a', 'b']);
  expect(result.categories.filter(row => row.category_id.endsWith(`-${category}`))).toHaveLength(1);
  expect((await selectClassifiableCandidates(fixture.db, 'tenant-1', { categoryIds: [`a-${category}`] }, 10)).sort()).toEqual(['a', 'b']);
});
it('retains board scope and exact matching for custom categories', async () => {
  expect((await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: ['a-hardware'], boardIds: ['b'] })).candidates.map(row => row.ticket_id)).toEqual(['b']);
  expect((await queryGhostUsageReport(fixture.db, 'tenant-1', { categoryIds: ['custom'] })).candidates.map(row => row.ticket_id)).toEqual(['custom']);
});
