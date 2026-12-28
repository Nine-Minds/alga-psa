import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const createTable = require(path.resolve(__dirname, '../20261222120000_create_client_invoice_copy_recipients.cjs'));
const addSwitch = require(path.resolve(__dirname, '../20261222120100_add_no_invoice_copies_to_billing_profiles.cjs'));

const TABLE = 'client_invoice_copy_recipients';

/** A knex double that records the DDL a migration asks for; `distributed` answers the Citus probes. */
function fakeKnex(distributed = false) {
  const raw = vi.fn(async (statement: string, bindings?: unknown[]) => {
    const sql = String(statement);
    if (sql.includes('extname')) return { rows: [{ has_citus: distributed }] };
    if (sql.includes("proname = 'create_distributed_table'")) return { rows: [{ exists: distributed }] };
    if (sql.includes('pg_dist_partition')) {
      return { rows: [{ is_distributed: distributed && String(bindings?.[0] ?? '') !== TABLE }] };
    }
    if (sql.includes('pg_constraint')) return { rows: [{ present: false }] };
    return { rows: [] };
  });

  const columns: string[] = [];
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  const chain = (): unknown => {
    const self: unknown = new Proxy({}, { get: () => () => self });
    return self;
  };
  const table = new Proxy({}, {
    get: (_target, kind: string) => (...args: unknown[]) => {
      calls.push({ kind, args });
      if (!['primary', 'check', 'index', 'dropColumn'].includes(kind)) columns.push(String(args[0]));
      return chain();
    },
  });
  const schema = {
    hasTable: vi.fn(async () => false),
    hasColumn: vi.fn(async () => false),
    createTable: vi.fn(async (_name: string, build: (t: typeof table) => void) => { build(table); }),
    alterTable: vi.fn(async (_name: string, build: (t: typeof table) => void) => { build(table); }),
    dropTableIfExists: vi.fn(async () => undefined),
  };
  const knex: Record<string, unknown> = { raw, schema, fn: { now: () => 'now()' } };
  knex.transaction = async (work: (trx: unknown) => Promise<unknown>) => work(knex);

  return {
    knex, schema, columns, calls,
    sql: () => raw.mock.calls.map(([statement]) => String(statement).replace(/\s+/g, ' ').trim()).join('\n'),
  };
}

describe('create_client_invoice_copy_recipients migration', () => {
  it('creates the table with tenant in the primary key', async () => {
    const k = fakeKnex();
    await createTable.up(k.knex);

    expect(k.schema.createTable).toHaveBeenCalledWith(TABLE, expect.any(Function));
    expect(k.columns).toEqual([
      'tenant', 'recipient_id', 'client_id', 'billing_profile_id', 'contact_name_id', 'contact_email_address',
      'email', 'name', 'display_order', 'created_at', 'created_by', 'updated_at',
    ]);
    expect(k.calls.find((call) => call.kind === 'primary')?.args[0]).toEqual(['tenant', 'recipient_id']);
  });

  it('cascades from the client, the profile and the contact, so none of the deletes is blocked', async () => {
    const k = fakeKnex();
    await createTable.up(k.knex);

    for (const [name, column, parent] of [
      ['client', 'client_id', 'clients'],
      ['profile', 'billing_profile_id', 'client_billing_profiles'],
      ['contact', 'contact_name_id', 'contacts'],
    ]) {
      expect(k.sql()).toContain(
        `ADD CONSTRAINT ${TABLE}_${name}_foreign FOREIGN KEY (tenant, ${column}) REFERENCES ${parent} (tenant, ${column}) ON DELETE CASCADE`,
      );
    }
  });

  it('has no foreign key to the additional addresses, which every contact save deletes and re-inserts', async () => {
    const k = fakeKnex();
    await createTable.up(k.knex);
    expect(k.sql()).not.toContain('contact_additional_email_addresses');
  });

  it('distributes co-located with contacts only when contacts is distributed', async () => {
    const distribute = `SELECT create_distributed_table('${TABLE}', 'tenant', colocate_with => 'contacts')`;
    const citus = fakeKnex(true);
    await createTable.up(citus.knex);
    expect(citus.sql()).toContain(distribute);

    const plain = fakeKnex(false);
    await createTable.up(plain.knex);
    expect(plain.sql()).not.toContain('SELECT create_distributed_table');
  });

  it('runs untransacted and drops the table on the way down', async () => {
    expect(createTable.config).toEqual({ transaction: false });
    const k = fakeKnex();
    await createTable.down(k.knex);
    expect(k.schema.dropTableIfExists).toHaveBeenCalledWith(TABLE);
  });
});

describe('add_no_invoice_copies_to_billing_profiles migration', () => {
  it('adds the switch once', async () => {
    const k = fakeKnex();
    await addSwitch.up(k.knex);
    expect(k.schema.alterTable).toHaveBeenCalledWith('client_billing_profiles', expect.any(Function));
    expect(k.columns).toEqual(['no_invoice_copies']);

    const again = fakeKnex();
    again.schema.hasColumn.mockResolvedValue(true);
    await addSwitch.up(again.knex);
    expect(again.schema.alterTable).not.toHaveBeenCalled();
  });
});
