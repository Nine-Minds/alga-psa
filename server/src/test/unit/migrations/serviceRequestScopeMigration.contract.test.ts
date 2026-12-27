import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const migration = (name: string) => require(path.resolve(__dirname, '../../../../migrations', name));
const scope = migration('20261226120000_add_service_request_scope_to_client_portal_visibility_groups.cjs');
const validation = migration('20261226120100_validate_service_request_scope_check.cjs');
const answers = migration('20261226120200_add_service_request_search_answer_projection.cjs');

const CHECK = 'client_portal_visibility_groups_service_request_scope_check';

/** Records statements; each UPDATE reports the next of `updated` rows. */
const makeKnex = ({ tenants = ['tenant-1'], updated = [] as number[] } = {}) => ({
  raw: vi.fn(async (sql: string, _bindings?: unknown[]) => {
    if (sql.includes('SELECT DISTINCT tenant')) return { rows: tenants.map((tenant) => ({ tenant })) };
    return { rows: [], rowCount: /^\s*UPDATE/.test(sql) ? updated.shift() ?? 0 : 0 };
  }),
});
const statements = (knex: ReturnType<typeof makeKnex>) =>
  knex.raw.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' ').trim());

describe('service request scope migration', () => {
  it('copies the ticket scope of limiting groups only, before the check is added', async () => {
    const knex = makeKnex();
    await scope.up(knex);
    const all = statements(knex);

    expect(all[0]).toContain('ADD COLUMN IF NOT EXISTS service_request_scope text');
    expect(all[1]).toContain("SET DEFAULT 'contact'");
    const [client, contact, ...others] = all.filter((sql) => sql.startsWith('UPDATE'));
    expect(others).toEqual([]);
    expect(client).toContain("SET service_request_scope = 'client'");
    expect(client).toContain("service_request_scope IS NULL AND limits_portal_visibility AND ticket_scope = 'client'");
    expect(contact).toContain("SET service_request_scope = 'contact'");
    expect(contact).toContain('service_request_scope IS NULL LIMIT ?');

    const check = all.findIndex((sql) => sql.includes(`ADD CONSTRAINT ${CHECK}`));
    expect(check).toBeGreaterThan(all.indexOf(contact));
    expect(all[check]).toContain("CHECK (service_request_scope IS NOT NULL AND service_request_scope IN ('client', 'contact', 'group')) NOT VALID");
    expect(all[check - 1]).toContain(`DROP CONSTRAINT IF EXISTS ${CHECK}`);
  });

  it('fills each tenant in batches until one is not full', async () => {
    const knex = makeKnex({ tenants: ['tenant-1', 'tenant-2'], updated: [1000, 3, 0, 1000, 1000, 1] });
    await scope.up(knex);
    const batches = knex.raw.mock.calls.filter(([sql]) => /^\s*UPDATE/.test(sql)).map(([, bindings]) => bindings);
    expect(batches).toEqual([
      ...Array(3).fill(['tenant-1', 'tenant-1', 1000]),
      ...Array(4).fill(['tenant-2', 'tenant-2', 1000]),
    ]);
  });

  it('validates the check in its own step and drops constraint and column on down', async () => {
    expect([scope.config, validation.config]).toEqual([{ transaction: false }, { transaction: false }]);
    const validate = makeKnex();
    await validation.up(validate);
    expect(statements(validate)).toEqual([`ALTER TABLE client_portal_visibility_groups VALIDATE CONSTRAINT ${CHECK}`]);

    const down = makeKnex();
    await scope.down(down);
    expect(statements(down)).toEqual([
      `ALTER TABLE client_portal_visibility_groups DROP CONSTRAINT IF EXISTS ${CHECK}`,
      'ALTER TABLE client_portal_visibility_groups DROP COLUMN IF EXISTS service_request_scope',
    ]);
  });

  it('creates and drops the search answer function', async () => {
    const knex = makeKnex();
    await answers.up(knex);
    await answers.down(knex);
    const [create, drop] = statements(knex);
    expect(create).toContain('CREATE OR REPLACE FUNCTION public.search_service_request_answers(payload jsonb)');
    expect(drop).toBe('DROP FUNCTION IF EXISTS public.search_service_request_answers(jsonb)');
  });
});
