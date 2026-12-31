import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RULES, scanSource } from '../guard-citus-sql.mjs';

const guardScript = new URL('../guard-citus-sql.mjs', import.meta.url).pathname;
const repoRoot = new URL('../..', import.meta.url).pathname;

const rulesFor = (source) => scanSource('fixture.ts', source).map((finding) => finding.rule);

test('the repository passes the Citus SQL guard', () => {
  const result = spawnSync(process.execPath, [guardScript], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('every rule is exercised by a case below', () => {
  assert.deepEqual(RULES.map((rule) => rule.id).sort(), [
    'raw-sql-recursive-cte-tenant', 'raw-sql-returning-expression', 'raw-sql-upsert-function', 'returning-expression', 'upsert-function',
  ]);
});

test('flags a cast or function handed to .returning()', () => {
  assert.deepEqual(rulesFor("await db('jobs').update({ state: 'x' }).returning(knex.raw('updated_at::text as updated_at'));"), ['returning-expression']);
  assert.deepEqual(rulesFor("await db('jobs').update(v).returning(trx.raw(`to_char(preflighted_at, 'YYYY') as version`));"), ['returning-expression']);
  assert.deepEqual(rulesFor("await db('jobs').update(v).returning(['id', knex.raw('now() as at')]);"), ['returning-expression']);
  assert.deepEqual(rulesFor("await db('jobs').update(v).returning('lower(name)');"), ['returning-expression']);
});

test('accepts plain columns in .returning()', () => {
  assert.deepEqual(rulesFor("await db('jobs').update(v).returning('updated_at');"), []);
  assert.deepEqual(rulesFor("await db('jobs').insert(v).returning(['id', 'tenant']);"), []);
  assert.deepEqual(rulesFor("await db('jobs').insert(v).returning('*');"), []);
});

test('flags a non-immutable function in .onConflict().merge()', () => {
  assert.deepEqual(rulesFor("await db('t').insert(row).onConflict(['tenant', 'id']).merge({ name, updated_at: knex.fn.now() });"), ['upsert-function']);
  assert.deepEqual(rulesFor("await db('t').insert(row).onConflict('id').merge({ updated_at: trx.raw('now()') });"), ['upsert-function']);
  assert.deepEqual(rulesFor("await db('t').insert(row).onConflict('id').merge({ updated_at: trx.raw(sql) });"), ['upsert-function']);
});

test('accepts merges that take their values from the inserted row', () => {
  assert.deepEqual(rulesFor("await db('t').insert({ ...row, updated_at: knex.fn.now() }).onConflict('id').merge();"), []);
  assert.deepEqual(rulesFor("await db('t').insert(row).onConflict('id').merge(['name', 'updated_at']);"), []);
  assert.deepEqual(rulesFor("await db('t').insert(row).onConflict('id').merge({ updated_at: knex.raw('excluded.updated_at') });"), []);
  assert.deepEqual(rulesFor("const merged = lodash.merge({ at: knex.fn.now() }, other);"), []);
});

test('accepts fn.now() where Citus allows it', () => {
  assert.deepEqual(rulesFor("await db('t').where({ tenant, id }).update({ updated_at: knex.fn.now() });"), []);
  assert.deepEqual(rulesFor("await db('t').insert({ tenant, created_at: knex.fn.now() });"), []);
});

test('flags the same shapes written as raw SQL', () => {
  assert.deepEqual(rulesFor("await knex.raw(`UPDATE jobs SET state = ? WHERE tenant = ? RETURNING updated_at::text`, [s, t]);"), ['raw-sql-returning-expression']);
  assert.deepEqual(rulesFor("await knex.raw(`INSERT INTO t (tenant, id) VALUES (?, ?) ON CONFLICT (tenant, id) DO UPDATE SET updated_at = now()`, [t, i]);"), ['raw-sql-upsert-function']);
});

test('accepts raw SQL that returns plain columns and merges from EXCLUDED', () => {
  assert.deepEqual(rulesFor("await knex.raw(`UPDATE jobs SET updated_at = now() WHERE tenant = ? RETURNING updated_at`, [t]);"), []);
  assert.deepEqual(rulesFor("await knex.raw(`INSERT INTO t (tenant, id, updated_at) VALUES (?, ?, now()) ON CONFLICT (tenant, id) DO UPDATE SET updated_at = EXCLUDED.updated_at`, [t, i]);"), []);
});

test('flags a recursive CTE arm whose tenant is not bound', () => {
  const merged = (first, second) => `query.whereRaw(\`EXISTS (WITH RECURSIVE owners AS (
    SELECT client_id, merged_into_client_id FROM clients WHERE tenant = ${first} AND client_id = call.matched_client_id
    UNION
    SELECT c.client_id, c.merged_into_client_id FROM owners o JOIN clients c ON c.tenant = ${second} AND c.client_id = o.merged_into_client_id
  ) SELECT 1 FROM owners)\`, [tenant, tenant]);`;
  const flagged = ['raw-sql-recursive-cte-tenant'];
  assert.deepEqual(rulesFor(merged('call.tenant', 'call.tenant')), flagged);
  assert.deepEqual(rulesFor(merged('?', 'o.tenant')), flagged);
  assert.deepEqual(rulesFor(merged('call.tenant', '?')), flagged);
  assert.deepEqual(rulesFor(merged('?', '?')), []);
  assert.deepEqual(rulesFor(merged(':tenant', '$2')), []);
});

test('accepts recursive CTEs that read no table or splice in built queries', () => {
  assert.deepEqual(rulesFor('await knex.raw(`WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n`);'), []);
  assert.deepEqual(rulesFor('await knex.raw(`WITH RECURSIVE chain AS (${root.sql} UNION ALL ${step.sql}) SELECT 1 FROM chain`, bindings);'), []);
});
