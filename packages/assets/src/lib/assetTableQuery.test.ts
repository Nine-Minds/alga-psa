import knex from 'knex';
import { describe, expect, it } from 'vitest';
import { applyAssetTableColumns, sortAssetTable } from './assetTableQuery';
import { applyAssetListFilters } from './assetListFilters';

const db = knex({ client: 'pg' });
function build(by: string, filters?: Parameters<typeof applyAssetTableColumns>[1]) {
  const query = db('assets');
  applyAssetTableColumns(query, filters, by, ['allowed'], { 'contact:123': 'Rosa' });
  sortAssetTable(query, by, 'asc');
  return query.toSQL();
}

describe('asset table SQL', () => {
  it('does not join extension tables for ordinary sorts and always breaks ties by id', () => {
    expect(build('manufacturer').sql).toContain('lower(assets.manufacturer) asc nulls last');
    expect(build('name').sql).not.toContain('join');
    expect(build('name').sql).toMatch(/"assets"\."asset_id" asc$/);
    expect(build('constructor').sql).toEqual(build('unknown').sql);
  });

  it('binds literal text and scopes device joins by tenant and type', () => {
    const query = build('patching', { model: 'A_1%', os: '11', patching: 'failed' });
    expect(query.sql).toContain('"ws"."tenant" = "assets"."tenant"');
    expect(query.sql).toContain('"sv"."tenant" = "assets"."tenant"');
    expect(query.sql).not.toContain('printer_assets');
    expect(query.bindings).toEqual(expect.arrayContaining(['workstation', 'server', '%A\\_1\\%%', '%11%', 'failed']));
  });

  it('orders only by permitted group and holder names and the open checkout date', () => {
    expect(build('group', { group: 'Lab' }).bindings).toEqual(['allowed', '%Lab%']);
    expect(build('held_by', { held_by: 'Ros' }).bindings).toEqual(['{"contact:123":"Rosa"}', '%Ros%']);
    expect(build('due').sql).toContain('"co"."checked_in_at" is null');
    expect(build('due').bindings).toEqual(['asset', 'open']);
  });

  it('ORs values within a status filter and intersects filters', () => {
    const query = db('assets');
    applyAssetListFilters(query, { trx: db as unknown as import('knex').Knex.Transaction, tenant: 'tenant',
      params: { statuses: ['active', 'retired'], agent_statuses: ['online', 'offline'] } });
    expect(query.toSQL().sql).toContain('"assets"."status" in (?, ?) and "assets"."agent_status" in (?, ?)');
  });
});
