import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { matchingRuleTemplateIds } from '@alga-psa/shared/lib/ticketChecklists/applyTemplates';
import { translateStandardCategoryForBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { itilSqliteKnex } from '../../test-utils/itilSqliteKnex';

const file = resolve(__dirname, '../20261124120000_itil_categories_per_board.cjs');
// Exercise the migration's real data phases without invoking schema/bootstrap on a shared server.
const migration = runInNewContext(`${readFileSync(file, 'utf8')}\n;({ migrateTenant, revertTenant, loadStandardSet });`, {
  require: createRequire(file), exports: {},
});
let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID(), author = randomUUID();
const board1 = randomUUID(), board2 = randomUUID(), customBoard = randomUUID();
const standard = randomUUID(), childStandard = randomUUID(), old = randomUUID(), oldChild = randomUUID();
const clause = (path: string, value: any, operator = 'equals') => ({ path, operator, value });
const and = (...clauses: any[]) => ({ join: 'and', clauses });

beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text,
      standard_category_id text, is_from_itil_standard integer, created_by text, created_at text DEFAULT CURRENT_TIMESTAMP, display_order integer);
    CREATE TABLE boards (tenant text, board_id text, category_type text, list_view_settings text);
    CREATE TABLE users (tenant text, user_id text, created_at text);
    CREATE TABLE standard_categories (id text, category_name text, parent_category_uuid text, display_order integer, is_itil_standard integer);
    CREATE TABLE itil_category_remap (tenant text, remap_id text, kind text, board_id text, standard_category_id text,
      old_category_id text, new_category_id text, old_parent_category text, created_at text DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE tickets (tenant text, ticket_id text, board_id text, category_id text, subcategory_id text);
    CREATE TABLE checklist_templates (tenant text, template_id text, is_active integer);
    CREATE TABLE checklist_template_apply_rules (tenant text, apply_rule_id text, board_id text, category_id text, subcategory_id text, "where" text, where_version integer, template_id text, is_enabled integer);
  `);
  await fixture.db('standard_categories').insert([
    { id: standard, category_name: 'Hardware', parent_category_uuid: null, is_itil_standard: true, display_order: 1 },
    { id: childStandard, category_name: 'Server', parent_category_uuid: standard, is_itil_standard: true, display_order: 2 },
  ]);
  await fixture.db('boards').insert([board1, board2, customBoard].map(board_id => ({ tenant, board_id, category_type: board_id === customBoard ? 'custom' : 'itil' })));
  await fixture.db('categories').insert([
    { tenant, category_id: old, category_name: 'Hardware', board_id: customBoard, parent_category: null, created_by: author, is_from_itil_standard: true },
    { tenant, category_id: oldChild, category_name: 'Server', board_id: null, parent_category: old, created_by: author, is_from_itil_standard: true },
  ]);
});
afterEach(async () => fixture.close());
const up = async () => migration.migrateTenant(fixture.db, tenant, await migration.loadStandardSet(fixture.db));
const copy = async (board: string, id = standard) => (await fixture.db('categories').where({ tenant, board_id: board, standard_category_id: id }).first()).category_id;

it('retains every mapped identity without requiring a board-scoped reference, and translates fixed workflow selections', async () => {
  await up();
  expect(await fixture.db('categories').where({ tenant, category_id: old }).first()).toMatchObject({ board_id: customBoard, standard_category_id: null, is_from_itil_standard: false });
  expect(await translateStandardCategoryForBoard(fixture.db, tenant, old, board2)).toBe(await copy(board2));
  expect(await translateStandardCategoryForBoard(fixture.db, tenant, oldChild, board2)).toBe(await copy(board2, childStandard));
  expect(await translateStandardCategoryForBoard(fixture.db, otherTenant, old, board2)).toBeNull();
  const journal = await fixture.db('itil_category_remap').where({ tenant }).orderBy('remap_id');
  await up();
  expect(await fixture.db('itil_category_remap').where({ tenant }).orderBy('remap_id')).toEqual(journal);
});

it('old all-board filters and boardless checklist predicates still match both boards after flags are cleared', async () => {
  const predicate = and(clause('category_id', old));
  await fixture.db('checklist_template_apply_rules').insert({ tenant, apply_rule_id: randomUUID(), where: JSON.stringify(predicate), where_version: 1 });
  await up();
  for (const board of [board1, board2]) await fixture.db('tickets').insert({ tenant, ticket_id: board, board_id: board, category_id: await copy(board) });
  await fixture.db('tickets').insert({ tenant: otherTenant, ticket_id: randomUUID(), category_id: await copy(board1) });
  for (const path of ['category', 'category_id']) {
    const match = compilePredicateFragment(createTicketQuerySchema(), and(clause(path, [old], 'in')), { rootAlias: 't', tenant });
    expect(await fixture.db('tickets as t').where('t.tenant', tenant).whereRaw(match.sql, match.bindings).pluck('ticket_id')).toEqual([board1, board2]);
  }
  expect(JSON.parse((await fixture.db('checklist_template_apply_rules').first()).where)).toEqual(predicate);
  const templateId = randomUUID();
  await fixture.db('checklist_templates').insert({ tenant, template_id: templateId, is_active: true });
  await fixture.db('checklist_template_apply_rules').where({ tenant }).update({ template_id: templateId, is_enabled: true });
  const query = (fixture.db.client as any)._query;
  // PostgreSQL decodes jsonb and boolean expression columns for the real evaluator.
  (fixture.db.client as any)._query = async (conn: any, q: any) => {
    const result = await query(conn, q);
    for (const row of result.response.rows) {
      if (typeof row.where === 'string') row.where = JSON.parse(row.where);
      for (const key of Object.keys(row)) if (/^r\d+$/.test(key)) row[key] = Boolean(row[key]);
    }
    return result;
  };
  for (const ticketId of [board1, board2]) {
    expect(await matchingRuleTemplateIds(fixture.db as any, tenant, ticketId)).toEqual([templateId]);
  }

});

it('rewrites executable checklist predicates by branch board scope, preserves other branches and reverses them', async () => {
  const predicate = { join: 'or', clauses: [
    and(clause('board_id', board2), { join: 'or', clauses: [clause('category_id', old), clause('subcategory_id', [oldChild], 'in')] }),
    and(clause('board_id', customBoard), clause('category_id', old)),
    and(clause('category_id', old)),
  ] };
  const id = randomUUID();
  await fixture.db('checklist_template_apply_rules').insert({ tenant, apply_rule_id: id, where: JSON.stringify(predicate), where_version: 1 });
  await up();
  const read = async () => JSON.parse((await fixture.db('checklist_template_apply_rules').where({ tenant, apply_rule_id: id }).first()).where);
  const expected = structuredClone(predicate);
  expected.clauses[0].clauses[1].clauses[0].value = await copy(board2);
  expected.clauses[0].clauses[1].clauses[1].value = [await copy(board2, childStandard)];
  expect(await read()).toEqual(expected);
  await migration.revertTenant(fixture.db, tenant);
  expect(await read()).toEqual(predicate);
  expect(await fixture.db('categories').where({ tenant }).pluck('category_id')).toEqual([old, oldChild]);
});
