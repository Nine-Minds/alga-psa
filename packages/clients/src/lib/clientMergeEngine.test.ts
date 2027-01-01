import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Behaviour tests for the merge engine against an in-memory stand-in for the
 * tenant database.
 *
 * The orchestration is what is worth testing here and it is not visible from
 * the pure planning module: *which* tables are written, in what order, and
 * whether the invariants hold afterwards — the source keeps exactly one default
 * profile, work items never arrive on the parent unattributed, a moved contact
 * still resolves its contact groups. A fake database makes those assertions
 * about state rather than about SQL strings, which is the only way they stay
 * true when the query shape changes.
 *
 * What this cannot cover is billing output: proving that a moved cycle
 * regenerates an identical invoice needs the billing engine and a real
 * database. That lives in server/src/test/integration/clientMerge.integration.test.ts
 * (TM011).
 */

type Row = Record<string, any>;

const state: Record<string, Row[]> = {};
/**
 * Which relations the edition installed. Only the enterprise-only entries of the
 * move matrix consult this; everything else is assumed present, as it is in both
 * editions.
 */
const installedTables = new Set<string>();

function table(name: string): Row[] {
  if (!state[name]) state[name] = [];
  return state[name];
}

/** Declares an edition-optional table present, the way EE migrations would. */
function install(name: string): Row[] {
  installedTables.add(name);
  return table(name);
}

let uuidCounter = 0;
const nextId = (prefix: string) => `${prefix}-${++uuidCounter}`;

/** Resolves `alias.column` and bare `column` against a joined candidate row. */
function valueOf(row: Row, key: string): any {
  if (key in row) return row[key];
  const bare = key.includes('.') ? key.slice(key.indexOf('.') + 1) : key;
  return row[bare];
}

interface Join {
  table: string;
  left: string;
  right: string;
}

class FakeBuilder {
  private predicates: Array<(row: Row) => boolean> = [];
  private joins: Join[] = [];
  private projection: string[] = [];
  private orders: Array<{ column: string; direction: string }> = [];
  private conflictColumns: string[] | null = null;
  private conflictMerge: string[] | null = null;
  private conflictIgnore = false;
  private pendingUpdate: Row | null = null;
  private returningColumn: string | null = null;

  constructor(private readonly tableName: string) {}

  addJoin(join: Join) {
    this.joins.push(join);
    return this;
  }

  where(criteria: Row | string, value?: any) {
    if (typeof criteria === 'string') {
      this.predicates.push((row) => valueOf(row, criteria) === value);
    } else {
      this.predicates.push((row) =>
        Object.entries(criteria).every(([key, expected]) => valueOf(row, key) === expected));
    }
    return this;
  }

  whereIn(column: string, values: any[]) {
    this.predicates.push((row) => values.includes(valueOf(row, column)));
    return this;
  }

  whereRaw(sql: string, [column, ids]: [string, string[]]) {
    if (sql !== '?? = ANY(?::uuid[])') throw new Error(`Unsupported predicate: ${sql}`);
    return this.whereIn(column, ids);
  }

  whereNull(column: string) {
    this.predicates.push((row) => valueOf(row, column) === null || valueOf(row, column) === undefined);
    return this;
  }

  orderBy(column: string, direction = 'asc') {
    this.orders.push({ column, direction });
    return this;
  }

  forUpdate() {
    return this;
  }

  distinct(column: string) {
    this.projection = [column];
    return this;
  }

  count(_expression: string) {
    const matched = this.resolve();
    return {
      first: async () => ({ count: String(matched.length) }),
    };
  }

  /** Knex's single-column read; the engine uses it for location-id allowlists. */
  pluck(column: string): Promise<any[]> {
    return Promise.resolve(this.resolve().map((row) => valueOf(row, column)));
  }

  whereNotIn(column: string, values: any[]) {
    this.predicates.push((row) => !values.includes(valueOf(row, column)));
    return this;
  }

  /** knex exposes `delete` beside `del`; replaceContactLocations calls the former. */
  delete(): Promise<number> {
    return this.del();
  }

  select(...columns: string[]) {
    this.projection = columns.flat();
    return this;
  }

  async first(..._columns: string[]) {
    const [row] = this.resolve();
    return row;
  }

  /** Knex builders are thenable; awaiting one runs the query it has accrued. */
  then<TResult1 = Row[] | number, TResult2 = never>(
    onFulfilled?: ((value: Row[] | number) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const result = this.pendingUpdate ? this.runUpdate()
      : this.pendingInsert ? this.runInsert() : this.resolve();
    return Promise.resolve(result).then(onFulfilled, onRejected);
  }

  update(patch: Row) {
    this.pendingUpdate = patch;
    return this;
  }

  returning(column: string) {
    this.returningColumn = column;
    return this;
  }

  private runUpdate(): Row[] | number {
    const matched = this.resolve({ raw: true });
    for (const row of matched) Object.assign(row, this.pendingUpdate);
    const column = this.returningColumn;
    return column ? matched.map((row) => ({ [column]: row[column] })) : matched.length;
  }

  async del(): Promise<number> {
    const matched = new Set(this.resolve({ raw: true }));
    const rows = table(this.tableName);
    const remaining = rows.filter((row) => !matched.has(row));
    const removed = rows.length - remaining.length;
    rows.length = 0;
    rows.push(...remaining);
    return removed;
  }

  onConflict(columns: string[]) {
    this.conflictColumns = columns;
    return this;
  }

  ignore() {
    this.conflictIgnore = true;
    return this;
  }

  merge(columns: string[]) {
    this.conflictMerge = columns;
    return this;
  }

  /**
   * Knex chains `.insert().onConflict().ignore()` on the builder and only runs
   * it when awaited, so the write is deferred to `then()` rather than executed
   * here.
   */
  insert(payload: Row | Row[], returning?: string[]) {
    this.pendingInsert = { payload, returning };
    return this;
  }

  private pendingInsert: { payload: Row | Row[]; returning?: string[] } | null = null;

  private runInsert(): Row[] {
    const { payload, returning } = this.pendingInsert!;
    const rows = Array.isArray(payload) ? payload : [payload];
    const inserted: Row[] = [];

    for (const candidate of rows) {
      const row: Row = { ...candidate };
      // The tables this engine writes all default their own key.
      if (this.tableName === 'client_billing_profiles' && !row.billing_profile_id) {
        row.billing_profile_id = nextId('profile');
      }
      if (this.tableName === 'client_merges' && !row.merge_id) {
        row.merge_id = nextId('merge');
      }
      if (this.tableName === 'client_contracts' && !row.client_contract_id) {
        row.client_contract_id = nextId('cc');
      }

      const existing = this.conflictColumns
        ? table(this.tableName).find((candidateRow) =>
          this.conflictColumns!.every((column) => candidateRow[column] === row[column]))
        : undefined;

      if (existing) {
        if (this.conflictIgnore) continue;
        if (this.conflictMerge) {
          for (const column of this.conflictMerge) existing[column] = row[column];
          inserted.push(existing);
          continue;
        }
      }

      table(this.tableName).push(row);
      inserted.push(row);
    }

    return returning
      ? inserted.map((row) => Object.fromEntries(returning.map((column) => [column, row[column]])))
      : inserted;
  }

  private resolve(options: { raw?: boolean } = {}): Row[] {
    let candidates: Row[] = table(this.tableName).map((row) => (options.raw ? row : row));

    if (this.joins.length > 0) {
      // Only ever a single join in this engine (contracts ← client_contracts),
      // so a flat merge of the matched row is enough.
      candidates = candidates.map((row) => {
        const merged: Row = { ...row };
        for (const [column, value] of Object.entries(row)) {
          merged[`${this.tableName}.${column}`] = value;
        }
        for (const join of this.joins) {
          const joinedTable = join.left.split('.')[0];
          const leftColumn = join.left.split('.')[1];
          const rightColumn = join.right.split('.')[1];
          const match = table(joinedTable).find(
            (joinedRow) => joinedRow[leftColumn] === row[rightColumn]);
          if (match) {
            for (const [column, value] of Object.entries(match)) {
              merged[`${joinedTable}.${column}`] = value;
              if (!(column in merged)) merged[column] = value;
            }
          }
        }
        return merged;
      });
    }

    let matched = candidates.filter((row) => this.predicates.every((predicate) => predicate(row)));

    for (const order of [...this.orders].reverse()) {
      matched = [...matched].sort((a, b) => {
        const left = valueOf(a, order.column);
        const right = valueOf(b, order.column);
        const comparison = left === right ? 0 : left > right ? 1 : -1;
        return order.direction === 'desc' ? -comparison : comparison;
      });
    }

    if (options.raw && this.joins.length > 0) {
      // Joined rows are projections; updates through a join are not used.
      throw new Error('Cannot mutate through a join');
    }
    return matched;
  }
}

const rawCalls: string[] = [];

const fakeTrx: any = {
  raw: vi.fn(async (sql: string, bindings?: any[]) => {
    rawCalls.push(sql);
    // The one raw statement with real semantics: re-pointing the soft parent
    // link of other clients at the merge target.
    if (sql.includes("properties->>'parent_client_id'")) {
      const [targetId, targetName, , sourceId] = bindings ?? [];
      for (const client of table('clients')) {
        if (client.properties?.parent_client_id === sourceId) {
          client.properties = {
            ...client.properties,
            parent_client_id: targetId,
            parent_client_name: targetName,
          };
        }
      }
    }
    return { rows: [] };
  }),
  fn: { now: () => 'now()' },
  schema: { hasTable: async (name: string) => installedTables.has(name) },
};

vi.mock('@alga-psa/db', () => ({
  admitOperationalWrite: vi.fn().mockResolvedValue(undefined),
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (name: string) => new FakeBuilder(name).where('tenant', tenant),
    tenantJoin: (builder: any, joinTable: string, left: string, right: string) =>
      builder.addJoin({ table: joinTable, left, right }),
  }),
}));

// The shared client-creation seam (used when the merge re-provisions a
// default billing profile) imports tenantDb from this subpath, not the
// barrel above, so it needs the same fake table lookup mocked here too.
vi.mock('@alga-psa/db/tenantDb', () => ({
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (name: string) => new FakeBuilder(name).where('tenant', tenant),
    tenantJoin: (builder: any, joinTable: string, left: string, right: string) =>
      builder.addJoin({ table: joinTable, left, right }),
  }),
}));

const coManagedWorkspaces = vi.hoisted(() => ({
  count: vi.fn(async (_trx: unknown, _options: { tenant: string; entityId: string }): Promise<number> => 0),
}));
vi.mock('@alga-psa/core/config/deletion', () => ({
  countLiveCoManagedWorkspacesForClient: coManagedWorkspaces.count,
  // The seat arrangement half of the same blocker runs against real Postgres in coManagedSeatLifecycleGuards.db.test.ts.
  countLiveCoManagedSeatArrangementsForClient: vi.fn(async () => 0),
}));

import { ClientMergeBlockedError, applyExternalRemaps, executeClientMerge, previewClientMerge } from './clientMergeEngine';

const TENANT = 'tenant-1';

function seed() {
  for (const key of Object.keys(state)) delete state[key];
  installedTables.clear();
  uuidCounter = 0;
  rawCalls.length = 0;

  for (const name of [
    'clients', 'tenant_companies', 'client_billing_profiles', 'contacts', 'tickets', 'projects',
    'interactions', 'assets', 'client_locations', 'client_inbound_email_domains', 'client_name_aliases',
    'usage_tracking', 'bucket_usage', 'ticket_materials', 'ticket_fixed_fee_services', 'project_materials', 'survey_invitations',
    'survey_responses', 'invoices', 'client_billing_cycles', 'payment_methods', 'transactions',
    'credit_tracking', 'client_tax_settings', 'client_contracts', 'contracts',
    'client_portal_visibility_groups', 'client_portal_visibility_group_contacts', 'billing_profile_contacts', 'client_merges', 'users',
    'client_portal_user_billing_profiles', 'document_associations', 'asset_associations',
    'tag_mappings', 'tenant_external_entity_mappings',
  ]) {
    state[name] = [];
  }

  table('clients').push(
    { tenant: TENANT, client_id: 'source', client_name: 'Acme North', is_inactive: false, merged_into_client_id: null, properties: {} },
    { tenant: TENANT, client_id: 'target', client_name: 'Acme Group', is_inactive: false, merged_into_client_id: null, properties: {} },
    { tenant: TENANT, client_id: 'sibling', client_name: 'Acme Depot', is_inactive: false, merged_into_client_id: null, properties: { parent_client_id: 'source', parent_client_name: 'Acme North' } },
  );

  table('client_billing_profiles').push(
    { tenant: TENANT, billing_profile_id: 'src-default', client_id: 'source', name: 'Default', is_default: true, is_system_managed_default: true, is_active: true },
    { tenant: TENANT, billing_profile_id: 'src-plant', client_id: 'source', name: 'North Plant', is_default: false, is_system_managed_default: false, is_active: true },
    { tenant: TENANT, billing_profile_id: 'tgt-default', client_id: 'target', name: 'Acme Group', is_default: true, is_system_managed_default: true, is_active: true },
  );

  table('contacts').push(
    { tenant: TENANT, contact_name_id: 'contact-1', client_id: 'source', full_name: 'Dana', email: 'dana@acme.test' },
  );
  table('client_portal_visibility_groups').push(
    { tenant: TENANT, group_id: 'group-1', client_id: 'source', name: 'Site staff' },
    { tenant: TENANT, group_id: 'group-2', client_id: 'target', name: 'Site staff' },
    { tenant: TENANT, group_id: 'group-3', client_id: 'source', name: 'Approvers' },
  );
  table('client_portal_visibility_group_contacts').push(
    { tenant: TENANT, group_id: 'group-1', contact_name_id: 'contact-1' },
    { tenant: TENANT, group_id: 'group-3', contact_name_id: 'contact-1' },
  );

  table('tickets').push(
    { tenant: TENANT, ticket_id: 'ticket-null', client_id: 'source', billing_profile_id: null },
    { tenant: TENANT, ticket_id: 'ticket-plant', client_id: 'source', billing_profile_id: 'src-plant' },
  );
  table('invoices').push(
    { tenant: TENANT, invoice_id: 'inv-1', client_id: 'source', billing_profile_id: 'src-default' },
  );
  table('client_billing_cycles').push(
    { tenant: TENANT, billing_cycle_id: 'cycle-1', client_id: 'source', billing_profile_id: 'src-plant', is_active: true },
  );

  table('users').push(
    { tenant: TENANT, user_id: 'portal-1', user_type: 'client', contact_id: 'contact-1' },
  );
}

beforeEach(seed);

describe('executeClientMerge', () => {
  it('moves pending intake to the surviving client without changing its printed tag or claim', async () => {
    table('asset_number_reservations').push({ tenant: TENANT, reservation_id: 'label-1', client_id: 'source', asset_tag: 'FTS-00431', normalized_tag: 'FTS-00431', state: 'reserved' });
    table('asset_tag_claims').push({ tenant: TENANT, normalized_tag: 'FTS-00431', owner_kind: 'reservation', owner_id: 'label-1' });
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', { sourceClientId: 'source', targetClientId: 'target' });
    expect(table('asset_number_reservations')[0]).toMatchObject({ client_id: 'target', asset_tag: 'FTS-00431', normalized_tag: 'FTS-00431', state: 'reserved' });
    expect(table('asset_tag_claims')[0]).toMatchObject({ normalized_tag: 'FTS-00431', owner_kind: 'reservation', owner_id: 'label-1' });
  });
  it('moves the profiles, keeps their ids, and leaves the source with one fresh default', async () => {
    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(result.movedProfileIds.sort()).toEqual(['src-default', 'src-plant']);
    expect(result.movedDefaultProfileId).toBe('src-default');

    const moved = table('client_billing_profiles').filter((row) => result.movedProfileIds.includes(row.billing_profile_id));
    expect(moved.every((row) => row.client_id === 'target')).toBe(true);
    expect(moved.every((row) => row.is_default === false)).toBe(true);
    expect(moved.every((row) => row.is_system_managed_default === false)).toBe(true);
    // The source's default takes the source client's name so it stays
    // identifiable among the parent's profiles.
    expect(moved.find((row) => row.billing_profile_id === 'src-default')!.name).toBe('Acme North');

    const sourceProfiles = table('client_billing_profiles').filter((row) => row.client_id === 'source');
    expect(sourceProfiles).toHaveLength(1);
    expect(sourceProfiles[0]).toMatchObject({ is_default: true, is_system_managed_default: true, name: 'Acme North' });
  });

  it('re-stamps billing history onto the target without touching its profile', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('invoices')[0]).toMatchObject({ client_id: 'target', billing_profile_id: 'src-default' });
    expect(table('client_billing_cycles')[0]).toMatchObject({ client_id: 'target', billing_profile_id: 'src-plant' });
  });

  it('stamps unattributed billing history so it cannot be stranded on the tombstone', async () => {
    // Three live write paths still produce a null profile: a sales-order invoice
    // and its transaction (salesOrderInvoicingActions) and a credit transfer
    // (creditActions). Left alone they match no moved profile, keep client_id on
    // the archived source, and drop out of the target's credit balance and AR.
    table('invoices').push(
      { tenant: TENANT, invoice_id: 'inv-so', client_id: 'source', billing_profile_id: null },
    );
    table('transactions').push(
      { tenant: TENANT, transaction_id: 'txn-so', client_id: 'source', billing_profile_id: null },
    );
    table('credit_tracking').push(
      { tenant: TENANT, credit_id: 'credit-transfer', client_id: 'source', billing_profile_id: null },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    for (const [tableName, key, id] of [
      ['invoices', 'invoice_id', 'inv-so'],
      ['transactions', 'transaction_id', 'txn-so'],
      ['credit_tracking', 'credit_id', 'credit-transfer'],
    ] as const) {
      expect(table(tableName).find((row) => row[key] === id)).toMatchObject({
        client_id: 'target',
        // The moved default, not the parent's own default: an absorbed client's
        // client-wide credit must stay inside its own segment.
        billing_profile_id: 'src-default',
      });
    }
    // What moved is what the dry run counted.
    expect(table('invoices').filter((row) => row.client_id === 'source')).toEqual([]);
  });

  it('stamps unattributed work items with the moved default instead of letting them fall to the parent', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    const tickets = table('tickets');
    expect(tickets.find((row) => row.ticket_id === 'ticket-null')).toMatchObject({
      client_id: 'target',
      billing_profile_id: 'src-default',
    });
    // A ticket that already named a profile keeps it.
    expect(tickets.find((row) => row.ticket_id === 'ticket-plant')).toMatchObject({
      client_id: 'target',
      billing_profile_id: 'src-plant',
    });
  });

  // T141/T142 — F099: what happens to rows that carry no billing profile.
  describe('billing strategy', () => {
    const seedUnstamped = () => {
      table('assets').push(
        { tenant: TENANT, asset_id: 'asset-null', client_id: 'source', billing_profile_id: null },
        { tenant: TENANT, asset_id: 'asset-plant', client_id: 'source', billing_profile_id: 'src-plant' },
      );
      table('rmm_organization_mappings').push(
        { tenant: TENANT, mapping_id: 'map-null', client_id: 'source', billing_profile_id: null },
      );
      table('projects').push(
        { tenant: TENANT, project_id: 'project-null', client_id: 'source', billing_profile_id: null },
      );
    };

    it('T141: source_profile stamps every null-profile row and records the strategy', async () => {
      seedUnstamped();

      const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        billingStrategy: 'source_profile',
      });

      expect(result.billingStrategy).toBe('source_profile');
      expect(table('client_merges')[0]).toMatchObject({ billing_strategy: 'source_profile' });
      for (const [tableName, key, id] of [
        ['tickets', 'ticket_id', 'ticket-null'],
        ['projects', 'project_id', 'project-null'],
        ['assets', 'asset_id', 'asset-null'],
        ['rmm_organization_mappings', 'mapping_id', 'map-null'],
      ] as const) {
        expect(table(tableName).find((row) => row[key] === id)).toMatchObject({
          client_id: 'target',
          billing_profile_id: 'src-default',
        });
      }
    });

    it('T142: target_default leaves them null, keeps explicit picks, and still stamps billing history', async () => {
      seedUnstamped();

      const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        billingStrategy: 'target_default',
      });

      expect(result.billingStrategy).toBe('target_default');
      expect(table('client_merges')[0]).toMatchObject({ billing_strategy: 'target_default' });
      for (const [tableName, key, id] of [
        ['tickets', 'ticket_id', 'ticket-null'],
        ['projects', 'project_id', 'project-null'],
        ['assets', 'asset_id', 'asset-null'],
        ['rmm_organization_mappings', 'mapping_id', 'map-null'],
      ] as const) {
        expect(table(tableName).find((row) => row[key] === id)).toMatchObject({
          client_id: 'target',
          // Unattributed on purpose: the chain terminates at the target default.
          billing_profile_id: null,
        });
      }
      // An explicit pick is never second-guessed by either strategy.
      expect(table('assets').find((row) => row.asset_id === 'asset-plant'))
        .toMatchObject({ client_id: 'target', billing_profile_id: 'src-plant' });
      expect(table('tickets').find((row) => row.ticket_id === 'ticket-plant'))
        .toMatchObject({ client_id: 'target', billing_profile_id: 'src-plant' });
      // Billing history is stamped regardless of the choice — an invoice with no
      // profile would drop out of the target's AR entirely.
      expect(table('invoices')[0]).toMatchObject({ client_id: 'target', billing_profile_id: 'src-default' });
    });

    it('T143: after the merge the asset carries what the alert ticket will inherit', async () => {
      seedUnstamped();
      // The asset's location default would answer for it if the column were
      // null, so pin the column: that is the value FR-F2's resolver reads first.
      await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        billingStrategy: 'source_profile',
      });

      const moved = table('assets').find((row) => row.asset_id === 'asset-null');
      expect(moved).toMatchObject({ client_id: 'target', billing_profile_id: 'src-default' });
      // So a ticket raised from that device (resolveAssetBillingProfileId ->
      // asset profile) and an alert ticket for it both land on src-default
      // rather than on the destination client's own default.
      expect(moved!.billing_profile_id).not.toBe('tgt-default');
      const mapping = table('rmm_organization_mappings').find((row) => row.mapping_id === 'map-null');
      expect(mapping).toMatchObject({ billing_profile_id: 'src-default' });
    });

    it('T143: under target_default both fall through to the destination default', async () => {
      seedUnstamped();

      await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        billingStrategy: 'target_default',
      });

      // Null on both the asset and the mapping is what makes the attribution
      // chain terminate at the target client default.
      expect(table('assets').find((row) => row.asset_id === 'asset-null')!.billing_profile_id).toBeNull();
      expect(table('rmm_organization_mappings').find((row) => row.mapping_id === 'map-null')!.billing_profile_id).toBeNull();
    });

    it('T141: source_profile is the default, so an omitted choice keeps today behaviour', async () => {
      seedUnstamped();

      const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
      });

      expect(result.billingStrategy).toBe('source_profile');
      expect(table('assets').find((row) => row.asset_id === 'asset-null'))
        .toMatchObject({ billing_profile_id: 'src-default' });
    });
  });

  it('renames a colliding visibility group instead of dropping it', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    const moved = table('client_portal_visibility_groups').find((row) => row.group_id === 'group-1');
    expect(moved).toMatchObject({ client_id: 'target', name: 'Site staff (Acme North)' });
    expect(table('contacts')[0]).toMatchObject({ client_id: 'target' });
    // The members keep every group: a membership names no client, so nothing writes it.
    expect(table('client_portal_visibility_group_contacts')).toEqual([
      { tenant: TENANT, group_id: 'group-1', contact_name_id: 'contact-1' },
      { tenant: TENANT, group_id: 'group-3', contact_name_id: 'contact-1' },
    ]);
    expect(table('client_portal_visibility_groups').find((row) => row.group_id === 'group-3'))
      .toMatchObject({ client_id: 'target', name: 'Approvers' });
  });

  it('writes the contact-to-profile assignments the operator chose', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
      contactAssignments: [
        { contactNameId: 'contact-1', billingProfileId: 'src-plant', isManager: true, canViewProfileTickets: true },
        // A profile that did not move is ignored rather than trusted.
        { contactNameId: 'contact-1', billingProfileId: 'tgt-default', canViewProfileTickets: true },
      ],
    });

    expect(table('billing_profile_contacts')).toEqual([
      expect.objectContaining({
        billing_profile_id: 'src-plant',
        contact_name_id: 'contact-1',
        is_manager: true,
        can_view_profile_tickets: true,
      }),
    ]);
  });

  it('pins the segments an unrestricted portal user has today, and can be told not to', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('client_portal_user_billing_profiles').map((row) => row.billing_profile_id).sort())
      .toEqual(['src-default', 'src-plant']);

    seed();
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
      pinPortalGrants: false,
    });
    expect(table('client_portal_user_billing_profiles')).toEqual([]);
  });

  it('demotes the source default location so the one-default-per-client index survives', async () => {
    table('client_locations').push(
      { tenant: TENANT, location_id: 'loc-source', client_id: 'source', is_default: true },
      { tenant: TENANT, location_id: 'loc-target', client_id: 'target', is_default: true },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    const locations = table('client_locations');
    // Two defaults on one client would abort the whole merge on
    // ux_client_locations_default_per_client.
    expect(locations.filter((row) => row.client_id === 'target' && row.is_default)).toHaveLength(1);
    expect(locations.find((row) => row.location_id === 'loc-source')).toMatchObject({
      client_id: 'target',
      is_default: false,
    });
  });

  it('previews the number of contact location links that will move, and the report matches', async () => {
    table('contacts').push(
      { tenant: TENANT, contact_name_id: 'ada', client_id: 'source', full_name: 'Ada', email: 'ada@acme.test' },
      { tenant: TENANT, contact_name_id: 'bob', client_id: 'source', full_name: 'Bob', email: 'bob@acme.test' },
    );
    table('client_locations').push(
      { tenant: TENANT, location_id: 'loc-source', client_id: 'source', is_default: false },
      { tenant: TENANT, location_id: 'loc-depot', client_id: 'source', is_default: false },
    );
    table('contact_locations').push(
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-source', is_primary: true },
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-depot', is_primary: false },
      { tenant: TENANT, contact_name_id: 'bob', location_id: 'loc-depot', is_primary: true },
    );

    const preview = await previewClientMerge(fakeTrx, TENANT, {
      sourceClientId: 'source',
      targetClientId: 'target',
    });
    expect(preview.counts['contact location']).toBe(3);

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });
    expect(result.counts['contact location']).toBe(preview.counts['contact location']);
  });

  it('carries every contact location link across, demoted source default included', async () => {
    table('contacts').push(
      { tenant: TENANT, contact_name_id: 'ada', client_id: 'source', full_name: 'Ada' },
      { tenant: TENANT, contact_name_id: 'bob', client_id: 'source', full_name: 'Bob' },
    );
    table('client_locations').push(
      { tenant: TENANT, location_id: 'loc-source', client_id: 'source', is_default: true },
      { tenant: TENANT, location_id: 'loc-depot', client_id: 'source', is_default: false },
      { tenant: TENANT, location_id: 'loc-target', client_id: 'target', is_default: true },
    );
    table('contact_locations').push(
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-source', is_primary: true },
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-depot', is_primary: false },
      { tenant: TENANT, contact_name_id: 'bob', location_id: 'loc-depot', is_primary: true },
    );

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    // The links key on contact and location, both of which moved wholesale, so not a row changes.
    expect(table('contact_locations')).toHaveLength(3);
    expect(result.counts['contact location']).toBe(3);
    expect(table('contact_locations').filter((row) => row.is_primary)).toHaveLength(2);
    // The demoted source default keeps its link.
    expect(table('contact_locations').find((row) => row.location_id === 'loc-source'))
      .toMatchObject({ contact_name_id: 'ada', is_primary: true });
  });

  it('fails the merge when a contact location link would end up crossing clients', async () => {
    table('contacts').push({ tenant: TENANT, contact_name_id: 'ada', client_id: 'source', full_name: 'Ada' });
    table('client_locations').push(
      { tenant: TENANT, location_id: 'loc-source', client_id: 'source', is_default: false },
      // A location of a third client: nothing in the merge moves it, so the link straddles.
      { tenant: TENANT, location_id: 'loc-third', client_id: 'sibling', is_default: false },
    );
    table('contact_locations').push(
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-source', is_primary: true },
      { tenant: TENANT, contact_name_id: 'ada', location_id: 'loc-third', is_primary: false },
    );

    await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    })).rejects.toThrow(/cross clients/);
  });

  describe('contact location assignments', () => {
    beforeEach(() => {
      table('contacts').push(
        { tenant: TENANT, contact_name_id: 'ada', client_id: 'source', full_name: 'Ada', email: 'ada@acme.test' },
        { tenant: TENANT, contact_name_id: 'bob', client_id: 'source', full_name: 'Bob', email: 'bob@acme.test' },
      );
      table('client_locations').push(
        { tenant: TENANT, location_id: 'src-head', client_id: 'source', location_name: 'Head office', is_default: false, is_active: true },
        { tenant: TENANT, location_id: 'tgt-head', client_id: 'target', location_name: ' head  OFFICE ', is_default: false, is_active: true },
        { tenant: TENANT, location_id: 'third-depot', client_id: 'sibling', location_name: 'Depot', is_default: false, is_active: true },
      );
      table('contact_locations').push(
        { tenant: TENANT, contact_name_id: 'ada', location_id: 'src-head', is_primary: true },
        { tenant: TENANT, contact_name_id: 'bob', location_id: 'src-head', is_primary: true },
      );
    });

    it('re-points a listed contact to the target location and leaves an unlisted one alone', async () => {
      const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [
          { contactNameId: 'ada', locations: [{ locationId: 'tgt-head', isPrimary: true }] },
        ],
      });

      expect(table('contact_locations').filter((row) => row.contact_name_id === 'ada'))
        .toEqual([expect.objectContaining({ location_id: 'tgt-head', is_primary: true })]);
      // Bob was not listed, so his link simply travelled with the moved source location.
      expect(table('contact_locations').filter((row) => row.contact_name_id === 'bob'))
        .toEqual([expect.objectContaining({ location_id: 'src-head', is_primary: true })]);
      expect(result.repointedContactLocationCount).toBe(1);
      expect(result.counts['contact location re-pointed']).toBe(1);
      expect(result.counts['contact location']).toBe(2);
    });

    it('clears a contact\'s links when the assignment is empty', async () => {
      const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [{ contactNameId: 'ada', locations: [] }],
      });

      expect(table('contact_locations').filter((row) => row.contact_name_id === 'ada')).toEqual([]);
      expect(result.counts['contact location']).toBe(1);
      expect(result.repointedContactLocationCount).toBe(0);
    });

    it('fails the merge when an assignment names two primaries', async () => {
      await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [{
          contactNameId: 'ada',
          locations: [
            { locationId: 'src-head', isPrimary: true },
            { locationId: 'tgt-head', isPrimary: true },
          ],
        }],
      })).rejects.toThrow(/only one primary location/);
    });

    it('fails the merge, naming the contact and location, for a third client\'s location', async () => {
      await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [{ contactNameId: 'ada', locations: [{ locationId: 'third-depot' }] }],
      })).rejects.toThrow(/ada cannot be linked to location third-depot/);
    });

    it('the dry run refuses the same third-client location the engine does, as a blocker', async () => {
      const preview = await previewClientMerge(fakeTrx, TENANT, {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [{ contactNameId: 'ada', locations: [{ locationId: 'third-depot' }] }],
      });

      expect(preview.blockers).toEqual([expect.objectContaining({
        code: 'INVALID_CONTACT_LOCATION',
        message: expect.stringMatching(/ada cannot be linked to location third-depot/),
      })]);
    });

    it('the dry run passes a source or target location, and ignores an unmoved contact', async () => {
      const preview = await previewClientMerge(fakeTrx, TENANT, {
        sourceClientId: 'source',
        targetClientId: 'target',
        contactLocationAssignments: [
          { contactNameId: 'ada', locations: [{ locationId: 'tgt-head', isPrimary: true }] },
          { contactNameId: 'bob', locations: [{ locationId: 'src-head' }] },
          // Not a contact of the source: nothing to refuse, because nothing will be applied.
          { contactNameId: 'stranger', locations: [{ locationId: 'third-depot' }] },
        ],
      });

      expect(preview.blockers).toEqual([]);
    });

    it('suggests the target location whose name matches, case- and whitespace-insensitively', async () => {
      const preview = await previewClientMerge(fakeTrx, TENANT, {
        sourceClientId: 'source',
        targetClientId: 'target',
      });

      const ada = preview.contacts.find((contact) => contact.contactNameId === 'ada');
      expect(ada?.locations).toEqual([
        expect.objectContaining({
          locationId: 'src-head',
          locationName: 'Head office',
          isPrimary: true,
          suggestedTargetLocationId: 'tgt-head',
        }),
      ]);
      expect(preview.locationsAfterMerge).toEqual(expect.arrayContaining([
        expect.objectContaining({ locationId: 'src-head', fromSource: true }),
        expect.objectContaining({ locationId: 'tgt-head', fromSource: false }),
      ]));
      // A third client's location is not part of the merged client.
      expect(preview.locationsAfterMerge.map((row) => row.locationId)).not.toContain('third-depot');
    });
  });

  it('keeps the source default location when the target has none', async () => {
    table('client_locations').push(
      { tenant: TENANT, location_id: 'loc-source', client_id: 'source', is_default: true },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('client_locations')[0]).toMatchObject({ client_id: 'target', is_default: true });
  });

  it('moves the client-keyed rows that keep a live write path pointed at the source', async () => {
    // A sales order is the sharpest case: salesOrderInvoicingActions resolves
    // the invoice client from sales_orders.client_id, so one left on the
    // tombstone raises a later invoice against an archived client and the empty
    // default profile the merge just created for it. The RMM mapping is the same
    // shape — device sync would re-populate the client the merge emptied.
    table('sales_orders').push({ tenant: TENANT, sales_order_id: 'so-1', client_id: 'source' });
    table('rmm_organization_mappings').push({ tenant: TENANT, mapping_id: 'rmm-1', client_id: 'source' });
    table('client_tax_rates').push({ tenant: TENANT, client_tax_rate_id: 'rate-1', client_id: 'source' });
    table('opportunities').push({ tenant: TENANT, opportunity_id: 'opp-1', client_id: 'source' });
    table('hour_blocks').push({ tenant: TENANT, block_id: 'hb-1', client_id: 'source' });

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    for (const name of ['sales_orders', 'rmm_organization_mappings', 'client_tax_rates', 'opportunities', 'hour_blocks']) {
      expect(table(name).map((row) => row.client_id)).toEqual(['target']);
    }
    expect(result.counts['sales order']).toBe(1);
  });

  // The fake tenantDb facade applies the tenant predicate itself, so the other-tenant row proves the
  // engine routes this move through tenantDb; it does not exercise a tenant predicate in raw SQL.
  it('moves fixed-fee entries through the tenant facade without changing billing state', async () => {
    table('ticket_fixed_fee_services').push(
      { tenant: TENANT, entry_id: 'fee-open', ticket_id: 'ticket-null', client_id: 'source', is_billed: false, billed_invoice_id: null },
      { tenant: TENANT, entry_id: 'fee-billed', ticket_id: 'ticket-plant', client_id: 'source', is_billed: true, billed_invoice_id: 'inv-1' },
      { tenant: 'other-tenant', entry_id: 'fee-other', ticket_id: 'ticket-other', client_id: 'source', is_billed: false, billed_invoice_id: null },
    );

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('ticket_fixed_fee_services')).toEqual([
      { tenant: TENANT, entry_id: 'fee-open', ticket_id: 'ticket-null', client_id: 'target', is_billed: false, billed_invoice_id: null },
      { tenant: TENANT, entry_id: 'fee-billed', ticket_id: 'ticket-plant', client_id: 'target', is_billed: true, billed_invoice_id: 'inv-1' },
      { tenant: 'other-tenant', entry_id: 'fee-other', ticket_id: 'ticket-other', client_id: 'source', is_billed: false, billed_invoice_id: null },
    ]);
    expect(result.counts['ticket fixed-fee service']).toBe(2);
  });

  it('moves a client\'s contacts together, so reports-to links and asset assignments stay within one client', async () => {
    // contacts.manager_contact_id and assets.contact_name_id are composite NO
    // ACTION FKs the merge never touches. That is only safe because the whole
    // contact set (and every asset) moves in one client-wide update: a manager
    // and their reports can never be split across the two clients.
    table('contacts').push(
      { tenant: TENANT, contact_name_id: 'boss-s', client_id: 'source', manager_contact_id: null },
      { tenant: TENANT, contact_name_id: 'staff-s', client_id: 'source', manager_contact_id: 'boss-s' },
      { tenant: TENANT, contact_name_id: 'boss-t', client_id: 'target', manager_contact_id: null },
      { tenant: TENANT, contact_name_id: 'staff-t', client_id: 'target', manager_contact_id: 'boss-t' },
    );
    table('assets').push({ tenant: TENANT, asset_id: 'asset-s', client_id: 'source', contact_name_id: 'staff-s' });

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    const contacts = table('contacts').filter((row) => ['boss-s', 'staff-s', 'boss-t', 'staff-t'].includes(row.contact_name_id));
    expect(contacts.map((row) => row.client_id)).toEqual(['target', 'target', 'target', 'target']);
    // Hierarchy untouched, and every manager link still resolves inside one client.
    expect(contacts.map((row) => row.manager_contact_id)).toEqual([null, 'boss-s', null, 'boss-t']);
    for (const contact of contacts) {
      if (!contact.manager_contact_id) continue;
      const manager = contacts.find((row) => row.contact_name_id === contact.manager_contact_id);
      expect(manager?.client_id).toBe(contact.client_id);
    }
    const asset = table('assets')[0];
    expect(asset).toMatchObject({ client_id: 'target', contact_name_id: 'staff-s' });
    expect(contacts.find((row) => row.contact_name_id === asset.contact_name_id)?.client_id).toBe(asset.client_id);
  });

  it('lets the target\'s own billing settings stand rather than moving a second row onto its key', async () => {
    // client_billing_settings is keyed (tenant, client_id): two rows cannot
    // coexist, and the client the group is now run as is the one whose settings
    // govern.
    table('client_billing_settings').push(
      { tenant: TENANT, client_id: 'source', zero_dollar_invoice_handling: 'finalized' },
      { tenant: TENANT, client_id: 'target', zero_dollar_invoice_handling: 'draft' },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('client_billing_settings')).toEqual([
      { tenant: TENANT, client_id: 'target', zero_dollar_invoice_handling: 'draft' },
    ]);
  });

  it('moves billing settings when the target has none of its own', async () => {
    table('client_billing_settings').push(
      { tenant: TENANT, client_id: 'source', zero_dollar_invoice_handling: 'finalized' },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('client_billing_settings')[0]).toMatchObject({ client_id: 'target' });
  });

  it('skips an enterprise-only table the edition never installed', async () => {
    // `credentials` and the Entra tables exist in EE only; querying a missing
    // relation inside the transaction would abort the whole merge in CE.
    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(result.counts['stored credential']).toBe(0);
    expect(state.credentials).toBeUndefined();
  });

  it('moves an enterprise table where the edition installed it, but leaves a colliding payment customer put', async () => {
    install('credentials').push({ tenant: TENANT, credential_id: 'cred-1', client_id: 'source' });
    install('client_payment_customers').push(
      { tenant: TENANT, client_id: 'source', provider_type: 'stripe', external_customer_id: 'cus_source' },
      { tenant: TENANT, client_id: 'target', provider_type: 'stripe', external_customer_id: 'cus_target' },
      { tenant: TENANT, client_id: 'source', provider_type: 'paypal', external_customer_id: 'pp_source' },
    );

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(result.counts['stored credential']).toBe(1);
    expect(table('credentials')[0]).toMatchObject({ client_id: 'target' });

    const customers = table('client_payment_customers');
    // The free slot is inherited; the contested one names a live customer at the
    // provider, so nothing is discarded on a guess.
    expect(customers.find((row) => row.external_customer_id === 'pp_source')).toMatchObject({ client_id: 'target' });
    expect(customers.find((row) => row.external_customer_id === 'cus_source')).toMatchObject({ client_id: 'source' });
    expect(customers.find((row) => row.external_customer_id === 'cus_target')).toMatchObject({ client_id: 'target' });
    expect(result.counts['payment customer']).toBe(1);
  });

  it('demotes the incoming logo the target already has a slot for', async () => {
    // Two logo rows on one entity abort the merge on
    // uq_document_associations_single_true_logo — the failure an operator hit
    // merging two clients that both had an avatar.
    table('document_associations').push(
      { tenant: TENANT, association_id: 'assoc-source', document_id: 'doc-source', entity_id: 'source', entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'default' },
      { tenant: TENANT, association_id: 'assoc-target', document_id: 'doc-target', entity_id: 'target', entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'default' },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    const associations = table('document_associations');
    expect(associations.filter((row) => row.entity_id === 'target' && row.is_entity_logo)).toHaveLength(1);
    // The target keeps its own branding and the absorbed logo still arrives,
    // as a plain document that can be re-flagged from the UI.
    expect(associations.find((row) => row.document_id === 'doc-target')).toMatchObject({ is_entity_logo: true });
    expect(associations.find((row) => row.document_id === 'doc-source')).toMatchObject({
      entity_id: 'target',
      is_entity_logo: false,
    });
  });

  it('lets an incoming logo keep a variant the target does not use', async () => {
    table('document_associations').push(
      { tenant: TENANT, association_id: 'assoc-source', document_id: 'doc-source', entity_id: 'source', entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'wide' },
      { tenant: TENANT, association_id: 'assoc-target', document_id: 'doc-target', entity_id: 'target', entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'default' },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    // Separate slots in the index, so the group keeps both.
    expect(table('document_associations').find((row) => row.document_id === 'doc-source')).toMatchObject({
      entity_id: 'target',
      is_entity_logo: true,
      entity_logo_variant: 'wide',
    });
  });

  it('hands the logo to the surviving row when both clients file the same document', async () => {
    table('document_associations').push(
      { tenant: TENANT, association_id: 'assoc-source', document_id: 'doc-shared', entity_id: 'source', entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'default' },
      { tenant: TENANT, association_id: 'assoc-target', document_id: 'doc-shared', entity_id: 'target', entity_type: 'client', is_entity_logo: false, entity_logo_variant: 'default' },
    );

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    // The duplicate association is dropped rather than moved, so without the
    // hand-off the logo would vanish from a slot nothing else claimed.
    const associations = table('document_associations').filter((row) => row.document_id === 'doc-shared');
    expect(associations).toHaveLength(1);
    expect(associations[0]).toMatchObject({ entity_id: 'target', is_entity_logo: true });
  });

  it('archives the source, re-points its children and records an audit row', async () => {
    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('clients').find((row) => row.client_id === 'source')).toMatchObject({
      is_inactive: true,
      merged_into_client_id: 'target',
    });
    expect(table('clients').find((row) => row.client_id === 'sibling')!.properties).toMatchObject({
      parent_client_id: 'target',
      parent_client_name: 'Acme Group',
    });

    const audit = table('client_merges');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      source_client_id: 'source',
      target_client_id: 'target',
      source_client_name: 'Acme North',
      merged_by: 'actor-1',
      strategy: 'merge_into_billing_profile',
    });
    expect(audit[0].moved_profile_ids.sort()).toEqual(['src-default', 'src-plant']);
    expect(result.mergeId).toBe(audit[0].merge_id);
  });

  it('takes the billing lock before it moves anything', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });
    // An invoice generation run that had already read a cycle must not have it
    // change owner underneath it.
    expect(rawCalls[0]).toContain('pg_advisory_xact_lock');
    expect(rawCalls[1]).toContain('billing_semantics_locks');
  });

  it('refuses a second merge of the same source', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    })).rejects.toBeInstanceOf(ClientMergeBlockedError);
  });

  it('refuses to merge away a client whose co-managed workspace still holds seats', async () => {
    coManagedWorkspaces.count.mockImplementation(async (_trx: unknown, { entityId }: { entityId: string }) => (entityId === 'source' ? 1 : 0));
    try {
      await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
        sourceClientId: 'source',
        targetClientId: 'target',
      })).rejects.toBeInstanceOf(ClientMergeBlockedError);
      expect(table('clients').find((row) => row.client_id === 'source')!.merged_into_client_id ?? null).toBeNull();
    } finally {
      coManagedWorkspaces.count.mockImplementation(async () => 0);
    }
  });

  it('refuses a merge into a client recorded as the source\'s own child', async () => {
    table('clients').find((row) => row.client_id === 'target')!.properties = { parent_client_id: 'source' };

    await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    })).rejects.toThrow(/invert the hierarchy/);
  });
});

describe('executeClientMerge contract handling', () => {
  beforeEach(() => {
    table('contracts').push({ tenant: TENANT, contract_id: 'contract-1', contract_name: 'Managed Services' });
    table('client_contracts').push({
      tenant: TENANT,
      client_contract_id: 'cc-1',
      contract_id: 'contract-1',
      client_id: 'source',
      start_date: '2026-01-01',
      end_date: null,
      billing_profile_id: null,
      is_active: true,
    });
  });

  it('moves a contract with its original dates and stamps its missing profile', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('client_contracts')).toHaveLength(1);
    expect(table('client_contracts')[0]).toMatchObject({
      client_contract_id: 'cc-1',
      client_id: 'target',
      start_date: '2026-01-01',
      billing_profile_id: 'src-default',
    });
  });

  it('terminates the source contract the day before the clone starts', async () => {
    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
      contractDecisions: [{ clientContractId: 'cc-1', choice: 'cutover', cutoverDate: '2026-10-01' }],
    });

    const contracts = table('client_contracts');
    expect(contracts).toHaveLength(2);

    const original = contracts.find((row) => row.client_contract_id === 'cc-1');
    expect(original).toMatchObject({ client_id: 'source', end_date: '2026-09-30', is_active: false });

    const clone = contracts.find((row) => row.client_contract_id !== 'cc-1');
    expect(clone).toMatchObject({
      client_id: 'target',
      contract_id: 'contract-1',
      start_date: '2026-10-01',
      end_date: null,
      is_active: true,
      billing_profile_id: 'src-default',
    });
  });

  it('re-points the owner of a client-owned contract, demoting it behind the parent\'s own default', async () => {
    // The recurring chain reads contracts.owner_client_id — materialization keys
    // the client cadence off it and generation joins through it to match the
    // cycle's client — so an owner left behind makes the moved contract
    // unbillable rather than merely mis-labelled.
    table('contracts')[0].owner_client_id = 'source';
    table('contracts')[0].is_system_managed_default = true;
    table('contracts').push({
      tenant: TENANT,
      contract_id: 'contract-parent',
      contract_name: 'Group Services',
      owner_client_id: 'target',
      is_system_managed_default: true,
    });

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('contracts').find((row) => row.contract_id === 'contract-1')).toMatchObject({
      owner_client_id: 'target',
      // contracts_system_managed_default_unique_per_client allows one per owner,
      // and the parent already has its container contract.
      is_system_managed_default: false,
    });
    expect(table('contracts').find((row) => row.contract_id === 'contract-parent'))
      .toMatchObject({ owner_client_id: 'target', is_system_managed_default: true });
  });

  it('keeps the incoming contract system-managed when the parent has no default of its own', async () => {
    table('contracts')[0].owner_client_id = 'source';
    table('contracts')[0].is_system_managed_default = true;

    await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });

    expect(table('contracts')[0]).toMatchObject({
      owner_client_id: 'target',
      is_system_managed_default: true,
    });
  });

  it('refuses a cutover date outside the contract term rather than moving it anyway', async () => {
    await expect(executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
      contractDecisions: [{ clientContractId: 'cc-1', choice: 'cutover', cutoverDate: '2025-06-01' }],
    })).rejects.toBeInstanceOf(ClientMergeBlockedError);
  });

  it('moves client-owned stock_locations to the target while leaving MSP stock locations unkeyed', async () => {
    table('stock_locations').push(
      { tenant: TENANT, location_id: 'loc-msp', name: 'Main Warehouse', location_type: 'warehouse', client_id: null },
      { tenant: TENANT, location_id: 'loc-src-site', name: 'North Spare Cage', location_type: 'client_site', client_id: 'source' },
      { tenant: TENANT, location_id: 'loc-tgt-site', name: 'Group Spare Cage', location_type: 'client_site', client_id: 'target' },
    );

    const preview = await previewClientMerge(fakeTrx, TENANT, {
      sourceClientId: 'source',
      targetClientId: 'target',
    });
    expect(preview.counts['stock location']).toBe(1);

    const result = await executeClientMerge(fakeTrx, TENANT, 'actor-1', {
      sourceClientId: 'source',
      targetClientId: 'target',
    });
    expect(result.counts['stock location']).toBe(1);

    expect(table('stock_locations').find((row) => row.location_id === 'loc-msp')).toMatchObject({ client_id: null });
    expect(table('stock_locations').find((row) => row.location_id === 'loc-src-site')).toMatchObject({ client_id: 'target' });
    expect(table('stock_locations').find((row) => row.location_id === 'loc-tgt-site')).toMatchObject({ client_id: 'target' });
  });
});

describe('applyExternalRemaps with Salesbuildr placeholders', () => {
  const REALM = 'https://acme.salesbuildr.com';
  const mapping = (id: string, clientId: string, externalId: string, realm: string | null = REALM) => ({
    tenant: TENANT, id, integration_type: 'salesbuildr', alga_entity_type: 'client',
    alga_entity_id: clientId, external_entity_id: externalId, external_realm_id: realm, deleted_at: null,
  });

  it('moves a real link onto a target that only has a placeholder and drops the placeholder', async () => {
    table('tenant_external_entity_mappings').push(
      mapping('m-source', 'source', 'sb-company-1'),
      mapping('m-target', 'target', 'unlinked:target'),
    );

    const preview = await previewClientMerge(fakeTrx, TENANT, { sourceClientId: 'source', targetClientId: 'target' });
    expect(preview.externalMappings).toEqual([
      expect.objectContaining({ mappingId: 'm-source', targetAlreadyMapped: false }),
    ]);

    const result = await applyExternalRemaps(fakeTrx, TENANT, 'source', 'target', [{ mappingId: 'm-source', apply: true }]);

    expect(result).toEqual({ remapped: ['m-source'], skipped: [] });
    expect(table('tenant_external_entity_mappings')).toEqual([
      expect.objectContaining({ id: 'm-source', alga_entity_id: 'target', external_entity_id: 'sb-company-1' }),
    ]);
  });

  it('keeps a placeholder that belongs to another Salesbuildr account', async () => {
    table('tenant_external_entity_mappings').push(
      mapping('m-source', 'source', 'sb-company-1'),
      mapping('m-other', 'target', 'unlinked:target', 'https://other.salesbuildr.com'),
    );

    await applyExternalRemaps(fakeTrx, TENANT, 'source', 'target', [{ mappingId: 'm-source', apply: true }]);

    expect(table('tenant_external_entity_mappings').map((row) => row.id).sort()).toEqual(['m-other', 'm-source']);
  });

  it('still refuses to overwrite a real link on the target', async () => {
    table('tenant_external_entity_mappings').push(
      mapping('m-source', 'source', 'sb-company-1'),
      mapping('m-target', 'target', 'sb-company-2'),
    );

    const result = await applyExternalRemaps(fakeTrx, TENANT, 'source', 'target', [{ mappingId: 'm-source', apply: true }]);

    expect(result).toEqual({ remapped: [], skipped: ['m-source'] });
  });
});
