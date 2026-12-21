import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const migration = require(
  path.resolve(__dirname, '../../../../migrations/20261220120000_add_service_request_scope_to_client_portal_visibility_groups.cjs'),
);

const makeKnex = (opts: { existing?: string[] } = {}) => {
  const raw = vi.fn(async (sql: string, bindings?: unknown[]) => {
    if (sql.includes('FROM pg_constraint')) {
      return { rows: [{ present: (opts.existing ?? []).includes(String(bindings?.[0])) }] };
    }
    return { rows: [] };
  });
  return { raw };
};
const statements = (knex: ReturnType<typeof makeKnex>) =>
  knex.raw.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' ').trim());

describe('service request scope migration', () => {
  it('runs untransacted for concurrent index creation and Citus DDL ordering', () => {
    expect(migration.config).toEqual({ transaction: false });
  });

  it('adds nullable column, backfills from ticket_scope, then sets default/not null and constraint', async () => {
    const knex = makeKnex();
    await migration.up(knex);
    const all = statements(knex).join('\n');

    expect(all).toContain('ADD COLUMN IF NOT EXISTS service_request_scope text');
    expect(all).toContain('WHEN ticket_scope IN (\'client\', \'contact\') THEN ticket_scope');
    expect(all).toContain('WHERE service_request_scope IS NULL');
    expect(all).toContain("SET DEFAULT 'contact'");
    expect(all).toContain('SET NOT NULL');
    expect(all).toContain("CHECK (service_request_scope IN ('client', 'contact', 'group'))");
    expect(all).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contacts_tenant_client_visibility_group');

    const backfillIndex = statements(knex).findIndex((s) => s.includes('WHEN ticket_scope IN'));
    const defaultIndex = statements(knex).findIndex((s) => s.includes("SET DEFAULT 'contact'"));
    expect(backfillIndex).toBeGreaterThan(-1);
    expect(defaultIndex).toBeGreaterThan(backfillIndex);
  });

  it('is idempotent: does not re-add an existing constraint', async () => {
    const knex = makeKnex({
      existing: ['client_portal_visibility_groups_service_request_scope_check'],
    });
    await migration.up(knex);
    expect(statements(knex).filter((s) => s.includes('ADD CONSTRAINT'))).toEqual([]);
  });

  it('drops constraint, column and index on down', async () => {
    const knex = makeKnex();
    await migration.down(knex);
    const all = statements(knex).join('\n');
    expect(all).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_contacts_tenant_client_visibility_group');
    expect(all).toContain('DROP CONSTRAINT IF EXISTS client_portal_visibility_groups_service_request_scope_check');
    expect(all).toContain('DROP COLUMN IF EXISTS service_request_scope');
  });
});
