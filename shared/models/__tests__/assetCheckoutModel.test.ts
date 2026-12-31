import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unit coverage for the asset checkout engine (`shared/models/assetCheckoutModel.ts`)
 * against an in-memory query builder:
 * - input validation (`unsupported_item_kind`, `invalid_holder_kind`, `invalid_source`,
 *   missing asset/holder, `checkout_not_open`, `invalid_status`, `invalid_location`)
 * - T005 / F008 holder validation rules (ownership client vs msp, shared mailbox, inactive
 *   user, non-MSP user types, inactive location, self-holder, 2-node/3-node asset cycles,
 *   deterministic lock ordering, reusable `validateAndResolveHolder` seam)
 * - F009 effective-contact chain resolution (`resolveEffectiveContact`) and propagation
 *   across checkout orders, transfers, and check-ins
 * - holder resolution across all 5 holder kinds (including display names and location sync)
 * - transfer and unique-index conflict (`23505`) mapping to `already_checked_out`
 * - check-in status resolution (first active `deployable` by `display_order`/`label`,
 *   skipping inactive rows, explicit status validation, unseeded-tenant fallback, no active
 *   deployable status fallback)
 * - `isAssetCheckoutError` type guard and `getOpenAssetCheckout`
 */

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const TENANT = 'a0000000-0000-4000-8000-00000000000a';
  const dbState: Record<string, Row[]> = {};
  const assetLockBatches: string[][] = [];
  const lockLog: Array<{ table: string; rows: Row[] }> = [];
  const afterCommitQueues = new WeakMap<object, Array<{ hook: () => void | Promise<void>; label?: string }>>();
  const publishWorkflowEvent = vi.fn().mockResolvedValue(undefined);
  const lockOrder: string[] = [];
  let uuid = 0;
  let insertHook: ((table: string, rows: Row[]) => void) | null = null;

  const resetDb = () => {
    for (const key of Object.keys(dbState)) delete dbState[key];
    dbState.assets = [];
    dbState.contacts = [];
    dbState.users = [];
    dbState.client_locations = [];
    dbState.clients = [];
    dbState.tenant_companies = [];
    dbState.software_licenses = [];
    dbState.asset_checkout_settings = [];
    dbState.user_roles = [];
    dbState.checkouts = [];
    dbState.asset_statuses = [];
    dbState.asset_history = [];
    dbState.service_catalog = [];
    dbState.product_inventory_settings = [];
    dbState.stock_locations = [];
    dbState.stock_levels = [];
    dbState.stock_movements = [];
    dbState.stock_units = [];
    assetLockBatches.length = 0;
    lockLog.length = 0;
    publishWorkflowEvent.mockReset();
    publishWorkflowEvent.mockResolvedValue(undefined);
    lockOrder.length = 0;
    uuid = 0;
    insertHook = null;
  };

  const setInsertHook = (fn: ((table: string, rows: Row[]) => void) | null) => {
    insertHook = fn;
  };

  const strip = (key: string) => (key.includes('.') ? key.split('.').pop()! : key);

  class QB {
    private readonly table: string;
    private objWheres: Array<Record<string, any>> = [];
    private notWheres: Array<Record<string, any>> = [];
    private inWheres: Array<{ col: string; values: unknown[] }> = [];
    private nullWheres: Array<{ col: string; isNull: boolean }> = [];
    private orderings: Array<{ col: string; dir: 'asc' | 'desc' }> = [];
    private sumSpec: { col: string; alias: string } | null = null;
    private countSpec: { alias: string } | null = null;
    private locking = false;

    constructor(spec: string) {
      this.table = spec.split(' as ')[0];
    }

    private get rows(): Row[] {
      if (!dbState[this.table]) dbState[this.table] = [];
      return dbState[this.table];
    }

    where(arg1: any, arg2?: any) {
      if (typeof arg1 === 'function') return this;
      if (typeof arg1 === 'string') {
        this.objWheres.push({ [strip(arg1)]: arg2 });
        return this;
      }
      const normalized: Record<string, any> = {};
      for (const [k, v] of Object.entries(arg1)) normalized[strip(k)] = v;
      this.objWheres.push(normalized);
      return this;
    }

    whereNot(arg1: Record<string, any>) {
      const normalized: Record<string, any> = {};
      for (const [k, v] of Object.entries(arg1)) normalized[strip(k)] = v;
      this.notWheres.push(normalized);
      return this;
    }

    whereIn(col: string, values: unknown[]) {
      this.inWheres.push({ col: strip(col), values: [...values] });
      return this;
    }

    whereNull(col: string) {
      this.nullWheres.push({ col: strip(col), isNull: true });
      return this;
    }

    whereNotNull(col: string) {
      this.nullWheres.push({ col: strip(col), isNull: false });
      return this;
    }

    forUpdate() {
      this.locking = true;
      return this;
    }

    select(..._cols: unknown[]) {
      return this;
    }

    sum(spec: string) {
      const match = /^\s*([a-zA-Z0-9_.]+)\s+as\s+([a-zA-Z0-9_]+)\s*$/i.exec(spec);
      if (match) {
        this.sumSpec = { col: strip(match[1]), alias: match[2] };
      } else {
        const col = strip(spec.trim());
        this.sumSpec = { col, alias: 'sum' };
      }
      return this;
    }

    count(spec: string) {
      const match = /\s+as\s+([a-zA-Z0-9_]+)\s*$/i.exec(spec);
      this.countSpec = { alias: match ? match[1] : 'count' };
      return this;
    }

    orderBy(col: string, dir: 'asc' | 'desc' = 'asc') {
      this.orderings.push({ col: strip(col), dir });
      return this;
    }

    private filtered(): Row[] {
      let rows = [...this.rows];
      for (const where of this.objWheres) {
        rows = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
      }
      for (const where of this.notWheres) {
        rows = rows.filter((row) => !Object.entries(where).every(([k, v]) => row[k] === v));
      }
      for (const { col, values } of this.inWheres) {
        rows = rows.filter((row) => values.includes(row[col]));
      }
      for (const { col, isNull } of this.nullWheres) {
        rows = rows.filter((row) => (isNull ? row[col] == null : row[col] != null));
      }
      if (this.orderings.length > 0) {
        rows.sort((a, b) => {
          for (const { col, dir } of this.orderings) {
            const av = a[col];
            const bv = b[col];
            if (av === bv) continue;
            const cmp = av < bv ? -1 : 1;
            return dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }
      return rows;
    }

    private recordLocks(rows: Row[]) {
      if (!this.locking) return;
      lockLog.push({ table: this.table, rows: rows.map((r) => ({ ...r })) });
      lockOrder.push(this.table);
      if (this.table === 'assets') {
        assetLockBatches.push(rows.map((r) => String(r.asset_id)));
      }
    }

    first() {
      const rows = this.filtered();
      if (this.countSpec) {
        return Promise.resolve({ [this.countSpec.alias]: String(rows.length) });
      }
      if (this.sumSpec) {
        const { col, alias } = this.sumSpec;
        if (rows.length === 0) {
          return Promise.resolve({ [alias]: null });
        }
        const total = rows.reduce((acc, row) => acc + Number(row[col] ?? 0), 0);
        return Promise.resolve({ [alias]: String(total) });
      }
      this.recordLocks(rows.slice(0, 1));
      return Promise.resolve(rows.map((row) => ({ ...row }))[0]);
    }

    insert(data: Row | Row[]) {
      const incoming = (Array.isArray(data) ? data : [data]).map((row) => {
        uuid += 1;
        const defaults: Row =
          this.table === 'checkouts'
            ? {
                checkout_id: `00000000-0000-4000-8000-${String(uuid).padStart(12, '0')}`,
                quantity: 1,
                checked_in_at: null,
                checked_in_by: null,
                expected_checkin_at: null,
                checkout_note: null,
                checkin_note: null,
                source: 'manual',
                state: 'open',
                requested_by: null,
                approved_by: null,
                approved_at: null,
                rejection_note: null,
                acceptance_state: 'not_required',
                acceptance_request_id: null,
                origin_stock_location_id: null,
              }
            : this.table === 'stock_movements'
              ? {
                  movement_id: `mv-${uuid}`,
                  created_at: '2026-12-10T12:00:00.000Z',
                }
              : {};
        return { ...defaults, ...row };
      });

      let conflictCols: string[] | null = null;
      let ignoreConflicts = false;

      const run = () => {
        if (insertHook) insertHook(this.table, incoming);
        const inserted: Row[] = [];
        for (const row of incoming) {
          if (ignoreConflicts && conflictCols) {
            const exists = this.rows.some((existing) =>
              conflictCols!.every((col) => existing[col] === row[col]),
            );
            if (exists) continue;
          }
          this.rows.push(row);
          inserted.push({ ...row });
        }
        return inserted;
      };

      let settled: Promise<Row[]> | null = null;
      const execute = () => {
        if (!settled) {
          settled = Promise.resolve().then(run);
        }
        return settled;
      };

      const builder: any = {
        onConflict: (cols: string | string[]) => {
          conflictCols = Array.isArray(cols) ? cols : [cols];
          return {
            ignore: () => {
              ignoreConflicts = true;
              return builder;
            },
          };
        },
        returning: () => execute(),
        then: (resolve: (v: any) => void, reject?: (r: unknown) => void) =>
          execute().then(resolve, reject),
      };
      return builder;
    }

    update(patch: Row) {
      const rows = this.filtered();
      const updated = rows.map((row) => {
        for (const [key, value] of Object.entries(patch)) {
          if (value && typeof value === 'object' && (value as any).__raw) {
            const sql = String((value as any).sql ?? '');
            const bindings = Array.isArray((value as any).bindings) ? (value as any).bindings : [];
            if (sql.includes('quantity_on_hand + ?')) {
              row[key] = Number(row[key] ?? 0) + Number(bindings[0] ?? 0);
            } else {
              row[key] = value;
            }
          } else {
            row[key] = value;
          }
        }
        return { ...row };
      });
      const builder: any = {
        returning: () => Promise.resolve(updated),
        then: (resolve: (v: any) => void, reject?: (r: unknown) => void) =>
          Promise.resolve(updated.length).then(resolve, reject),
      };
      return builder;
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      const rows = this.filtered();
      this.recordLocks(rows);
      return Promise.resolve(rows.map((row) => ({ ...row }))).then(resolve, reject);
    }
  }

  const knexMock: any = (spec: string) => new QB(spec);
  knexMock.raw = (sql: string, bindings: unknown) => ({ __raw: true, sql, bindings });
  knexMock.fn = { now: () => '2026-12-10T12:00:00.000Z' };

  const makeTrx = () => {
    const trx: any = (spec: string) => new QB(spec);
    trx.raw = knexMock.raw;
    trx.fn = knexMock.fn;
    trx.commit = () => Promise.resolve();
    trx.rollback = () => Promise.resolve();
    return trx;
  };

  return {
    TENANT,
    dbState,
    assetLockBatches,
    lockLog,
    lockOrder,
    afterCommitQueues,
    publishWorkflowEvent,
    knexMock,
    makeTrx,
    resetDb,
    setInsertHook,
  };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (name: string) => conn(name).where({ tenant }),
    // The in-memory harness stores each approver as a flat `user_roles` row (user_id, resource, action, msp).
    tenantJoin: (query: unknown) => query,
  }),
  registerAfterCommit: (trx: object, hook: () => void | Promise<void>, label?: string) => {
    const queue = h.afterCommitQueues.get(trx);
    if (queue) {
      queue.push({ hook, label });
    } else {
      h.afterCommitQueues.set(trx, [{ hook, label }]);
    }
  },
  withTransaction: async (conn: any, callback: (trx: any) => Promise<any>) => {
    if (typeof conn?.commit === 'function' && typeof conn?.rollback === 'function') {
      // Nested frame: reuse caller's trx and defer hook flushing to the outermost owner.
      return callback(conn);
    }
    const trx = h.makeTrx();
    // Snapshot and roll back in-memory state if the callback throws, mirroring Postgres.
    const snapshot = JSON.parse(JSON.stringify(h.dbState));
    let result: any;
    try {
      result = await callback(trx);
    } catch (error) {
      h.afterCommitQueues.delete(trx);
      for (const key of Object.keys(h.dbState)) delete h.dbState[key];
      Object.assign(h.dbState, snapshot);
      throw error;
    }
    const hooks = h.afterCommitQueues.get(trx) ?? [];
    h.afterCommitQueues.delete(trx);
    for (const entry of hooks) {
      try {
        await entry.hook();
      } catch {
        // Mirrors flushAfterCommitHooks: committed work never fails on a hook error.
      }
    }
    return result;
  },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: h.publishWorkflowEvent,
}));

const { CorePayloadSchemas, buildWorkflowPayload, workflowEventPayloadSchemas } = await import(
  '@alga-psa/event-schemas'
);
const { withTransaction } = await import('@alga-psa/db');

const {
  AssetCheckoutError,
  approveCheckout,
  assertActorCanApproveCheckout,
  assertActorCanMarkCheckoutAccepted,
  backfilledLoanerCheckoutId,
  checkIn,
  checkOut,
  findOpenLoanerCheckoutForUnit,
  getOpenAssetCheckout,
  isAssetCheckoutError,
  recordHistoricalCheckout,
  rejectCheckout,
  requestCheckin,
  resolveEffectiveContact,
  updateCheckoutExpectedCheckin,
  validateAndResolveHolder,
} = await import('../assetCheckoutModel');

const TENANT = h.TENANT;
const CLIENT_A = 'b0000000-0000-4000-8000-000000000001';
const CLIENT_B = 'b0000000-0000-4000-8000-000000000002';
const ASSET_1 = 'f0000000-0000-4000-8000-000000000001';
const ASSET_2 = 'f0000000-0000-4000-8000-000000000002';
const ASSET_3 = 'f0000000-0000-4000-8000-000000000003';
const ASSET_B1 = 'f0000000-0000-4000-8000-000000000004';
const ASSET_MSP = 'f0000000-0000-4000-8000-000000000005';
const CONTACT_1 = '11000000-0000-4000-8000-000000000001';
const CONTACT_2 = '11000000-0000-4000-8000-000000000002';
const CONTACT_B1 = '11000000-0000-4000-8000-000000000003';
const CONTACT_SHARED_A = '11000000-0000-4000-8000-000000000004';
const CONTACT_SHARED_B = '11000000-0000-4000-8000-000000000005';
const USER_1 = '22000000-0000-4000-8000-000000000001';
const USER_NO_NAME = '22000000-0000-4000-8000-000000000002';
const USER_INACTIVE = '22000000-0000-4000-8000-000000000003';
const USER_PORTAL = '22000000-0000-4000-8000-000000000004';
const USER_SERVICE = '22000000-0000-4000-8000-000000000005';
const LOCATION_A1 = '33000000-0000-4000-8000-000000000001';
const LOCATION_A2 = '33000000-0000-4000-8000-000000000002';
const LOCATION_B1 = '33000000-0000-4000-8000-000000000003';
const LOCATION_INACTIVE = '33000000-0000-4000-8000-000000000004';
const CLIENT_MSP = 'b0000000-0000-4000-8000-000000000099';
const ASSET_MSP_DEFAULT = 'f0000000-0000-4000-8000-000000000099';
const LICENSE_CLIENT = '44000000-0000-4000-8000-000000000001';
const LICENSE_MSP = '44000000-0000-4000-8000-000000000002';
const LICENSE_NON_REASSIGNABLE = '44000000-0000-4000-8000-000000000003';
const ACTOR = 'd0000000-0000-4000-8000-00000000000d';

/** Turns the tenant's strict-custody setting (PRD A11) on or off in the in-memory `asset_checkout_settings`. */
function setStrictCustody(on: boolean) {
  h.dbState.asset_checkout_settings = [{ tenant: TENANT, strict_custody: on }];
}

/** Grants `asset_checkout:approve` to a user in the in-memory role tables. */
function grantCheckoutApprove(userId: string) {
  h.dbState.user_roles.push({ tenant: TENANT, user_id: userId, resource: 'asset_checkout', action: 'approve', msp: true });
}

function assetRow(assetId: string): Row {
  const row = h.dbState.assets.find((a) => a.asset_id === assetId);
  if (!row) throw new Error(`Asset ${assetId} not found in fixture`);
  return row;
}

async function expectCheckoutError(
  promise: Promise<unknown>,
  code: string,
): Promise<InstanceType<typeof AssetCheckoutError>> {
  const err = await promise.catch((caught: unknown) => caught);
  expect(isAssetCheckoutError(err)).toBe(true);
  expect((err as any).code).toBe(code);
  return err as InstanceType<typeof AssetCheckoutError>;
}

function assertPublishedEventsSchemaValid() {
  for (const [call] of h.publishWorkflowEvent.mock.calls) {
    const built = buildWorkflowPayload(call.payload, call.ctx);
    const busSchema = CorePayloadSchemas[call.eventType as keyof typeof CorePayloadSchemas];
    expect(busSchema.safeParse(built).success, `${call.eventType} failed CorePayloadSchemas`).toBe(true);
    const refMap: Record<string, string> = {
      ASSET_CHECKED_OUT: 'payload.AssetCheckedOut.v1',
      ASSET_CHECKED_IN: 'payload.AssetCheckedIn.v1',
      ASSET_ASSIGNED: 'payload.AssetAssigned.v1',
      ASSET_UNASSIGNED: 'payload.AssetUnassigned.v1',
      CHECKOUT_REQUESTED: 'payload.CheckoutRequested.v1',
      CHECKOUT_APPROVED: 'payload.CheckoutApproved.v1',
      CHECKOUT_REJECTED: 'payload.CheckoutRejected.v1',
      CHECKOUT_CHECKIN_REQUESTED: 'payload.CheckoutCheckinRequested.v1',
    };
    const workflowSchema = workflowEventPayloadSchemas[refMap[call.eventType]];
    expect(workflowSchema.safeParse(built).success, `${call.eventType} failed workflowEventPayloadSchemas`).toBe(true);
  }
}

beforeEach(() => {
  h.resetDb();
  h.dbState.clients.push(
    { tenant: TENANT, client_id: CLIENT_A, client_name: 'Acme Corp' },
    { tenant: TENANT, client_id: CLIENT_B, client_name: 'Beta LLC' },
    { tenant: TENANT, client_id: CLIENT_MSP, client_name: 'MSP Internal Co' },
  );
  h.dbState.tenant_companies.push({
    tenant: TENANT,
    client_id: CLIENT_MSP,
    is_default: true,
    deleted_at: null,
  });
  h.dbState.software_licenses.push(
    {
      tenant: TENANT,
      license_id: LICENSE_CLIENT,
      name: 'Microsoft 365 E3',
      client_id: CLIENT_A,
      seats: 2,
      reassignable: true,
      requires_acceptance: false,
    },
    {
      tenant: TENANT,
      license_id: LICENSE_MSP,
      name: 'Internal JetBrains All Products',
      client_id: null,
      seats: 3,
      reassignable: true,
      requires_acceptance: false,
    },
    {
      tenant: TENANT,
      license_id: LICENSE_NON_REASSIGNABLE,
      name: 'OEM Windows Pro',
      client_id: CLIENT_A,
      seats: 1,
      reassignable: false,
      requires_acceptance: false,
    },
  );
  h.dbState.contacts.push(
    {
      tenant: TENANT,
      contact_name_id: CONTACT_1,
      client_id: CLIENT_A,
      contact_kind: 'person',
      full_name: 'Jane Doe',
    },
    {
      tenant: TENANT,
      contact_name_id: CONTACT_2,
      client_id: CLIENT_A,
      contact_kind: 'person',
      full_name: 'John Smith',
    },
    {
      tenant: TENANT,
      contact_name_id: CONTACT_B1,
      client_id: CLIENT_B,
      contact_kind: 'person',
      full_name: 'Beta Contact',
    },
    {
      tenant: TENANT,
      contact_name_id: CONTACT_SHARED_A,
      client_id: CLIENT_A,
      contact_kind: 'shared_mailbox',
      full_name: 'Acme Support Inbox',
    },
    {
      tenant: TENANT,
      contact_name_id: CONTACT_SHARED_B,
      client_id: CLIENT_B,
      contact_kind: 'shared_mailbox',
      full_name: 'Beta Shared Inbox',
    },
  );
  h.dbState.users.push(
    {
      tenant: TENANT,
      user_id: USER_1,
      first_name: 'Alex',
      last_name: 'Tech',
      username: 'atech',
      user_type: 'internal',
      is_inactive: false,
    },
    {
      tenant: TENANT,
      user_id: USER_NO_NAME,
      first_name: '',
      last_name: null,
      username: 'fallback_user',
      user_type: 'internal',
      is_inactive: false,
    },
    {
      tenant: TENANT,
      user_id: USER_INACTIVE,
      first_name: 'Former',
      last_name: 'Staff',
      username: 'fstaff',
      user_type: 'internal',
      is_inactive: true,
    },
    {
      tenant: TENANT,
      user_id: USER_PORTAL,
      first_name: 'Portal',
      last_name: 'User',
      username: 'puser',
      user_type: 'client',
      is_inactive: false,
    },
    {
      tenant: TENANT,
      user_id: USER_SERVICE,
      first_name: 'Sync',
      last_name: 'Bot',
      username: 'syncbot',
      user_type: 'service',
      is_inactive: false,
    },
  );
  h.dbState.client_locations.push(
    {
      tenant: TENANT,
      location_id: LOCATION_A1,
      client_id: CLIENT_A,
      location_name: 'HQ Lobby',
      is_active: true,
    },
    {
      tenant: TENANT,
      location_id: LOCATION_A2,
      client_id: CLIENT_A,
      location_name: 'Bench Room',
      is_active: true,
    },
    {
      tenant: TENANT,
      location_id: LOCATION_B1,
      client_id: CLIENT_B,
      location_name: 'Beta Annex',
      is_active: true,
    },
    {
      tenant: TENANT,
      location_id: LOCATION_INACTIVE,
      client_id: CLIENT_A,
      location_name: 'Closed Office',
      is_active: false,
    },
  );
  h.dbState.assets.push(
    {
      tenant: TENANT,
      asset_id: ASSET_1,
      client_id: CLIENT_A,
      ownership: 'client',
      name: 'ThinkPad X1',
      asset_tag: 'AST-001',
      status: 'maintenance',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
    {
      tenant: TENANT,
      asset_id: ASSET_2,
      client_id: CLIENT_A,
      ownership: 'client',
      name: '',
      asset_tag: 'AST-002',
      status: 'active',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
    {
      tenant: TENANT,
      asset_id: ASSET_3,
      client_id: CLIENT_A,
      ownership: 'client',
      name: 'USB-C Cable',
      asset_tag: 'AST-003',
      status: 'active',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
    {
      tenant: TENANT,
      asset_id: ASSET_B1,
      client_id: CLIENT_B,
      ownership: 'client',
      name: 'Beta Workstation',
      asset_tag: 'AST-B01',
      status: 'active',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
    {
      tenant: TENANT,
      asset_id: ASSET_MSP,
      client_id: CLIENT_A,
      ownership: 'msp',
      name: 'MSP Loaner Laptop',
      asset_tag: 'AST-MSP-01',
      status: 'active',
      location_id: LOCATION_A1,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
    {
      tenant: TENANT,
      asset_id: ASSET_MSP_DEFAULT,
      client_id: CLIENT_MSP,
      ownership: 'msp',
      name: 'MSP Internal Workstation',
      asset_tag: 'AST-MSP-02',
      status: 'active',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    },
  );
  h.dbState.asset_statuses.push(
    {
      tenant: TENANT,
      status_id: 'st-1',
      slug: 'active',
      label: 'Active',
      kind: 'deployable',
      is_active: true,
      display_order: 0,
    },
    {
      tenant: TENANT,
      status_id: 'st-2',
      slug: 'in_stock',
      label: 'In stock',
      kind: 'deployable',
      is_active: true,
      display_order: 1,
    },
    {
      tenant: TENANT,
      status_id: 'st-3',
      slug: 'maintenance',
      label: 'In maintenance',
      kind: 'pending',
      is_active: true,
      display_order: 2,
    },
    {
      tenant: TENANT,
      status_id: 'st-4',
      slug: 'retired',
      label: 'Retired',
      kind: 'archived',
      is_active: false,
      display_order: 3,
    },
  );
});

describe('isAssetCheckoutError', () => {
  it('recognizes AssetCheckoutError instances and cross-realm shaped errors', () => {
    const native = new AssetCheckoutError('already_checked_out', 'Already out');
    expect(isAssetCheckoutError(native)).toBe(true);

    const shaped = Object.assign(new Error('Shaped'), {
      name: 'AssetCheckoutError',
      code: 'asset_not_found',
    });
    expect(isAssetCheckoutError(shaped)).toBe(true);

    expect(isAssetCheckoutError(new Error('Plain'))).toBe(false);
    expect(isAssetCheckoutError({ name: 'AssetCheckoutError', code: 'asset_not_found' })).toBe(false);
    expect(isAssetCheckoutError(null)).toBe(false);
  });
});

describe('checkOut validation', () => {
  it('rejects unsupported item kinds', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: '' as any, id: ASSET_1 }, { kind: 'contact', id: CONTACT_1 }),
      'unsupported_item_kind',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'unknown' as any, id: ASSET_1 }, { kind: 'contact', id: CONTACT_1 }),
      'unsupported_item_kind',
    );
  });

  it('rejects invalid holder kinds and invalid sources', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'team' as any, id: CONTACT_1 }),
      'invalid_holder_kind',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        { source: 'bogus_source' as any },
      ),
      'invalid_source',
    );
  });

  it('rejects empty or missing asset and holder', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: '   ' }, { kind: 'contact', id: CONTACT_1 }),
      'asset_not_found',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: 'missing-asset' }, { kind: 'contact', id: CONTACT_1 }),
      'asset_not_found',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: '' }),
      'holder_not_found',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'user', id: 'missing-user' }),
      'holder_not_found',
    );
  });
});

describe('checkOut holder resolution & behavior', () => {
  it('resolves all five holder kinds, display names, contact_name_id, and same-client location sync', async () => {
    // contact
    const r1 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { actorUserId: ACTOR, source: 'rmm', provider: 'ninjaone', note: 'New hire' },
    );
    expect(r1.previousCheckout).toBeNull();
    expect(r1.checkout).toMatchObject({
      item_kind: 'asset',
      item_id: ASSET_1,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      source: 'rmm',
      state: 'open',
      acceptance_state: 'not_required',
      checkout_note: 'New hire',
    });
    expect(h.dbState.assets[0]).toMatchObject({
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      contact_name_id: CONTACT_1,
    });
    expect(h.dbState.asset_history[0].changes).toMatchObject({
      holder_name: 'Jane Doe',
      provider: 'ninjaone',
      note: 'New hire',
    });

    // user (fallback to username when first/last blank) via transfer
    const r2 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'user', id: USER_NO_NAME },
      { actorUserId: ACTOR, transfer: true, transferNote: 'Handed to bench' },
    );
    expect(r2.previousCheckout?.checkout_id).toBe(r1.checkout.checkout_id);
    expect(r2.previousCheckout?.state).toBe('closed');
    expect(r2.previousCheckout?.checkin_note).toBe('Handed to bench');
    expect(h.dbState.assets[0]).toMatchObject({
      holder_kind: 'user',
      holder_id: USER_NO_NAME,
      contact_name_id: null,
      status: 'maintenance', // status preserved on transfer
    });
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      holder_name: 'fallback_user',
      transfer: true,
      previous_checkout_id: r1.checkout.checkout_id,
    });

    // same-client location updates assets.location_id
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'location', id: LOCATION_A1 },
      { transfer: true },
    );
    expect(h.dbState.assets[0]).toMatchObject({
      holder_kind: 'location',
      holder_id: LOCATION_A1,
      location_id: LOCATION_A1,
      contact_name_id: null,
    });
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      holder_name: 'HQ Lobby',
      location_id: LOCATION_A1,
    });

    // asset holder falls back to asset_tag when name is empty
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'asset', id: ASSET_2 },
      { transfer: true },
    );
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      holder_kind: 'asset',
      holder_name: 'AST-002',
    });

    // same-client client holder on a client-owned asset
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'client', id: CLIENT_A },
      { transfer: true },
    );
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      holder_kind: 'client',
      holder_name: 'Acme Corp',
    });

    // MSP-owned loaner checked out to a different client's location does NOT overwrite assets.location_id
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'location', id: LOCATION_B1 },
    );
    expect(assetRow(ASSET_MSP).location_id).toBe(LOCATION_A1);
    expect(assetRow(ASSET_MSP).client_id).toBe(CLIENT_A);
    expect(h.dbState.asset_history.at(-1)?.changes.location_id).toBeUndefined();

    // MSP-owned loaner checked out to a different client
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'client', id: CLIENT_B },
      { transfer: true },
    );
    expect(assetRow(ASSET_MSP).client_id).toBe(CLIENT_A);
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      holder_kind: 'client',
      holder_name: 'Beta LLC',
    });
  });

  it('refuses a second open checkout without transfer and maps Postgres 23505 conflicts', async () => {
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );

    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'user', id: USER_1 }),
      'already_checked_out',
    );

    // Simulate a racing unique-index violation on a fresh asset.
    h.setInsertHook((tableName) => {
      if (tableName === 'checkouts') {
        const pgErr: any = new Error('duplicate key value violates unique constraint "idx_checkouts_one_open_asset"');
        pgErr.code = '23505';
        pgErr.constraint = 'idx_checkouts_one_open_asset';
        throw pgErr;
      }
    });

    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_2 }, { kind: 'user', id: USER_1 }),
      'already_checked_out',
    );
  });

  it('ignores requested checkouts when checking for an open asset checkout', async () => {
    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: 'co-requested',
      item_kind: 'asset',
      item_id: ASSET_1,
      quantity: 1,
      holder_kind: 'user',
      holder_id: USER_1,
      client_id: CLIENT_A,
      checked_out_at: '2026-12-01T00:00:00.000Z',
      checked_in_at: null,
      source: 'request',
      state: 'requested',
      acceptance_state: 'not_required',
    });

    expect(await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_1)).toBeNull();
    const result = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    expect(result.checkout.state).toBe('open');
    expect((await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_1))?.checkout_id).toBe(
      result.checkout.checkout_id,
    );
  });
});

describe('checkIn validation and status/location resolution', () => {
  it('validates checkout existence, item kind, open state, status, and location', async () => {
    await expectCheckoutError(checkIn(h.knexMock, TENANT, ''), 'checkout_not_found');
    await expectCheckoutError(checkIn(h.knexMock, TENANT, 'missing-co'), 'checkout_not_found');

    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: 'co-unknown',
      item_kind: 'unknown',
      item_id: ASSET_1,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      state: 'open',
      checked_in_at: null,
    });
    await expectCheckoutError(checkIn(h.knexMock, TENANT, 'co-unknown'), 'unsupported_item_kind');

    const { checkout } = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );

    // Invalid explicit status (unknown, blank, archived != current)
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, checkout.checkout_id, { status: '   ' }),
      'invalid_status',
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, checkout.checkout_id, { status: 'does_not_exist' }),
      'invalid_status',
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, checkout.checkout_id, { status: 'retired' }),
      'invalid_status',
    );

    // Invalid return location (wrong client or blank)
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, checkout.checkout_id, { locationId: '  ' }),
      'invalid_location',
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, checkout.checkout_id, { locationId: LOCATION_B1 }),
      'invalid_location',
    );

    // Valid check-in via object reference
    const closed = await checkIn(
      h.knexMock,
      TENANT,
      { checkout_id: checkout.checkout_id },
      { actorUserId: ACTOR, note: 'Good condition', locationId: LOCATION_A2 },
    );
    expect(closed.checkout.state).toBe('closed');
    expect(closed.status).toBe('active');
    expect(closed.locationId).toBe(LOCATION_A2);

    // Second check-in fails with checkout_not_open
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, { checkoutId: checkout.checkout_id }),
      'checkout_not_open',
    );
  });

  it('skips inactive deployable statuses and orders by display_order then label', async () => {
    h.dbState.asset_statuses = [
      {
        tenant: TENANT,
        status_id: 's1',
        slug: 'active',
        label: 'Active',
        kind: 'deployable',
        is_active: false,
        display_order: 0,
      },
      {
        tenant: TENANT,
        status_id: 's2',
        slug: 'ready_z',
        label: 'Zeta Ready',
        kind: 'deployable',
        is_active: true,
        display_order: 1,
      },
      {
        tenant: TENANT,
        status_id: 's3',
        slug: 'ready_a',
        label: 'Alpha Ready',
        kind: 'deployable',
        is_active: true,
        display_order: 1,
      },
    ];

    const { checkout } = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'user', id: USER_1 },
    );
    const result = await checkIn(h.knexMock, TENANT, checkout.checkout_id);
    expect(result.status).toBe('ready_a');
    expect(h.dbState.assets[0].status).toBe('ready_a');
  });

  it('falls back to active when asset_statuses is unseeded and accepts builtin explicit slugs', async () => {
    h.dbState.asset_statuses = [];

    const first = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    const checkedInDefault = await checkIn(h.knexMock, TENANT, first.checkout.checkout_id);
    expect(checkedInDefault.status).toBe('active');

    const second = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    const checkedInExplicit = await checkIn(h.knexMock, TENANT, second.checkout.checkout_id, {
      status: 'in_stock',
    });
    expect(checkedInExplicit.status).toBe('in_stock');

    const third = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, third.checkout.checkout_id, { status: 'not_a_builtin' }),
      'invalid_status',
    );
  });

  it('leaves asset status unchanged when tenant has statuses but zero active deployable rows', async () => {
    h.dbState.asset_statuses = [
      {
        tenant: TENANT,
        status_id: 's1',
        slug: 'active',
        label: 'Active',
        kind: 'deployable',
        is_active: false,
        display_order: 0,
      },
      {
        tenant: TENANT,
        status_id: 's2',
        slug: 'maintenance',
        label: 'In maintenance',
        kind: 'pending',
        is_active: true,
        display_order: 1,
      },
    ];

    const { checkout } = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    const result = await checkIn(h.knexMock, TENANT, checkout.checkout_id);
    expect(result.status).toBe('maintenance');
    expect(h.dbState.assets[0].status).toBe('maintenance');
  });

  it('allows explicit archived status when it matches the asset current status and clears locationId with null', async () => {
    h.dbState.assets[0].status = 'retired';
    h.dbState.assets[0].location_id = LOCATION_A1;

    const { checkout } = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    const result = await checkIn(h.knexMock, TENANT, checkout.checkout_id, {
      status: 'retired',
      locationId: null,
    });
    expect(result.status).toBe('retired');
    expect(result.locationId).toBeNull();
    expect(h.dbState.assets[0].location_id).toBeNull();
    expect(h.dbState.asset_history.at(-1)?.changes).toMatchObject({
      previous_status: 'retired',
      status: 'retired',
      location_id: null,
    });
  });
});

describe('T005: F008 holder validation rules', () => {
  it('enforces same-client contact, location, and client holders for client-owned assets', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: CONTACT_B1 }),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'location', id: LOCATION_B1 }),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'client', id: CLIENT_B }),
      'holder_client_mismatch',
    );

    // Same-client holders succeed
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: CONTACT_1 });
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'location', id: LOCATION_A1 },
      { transfer: true },
    );
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'client', id: CLIENT_A },
      { transfer: true },
    );
    expect(assetRow(ASSET_1)).toMatchObject({
      holder_kind: 'client',
      holder_id: CLIENT_A,
      contact_name_id: null,
    });
  });

  it('allows any client contact, active location, and client for MSP-owned assets without mutating client_id or location_id', async () => {
    // Cross-client contact: keeps client_id = CLIENT_A, sets contact_name_id = CONTACT_B1
    const rContact = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'contact', id: CONTACT_B1 },
    );
    expect(rContact.checkout.client_id).toBe(CLIENT_A);
    expect(assetRow(ASSET_MSP)).toMatchObject({
      client_id: CLIENT_A,
      holder_kind: 'contact',
      holder_id: CONTACT_B1,
      contact_name_id: CONTACT_B1,
      location_id: LOCATION_A1,
    });

    // Cross-client active location: preserves assets.client_id and assets.location_id
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'location', id: LOCATION_B1 },
      { transfer: true },
    );
    expect(assetRow(ASSET_MSP)).toMatchObject({
      client_id: CLIENT_A,
      holder_kind: 'location',
      holder_id: LOCATION_B1,
      contact_name_id: null,
      location_id: LOCATION_A1,
    });

    // Cross-client client holder: preserves assets.client_id
    await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'client', id: CLIENT_B },
      { transfer: true },
    );
    expect(assetRow(ASSET_MSP)).toMatchObject({
      client_id: CLIENT_A,
      holder_kind: 'client',
      holder_id: CLIENT_B,
      contact_name_id: null,
    });
  });

  it('rejects shared-mailbox contacts for both client-owned and MSP-owned assets', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: CONTACT_SHARED_A }),
      'shared_mailbox_contact',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_MSP }, { kind: 'contact', id: CONTACT_SHARED_A }),
      'shared_mailbox_contact',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_MSP }, { kind: 'contact', id: CONTACT_SHARED_B }),
      'shared_mailbox_contact',
    );
  });

  it('rejects inactive, client-portal, and service users; accepts active internal users', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'user', id: USER_INACTIVE }),
      'inactive_user',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'user', id: USER_PORTAL }),
      'non_msp_user',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'user', id: USER_SERVICE }),
      'non_msp_user',
    );

    const ok = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'user', id: USER_1 },
    );
    expect(ok.checkout.holder_kind).toBe('user');
    expect(ok.checkout.holder_id).toBe(USER_1);
  });

  it('rejects inactive locations for both client-owned and MSP-owned assets', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'location', id: LOCATION_INACTIVE }),
      'inactive_location',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_MSP }, { kind: 'location', id: LOCATION_INACTIVE }),
      'inactive_location',
    );
  });

  it('rejects self-holder, cross-client asset holders (regardless of ownership), and 2-node/3-node cycles', async () => {
    // Self-holder
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'asset', id: ASSET_1 }),
      'self_holder',
    );

    // Cross-client asset holder rejected for both client-owned and MSP-owned assets
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'asset', id: ASSET_B1 }),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_MSP }, { kind: 'asset', id: ASSET_B1 }),
      'holder_client_mismatch',
    );

    // 2-node cycle: ASSET_1 -> ASSET_2, then ASSET_2 -> ASSET_1
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'asset', id: ASSET_2 });
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_2 }, { kind: 'asset', id: ASSET_1 }),
      'asset_holder_cycle',
    );

    // 3-node cycle: ASSET_1 -> ASSET_2 -> ASSET_3, then ASSET_3 -> ASSET_1
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_2 }, { kind: 'asset', id: ASSET_3 });
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_3 }, { kind: 'asset', id: ASSET_1 }),
      'asset_holder_cycle',
    );
    // Also refused on transfer without disturbing existing checkouts
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_3 },
        { kind: 'asset', id: ASSET_1 },
        { transfer: true },
      ),
      'asset_holder_cycle',
    );
    expect(assetRow(ASSET_3).holder_kind).toBeNull();
  });

  it('acquires asset row locks in deterministic ascending asset_id order for asset holders and defends against pre-existing loops', async () => {
    h.assetLockBatches.length = 0;
    // Target has higher asset_id than holder; locks must still be acquired in ascending order.
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_3 }, { kind: 'asset', id: ASSET_1 });
    expect(h.assetLockBatches[0]).toEqual([ASSET_1, ASSET_3]);

    // Pre-existing corrupt loop (ASSET_1 <-> ASSET_2) must not infinite-loop cycle check or resolution
    assetRow(ASSET_1).holder_kind = 'asset';
    assetRow(ASSET_1).holder_id = ASSET_2;
    assetRow(ASSET_2).holder_kind = 'asset';
    assetRow(ASSET_2).holder_id = ASSET_1;

    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_1)).toBeNull();
    const resolved = await validateAndResolveHolder(
      h.knexMock,
      TENANT,
      { ownership: 'client', clientId: CLIENT_A, itemKind: 'asset', itemId: ASSET_3 },
      { kind: 'asset', id: ASSET_1 },
    );
    expect(resolved.id).toBe(ASSET_1);
  });

  it('exposes reusable validateAndResolveHolder for license and product item kinds', async () => {
    await expectCheckoutError(
      validateAndResolveHolder(
        h.knexMock,
        TENANT,
        { ownership: 'client', clientId: CLIENT_A, itemKind: 'license', itemId: 'lic-1' },
        { kind: 'contact', id: CONTACT_B1 },
      ),
      'holder_client_mismatch',
    );

    const mspResolved = await validateAndResolveHolder(
      h.knexMock,
      TENANT,
      { ownership: 'msp', clientId: CLIENT_A, itemKind: 'product', itemId: 'prod-1' },
      { kind: 'contact', id: CONTACT_B1 },
    );
    expect(mspResolved).toMatchObject({
      kind: 'contact',
      id: CONTACT_B1,
      displayName: 'Beta Contact',
      clientId: CLIENT_B,
    });
  });
});

describe('F009: effective contact resolution and propagation', () => {
  it('resolves effective contact across direct and chained asset holders', async () => {
    expect(await resolveEffectiveContact(h.knexMock, TENANT, '')).toBeNull();
    expect(await resolveEffectiveContact(h.knexMock, TENANT, 'missing-asset')).toBeNull();
    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_1)).toBeNull();

    // Order A: dock (ASSET_2) -> laptop (ASSET_1) first, then laptop -> contact
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_2 }, { kind: 'asset', id: ASSET_1 });
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_3 }, { kind: 'asset', id: ASSET_2 });
    expect(assetRow(ASSET_1).contact_name_id).toBeNull();
    expect(assetRow(ASSET_2).contact_name_id).toBeNull();
    expect(assetRow(ASSET_3).contact_name_id).toBeNull();

    const laptopOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    expect(assetRow(ASSET_1).contact_name_id).toBe(CONTACT_1);
    expect(assetRow(ASSET_2).contact_name_id).toBe(CONTACT_1);
    expect(assetRow(ASSET_3).contact_name_id).toBe(CONTACT_1);
    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_3)).toBe(CONTACT_1);

    // Transfer laptop to CONTACT_2 -> propagates to all descendants
    const transferToSecond = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_2 },
      { transfer: true },
    );
    expect(transferToSecond.previousCheckout?.checkout_id).toBe(laptopOut.checkout.checkout_id);
    expect(assetRow(ASSET_1).contact_name_id).toBe(CONTACT_2);
    expect(assetRow(ASSET_2).contact_name_id).toBe(CONTACT_2);
    expect(assetRow(ASSET_3).contact_name_id).toBe(CONTACT_2);

    // Transfer laptop to location -> clears contact_name_id across chain, preserves child checkouts
    const transferToLocation = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'location', id: LOCATION_A1 },
      { transfer: true },
    );
    expect(assetRow(ASSET_1).contact_name_id).toBeNull();
    expect(assetRow(ASSET_2).contact_name_id).toBeNull();
    expect(assetRow(ASSET_3).contact_name_id).toBeNull();
    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_3)).toBeNull();
    expect((await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_2))?.holder_id).toBe(ASSET_1);
    expect((await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_3))?.holder_id).toBe(ASSET_2);

    // Transfer back to CONTACT_1 then checkIn laptop -> clears all descendants without closing child checkouts
    const backToContact = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { transfer: true },
    );
    expect(backToContact.previousCheckout?.checkout_id).toBe(transferToLocation.checkout.checkout_id);
    expect(assetRow(ASSET_3).contact_name_id).toBe(CONTACT_1);

    await checkIn(h.knexMock, TENANT, backToContact.checkout.checkout_id);
    expect(assetRow(ASSET_1).contact_name_id).toBeNull();
    expect(assetRow(ASSET_2).contact_name_id).toBeNull();
    expect(assetRow(ASSET_3).contact_name_id).toBeNull();
    expect(assetRow(ASSET_2)).toMatchObject({ holder_kind: 'asset', holder_id: ASSET_1 });
    expect(assetRow(ASSET_3)).toMatchObject({ holder_kind: 'asset', holder_id: ASSET_2 });
    expect((await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_2))?.state).toBe('open');
    expect((await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_3))?.state).toBe('open');
  });

  it('resolves and propagates effective contact when attaching a sub-tree to an already contact-held asset', async () => {
    // Order B: laptop -> contact first, and cable -> dock independently, then dock -> laptop
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: CONTACT_1 });
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_3 }, { kind: 'asset', id: ASSET_2 });
    expect(assetRow(ASSET_2).contact_name_id).toBeNull();
    expect(assetRow(ASSET_3).contact_name_id).toBeNull();

    // Attaching dock (ASSET_2) to laptop (ASSET_1) resolves CONTACT_1 on dock AND propagates to cable (ASSET_3)
    await checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_2 }, { kind: 'asset', id: ASSET_1 });
    expect(assetRow(ASSET_2).contact_name_id).toBe(CONTACT_1);
    expect(assetRow(ASSET_3).contact_name_id).toBe(CONTACT_1);
    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_2)).toBe(CONTACT_1);
    expect(await resolveEffectiveContact(h.knexMock, TENANT, ASSET_3)).toBe(CONTACT_1);
  });
});

describe('T008 / F013 / F014: post-commit checkout event publishing', () => {
  it.each([
    { kind: 'contact' as const, id: CONTACT_1, expectedName: 'Jane Doe' },
    { kind: 'user' as const, id: USER_1, expectedName: 'Alex Tech' },
    { kind: 'location' as const, id: LOCATION_A1, expectedName: 'HQ Lobby' },
    { kind: 'asset' as const, id: ASSET_2, expectedName: 'AST-002' },
    { kind: 'client' as const, id: CLIENT_A, expectedName: 'Acme Corp' },
  ])(
    'publishes schema-valid ASSET_CHECKED_OUT and ASSET_ASSIGNED for $kind holder after commit',
    async ({ kind, id, expectedName }) => {
      h.publishWorkflowEvent.mockClear();

      const { checkout } = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind, id },
        {
          actorUserId: ACTOR,
          source: 'manual',
          note: `Issued to ${kind}`,
          expectedCheckinAt: '2026-12-20T12:00:00.000Z',
          checkedOutAt: '2026-12-10T10:00:00.000Z',
        },
      );

      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(2);
      const [checkedOutCall, assignedCall] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);

      expect(checkedOutCall).toMatchObject({
        eventType: 'ASSET_CHECKED_OUT',
        payload: {
          checkoutId: checkout.checkout_id,
          itemKind: 'asset',
          itemId: ASSET_1,
          assetId: ASSET_1,
          clientId: CLIENT_A,
          quantity: 1,
          holderKind: kind,
          holderId: id,
          holderName: expectedName,
          expectedCheckinAt: '2026-12-20T12:00:00.000Z',
          source: 'manual',
          acceptanceState: 'not_required',
          checkedOutAt: '2026-12-10T10:00:00.000Z',
          checkedOutByUserId: ACTOR,
          note: `Issued to ${kind}`,
        },
        ctx: {
          tenantId: TENANT,
          occurredAt: '2026-12-10T10:00:00.000Z',
          actor: { actorType: 'USER', actorUserId: ACTOR },
        },
      });

      expect(assignedCall).toMatchObject({
        eventType: 'ASSET_ASSIGNED',
        payload: {
          assetId: ASSET_1,
          newOwnerType: kind,
          newOwnerId: id,
          assignedAt: '2026-12-10T10:00:00.000Z',
        },
        ctx: {
          tenantId: TENANT,
          occurredAt: '2026-12-10T10:00:00.000Z',
          actor: { actorType: 'USER', actorUserId: ACTOR },
        },
      });
      expect(assignedCall.payload).not.toHaveProperty('previousOwnerType');
      expect(assignedCall.payload).not.toHaveProperty('previousOwnerId');
      assertPublishedEventsSchemaValid();
    },
  );

  it('publishes transfer check-in/unassigned and check-out/assigned events with SYSTEM actor when actorUserId is absent', async () => {
    const first = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { source: 'manual', checkedOutAt: '2026-12-10T09:00:00.000Z' },
    );
    h.publishWorkflowEvent.mockClear();

    const transferred = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'user', id: USER_1 },
      {
        source: 'rmm',
        transfer: true,
        transferNote: 'Reassigned to bench tech',
        note: 'Loaner handoff',
        checkedOutAt: '2026-12-10T11:00:00.000Z',
      },
    );

    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(4);
    const calls = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
    expect(calls.map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_IN',
      'ASSET_UNASSIGNED',
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
    ]);

    expect(calls[0]).toMatchObject({
      eventType: 'ASSET_CHECKED_IN',
      payload: {
        checkoutId: first.checkout.checkout_id,
        itemKind: 'asset',
        itemId: ASSET_1,
        assetId: ASSET_1,
        clientId: CLIENT_A,
        holderKind: 'contact',
        holderId: CONTACT_1,
        holderName: 'Jane Doe',
        source: 'manual',
        acceptanceState: 'not_required',
        checkedInAt: '2026-12-10T11:00:00.000Z',
        note: 'Reassigned to bench tech',
        transfer: true,
      },
      ctx: {
        tenantId: TENANT,
        occurredAt: '2026-12-10T11:00:00.000Z',
        actor: { actorType: 'SYSTEM' },
      },
    });

    expect(calls[1]).toMatchObject({
      eventType: 'ASSET_UNASSIGNED',
      payload: {
        assetId: ASSET_1,
        previousOwnerType: 'contact',
        previousOwnerId: CONTACT_1,
        unassignedAt: '2026-12-10T11:00:00.000Z',
        reason: 'Reassigned to bench tech',
      },
    });

    expect(calls[2]).toMatchObject({
      eventType: 'ASSET_CHECKED_OUT',
      payload: {
        checkoutId: transferred.checkout.checkout_id,
        holderKind: 'user',
        holderId: USER_1,
        source: 'rmm',
        transfer: true,
        previousCheckoutId: first.checkout.checkout_id,
        note: 'Loaner handoff',
      },
    });

    expect(calls[3]).toMatchObject({
      eventType: 'ASSET_ASSIGNED',
      payload: {
        assetId: ASSET_1,
        previousOwnerType: 'contact',
        previousOwnerId: CONTACT_1,
        newOwnerType: 'user',
        newOwnerId: USER_1,
        assignedAt: '2026-12-10T11:00:00.000Z',
      },
    });
    assertPublishedEventsSchemaValid();
  });

  it('publishes ASSET_CHECKED_IN and ASSET_UNASSIGNED with status, previousStatus, and locationId on checkIn', async () => {
    const { checkout } = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      {
        actorUserId: ACTOR,
        source: 'manual',
        expectedCheckinAt: '2026-12-20T12:00:00.000Z',
        checkedOutAt: '2026-12-10T09:00:00.000Z',
      },
    );
    h.publishWorkflowEvent.mockClear();

    await checkIn(h.knexMock, TENANT, checkout.checkout_id, {
      actorUserId: ACTOR,
      note: 'Screen intact',
      status: 'in_stock',
      locationId: LOCATION_A1,
      checkedInAt: '2026-12-10T15:00:00.000Z',
    });

    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(2);
    const [checkedInCall, unassignedCall] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);

    expect(checkedInCall).toMatchObject({
      eventType: 'ASSET_CHECKED_IN',
      payload: {
        checkoutId: checkout.checkout_id,
        itemKind: 'asset',
        itemId: ASSET_1,
        assetId: ASSET_1,
        clientId: CLIENT_A,
        quantity: 1,
        holderKind: 'contact',
        holderId: CONTACT_1,
        holderName: 'Jane Doe',
        expectedCheckinAt: '2026-12-20T12:00:00.000Z',
        source: 'manual',
        acceptanceState: 'not_required',
        checkedInAt: '2026-12-10T15:00:00.000Z',
        checkedInByUserId: ACTOR,
        note: 'Screen intact',
        status: 'in_stock',
        previousStatus: 'maintenance',
        locationId: LOCATION_A1,
      },
      ctx: {
        tenantId: TENANT,
        occurredAt: '2026-12-10T15:00:00.000Z',
        actor: { actorType: 'USER', actorUserId: ACTOR },
      },
    });

    expect(unassignedCall).toMatchObject({
      eventType: 'ASSET_UNASSIGNED',
      payload: {
        assetId: ASSET_1,
        previousOwnerType: 'contact',
        previousOwnerId: CONTACT_1,
        unassignedAt: '2026-12-10T15:00:00.000Z',
        reason: 'Screen intact',
      },
    });
    assertPublishedEventsSchemaValid();
  });

  it('defers publishing until the outermost withTransaction commits and publishes nothing on rollback', async () => {
    h.publishWorkflowEvent.mockClear();

    // Deferred until outer commit
    await withTransaction(h.knexMock, async (trx) => {
      await checkOut(
        trx,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        { actorUserId: ACTOR },
      );
      expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
    });
    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(2);
    h.publishWorkflowEvent.mockClear();

    // Engine-level error (already_checked_out) -> 0 events
    await expect(
      checkOut(h.knexMock, TENANT, { kind: 'asset', id: ASSET_1 }, { kind: 'contact', id: CONTACT_2 }),
    ).rejects.toThrow(/already has an open checkout/);
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();

    // Outer transaction rollback after successful inner checkOut + checkIn -> 0 events
    await expect(
      withTransaction(h.knexMock, async (trx) => {
        const res = await checkOut(
          trx,
          TENANT,
          { kind: 'asset', id: ASSET_2 },
          { kind: 'contact', id: CONTACT_1 },
          { actorUserId: ACTOR },
        );
        await checkIn(trx, TENANT, res.checkout.checkout_id, { actorUserId: ACTOR });
        throw new Error('simulated outer failure');
      }),
    ).rejects.toThrow('simulated outer failure');
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('does not fail a committed checkout when the event bus rejects post-commit', async () => {
    h.publishWorkflowEvent.mockRejectedValueOnce(new Error('redis unavailable'));

    const result = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { actorUserId: ACTOR },
    );

    expect(result.checkout.state).toBe('open');
    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(2);
  });
});

describe('software license checkOut and checkIn (F047 / T021)', () => {
  it('checks out client-owned license seats to contact, user, and asset holders and enforces seat limits', async () => {
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: '   ' }, { kind: 'contact', id: CONTACT_1 }),
      'license_not_found',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: 'missing-lic' }, { kind: 'contact', id: CONTACT_1 }),
      'license_not_found',
    );

    // Reject location and client holders for licenses
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'location', id: LOCATION_A1 }),
      'invalid_holder_kind',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'client', id: CLIENT_A }),
      'invalid_holder_kind',
    );

    // Reject wrong-client contact/asset, shared mailbox, inactive/non-MSP user
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'contact', id: CONTACT_B1 }),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'asset', id: ASSET_B1 }),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'contact', id: CONTACT_SHARED_A }),
      'shared_mailbox_contact',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'user', id: USER_INACTIVE }),
      'inactive_user',
    );
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'user', id: USER_PORTAL }),
      'non_msp_user',
    );

    // Requested/rejected checkouts do not consume seats
    h.dbState.checkouts.push(
      {
        tenant: TENANT,
        checkout_id: 'co-lic-req',
        item_kind: 'license',
        item_id: LICENSE_CLIENT,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: CONTACT_1,
        client_id: CLIENT_A,
        state: 'requested',
        checked_in_at: null,
      },
      {
        tenant: TENANT,
        checkout_id: 'co-lic-rej',
        item_kind: 'license',
        item_id: LICENSE_CLIENT,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: CONTACT_1,
        client_id: CLIENT_A,
        state: 'rejected',
        checked_in_at: null,
      },
    );

    const seat1 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_CLIENT },
      { kind: 'contact', id: CONTACT_1 },
      { actorUserId: ACTOR, note: 'Seat 1', expectedCheckinAt: '2027-06-01T00:00:00.000Z' },
    );
    expect(seat1.previousCheckout).toBeNull();
    expect(seat1.checkout).toMatchObject({
      item_kind: 'license',
      item_id: LICENSE_CLIENT,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      checked_out_by: ACTOR,
      checkout_note: 'Seat 1',
      expected_checkin_at: '2027-06-01T00:00:00.000Z',
      state: 'open',
      acceptance_state: 'not_required',
    });

    const seat2 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_CLIENT },
      { kind: 'asset', id: ASSET_1 },
      { actorUserId: ACTOR, source: 'api' },
    );
    expect(seat2.checkout).toMatchObject({
      item_kind: 'license',
      item_id: LICENSE_CLIENT,
      holder_kind: 'asset',
      holder_id: ASSET_1,
      client_id: CLIENT_A,
      source: 'api',
      state: 'open',
    });

    // Does not modify assets or asset_history
    expect(assetRow(ASSET_1).holder_kind).toBeNull();
    expect(assetRow(ASSET_1).holder_id).toBeNull();
    expect(h.dbState.asset_history).toHaveLength(0);

    // 3rd seat fails with no_seats_available
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'user', id: USER_1 }),
      'no_seats_available',
    );

    // Checking in seat1 frees a seat and locks software_licenses before checkouts
    h.lockOrder.length = 0;
    const checkedIn = await checkIn(h.knexMock, TENANT, seat1.checkout.checkout_id, {
      actorUserId: ACTOR,
      note: 'Offboarded',
    });
    expect(h.lockOrder).toEqual(['software_licenses', 'checkouts']);
    expect(checkedIn).toMatchObject({
      status: null,
      previousStatus: null,
      locationId: null,
      previousLocationId: null,
    });
    expect(checkedIn.checkout).toMatchObject({
      checkout_id: seat1.checkout.checkout_id,
      state: 'closed',
      checked_in_by: ACTOR,
      checkin_note: 'Offboarded',
    });
    expect(checkedIn.checkout.checked_in_at).not.toBeNull();
    expect(h.dbState.asset_history).toHaveLength(0);

    // Second check-in of closed license checkout fails with checkout_not_open
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, seat1.checkout.checkout_id),
      'checkout_not_open',
    );

    // Freed seat can now be checked out to an MSP user
    const seat3 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_CLIENT },
      { kind: 'user', id: USER_1 },
    );
    expect(seat3.checkout).toMatchObject({
      item_kind: 'license',
      item_id: LICENSE_CLIENT,
      holder_kind: 'user',
      holder_id: USER_1,
      state: 'open',
    });
  });

  it('resolves MSP-internal licenses via tenant_companies default company and fails fast when missing', async () => {
    // MSP-internal license accepts contacts from any client, active MSP users, and default-company assets
    const c1 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_MSP },
      { kind: 'contact', id: CONTACT_B1 },
    );
    expect(c1.checkout.client_id).toBe(CLIENT_MSP);

    const c2 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_MSP },
      { kind: 'user', id: USER_1 },
    );
    expect(c2.checkout.client_id).toBe(CLIENT_MSP);

    const c3 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_MSP },
      { kind: 'asset', id: ASSET_MSP_DEFAULT },
    );
    expect(c3.checkout.client_id).toBe(CLIENT_MSP);

    // Fails fast when no active default company exists
    h.dbState.tenant_companies = [
      { tenant: TENANT, client_id: CLIENT_MSP, is_default: true, deleted_at: '2026-01-01T00:00:00.000Z' },
    ];
    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_MSP }, { kind: 'user', id: USER_1 }),
      'missing_default_company',
    );
  });

  it('refuses check-in for non-reassignable licenses and keeps the seat consumed', async () => {
    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LICENSE_NON_REASSIGNABLE },
      { kind: 'contact', id: CONTACT_1 },
    );

    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id, { actorUserId: ACTOR }),
      'license_not_reassignable',
    );

    // Ledger row stays open and seat stays consumed
    const row = h.dbState.checkouts.find((c) => c.checkout_id === out.checkout.checkout_id);
    expect(row).toMatchObject({ state: 'open', checked_in_at: null });

    await expectCheckoutError(
      checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_NON_REASSIGNABLE }, { kind: 'contact', id: CONTACT_2 }),
      'no_seats_available',
    );

    // If license row was deleted, checkIn throws license_not_found
    h.dbState.software_licenses = [];
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id),
      'license_not_found',
    );
  });

  describe('post-commit workflow event publishing for software licenses', () => {
    it.each([
      {
        label: 'client-owned license to contact (USER actor)',
        licenseId: LICENSE_CLIENT,
        expectedClientId: CLIENT_A,
        holder: { kind: 'contact' as const, id: CONTACT_1 },
        expectedName: 'Jane Doe',
        actorUserId: ACTOR,
        source: 'manual' as const,
        note: 'Seat for Jane',
        expectedCheckinAt: '2027-06-01T00:00:00.000Z',
      },
      {
        label: 'client-owned license to user (SYSTEM actor)',
        licenseId: LICENSE_CLIENT,
        expectedClientId: CLIENT_A,
        holder: { kind: 'user' as const, id: USER_1 },
        expectedName: 'Alex Tech',
        actorUserId: undefined,
        source: 'api' as const,
        note: 'Automated provisioning',
        expectedCheckinAt: null,
      },
      {
        label: 'client-owned license to asset (USER actor)',
        licenseId: LICENSE_CLIENT,
        expectedClientId: CLIENT_A,
        holder: { kind: 'asset' as const, id: ASSET_2 },
        expectedName: 'AST-002',
        actorUserId: ACTOR,
        source: 'manual' as const,
        note: 'Device-bound seat',
        expectedCheckinAt: '2027-01-15T12:00:00.000Z',
      },
      {
        label: 'MSP-internal license to contact (SYSTEM actor)',
        licenseId: LICENSE_MSP,
        expectedClientId: CLIENT_MSP,
        holder: { kind: 'contact' as const, id: CONTACT_B1 },
        expectedName: 'Beta Contact',
        actorUserId: undefined,
        source: 'system' as const,
        note: 'Cross-client MSP seat',
        expectedCheckinAt: null,
      },
      {
        label: 'MSP-internal license to user (USER actor)',
        licenseId: LICENSE_MSP,
        expectedClientId: CLIENT_MSP,
        holder: { kind: 'user' as const, id: USER_NO_NAME },
        expectedName: 'fallback_user',
        actorUserId: ACTOR,
        source: 'manual' as const,
        note: 'Staff IDE seat',
        expectedCheckinAt: '2027-03-01T00:00:00.000Z',
      },
      {
        label: 'MSP-internal license to default-company asset (USER actor)',
        licenseId: LICENSE_MSP,
        expectedClientId: CLIENT_MSP,
        holder: { kind: 'asset' as const, id: ASSET_MSP_DEFAULT },
        expectedName: 'MSP Internal Workstation',
        actorUserId: ACTOR,
        source: 'manual' as const,
        note: 'Internal workstation seat',
        expectedCheckinAt: null,
      },
    ])(
      'publishes schema-valid ASSET_CHECKED_OUT (and no ASSET_ASSIGNED) for $label',
      async ({
        licenseId,
        expectedClientId,
        holder,
        expectedName,
        actorUserId,
        source,
        note,
        expectedCheckinAt,
      }) => {
        h.publishWorkflowEvent.mockClear();

        const checkedOutAt = '2026-12-10T10:30:00.000Z';
        const { checkout } = await checkOut(
          h.knexMock,
          TENANT,
          { kind: 'license', id: licenseId },
          holder,
          {
            ...(actorUserId !== undefined ? { actorUserId } : {}),
            source,
            note,
            expectedCheckinAt,
            checkedOutAt,
          },
        );

        expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
        const [call] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);

        expect(call).toMatchObject({
          eventType: 'ASSET_CHECKED_OUT',
          idempotencyKey: `asset_checked_out:${checkout.checkout_id}`,
          payload: {
            checkoutId: checkout.checkout_id,
            itemKind: 'license',
            itemId: licenseId,
            clientId: expectedClientId,
            quantity: 1,
            holderKind: holder.kind,
            holderId: holder.id,
            holderName: expectedName,
            ...(expectedCheckinAt ? { expectedCheckinAt } : {}),
            source,
            acceptanceState: 'not_required',
            checkedOutAt,
            ...(actorUserId ? { checkedOutByUserId: actorUserId } : {}),
            note,
          },
          ctx: {
            tenantId: TENANT,
            occurredAt: checkedOutAt,
            actor: actorUserId
              ? { actorType: 'USER', actorUserId }
              : { actorType: 'SYSTEM' },
          },
        });
        expect(call.payload).not.toHaveProperty('assetId');
        if (!actorUserId) {
          expect(call.payload).not.toHaveProperty('checkedOutByUserId');
        }
        if (!expectedCheckinAt) {
          expect(call.payload).not.toHaveProperty('expectedCheckinAt');
        }
        assertPublishedEventsSchemaValid();
      },
    );

    it('publishes schema-valid ASSET_CHECKED_IN (and no ASSET_UNASSIGNED) on license checkIn, and tolerates a deleted holder', async () => {
      const { checkout: seat1 } = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_1 },
        {
          actorUserId: ACTOR,
          source: 'manual',
          expectedCheckinAt: '2027-06-01T00:00:00.000Z',
          checkedOutAt: '2026-12-10T09:00:00.000Z',
        },
      );
      const { checkout: seat2 } = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_2 },
        {
          source: 'api',
          checkedOutAt: '2026-12-10T09:05:00.000Z',
        },
      );

      // Existing holder: holderName resolved, USER actor
      h.publishWorkflowEvent.mockClear();
      await checkIn(h.knexMock, TENANT, seat1.checkout_id, {
        actorUserId: ACTOR,
        note: 'Seat reclaimed',
        checkedInAt: '2026-12-10T16:00:00.000Z',
      });

      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      const [call1] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
      expect(call1).toMatchObject({
        eventType: 'ASSET_CHECKED_IN',
        idempotencyKey: `asset_checked_in:${seat1.checkout_id}`,
        payload: {
          checkoutId: seat1.checkout_id,
          itemKind: 'license',
          itemId: LICENSE_CLIENT,
          clientId: CLIENT_A,
          quantity: 1,
          holderKind: 'contact',
          holderId: CONTACT_1,
          holderName: 'Jane Doe',
          expectedCheckinAt: '2027-06-01T00:00:00.000Z',
          source: 'manual',
          acceptanceState: 'not_required',
          checkedInAt: '2026-12-10T16:00:00.000Z',
          checkedInByUserId: ACTOR,
          note: 'Seat reclaimed',
        },
        ctx: {
          tenantId: TENANT,
          occurredAt: '2026-12-10T16:00:00.000Z',
          actor: { actorType: 'USER', actorUserId: ACTOR },
        },
      });
      expect(call1.payload).not.toHaveProperty('assetId');
      expect(call1.payload).not.toHaveProperty('status');
      expect(call1.payload).not.toHaveProperty('previousStatus');
      expect(call1.payload).not.toHaveProperty('locationId');
      expect(call1.payload).not.toHaveProperty('transfer');
      assertPublishedEventsSchemaValid();

      // Deleted holder: check-in still succeeds, omits holderName cleanly, SYSTEM actor
      h.dbState.contacts = h.dbState.contacts.filter((c) => c.contact_name_id !== CONTACT_2);
      h.publishWorkflowEvent.mockClear();

      const res2 = await checkIn(h.knexMock, TENANT, seat2.checkout_id, {
        checkedInAt: '2026-12-10T16:30:00.000Z',
      });
      expect(res2.checkout.state).toBe('closed');
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      const [call2] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
      expect(call2).toMatchObject({
        eventType: 'ASSET_CHECKED_IN',
        idempotencyKey: `asset_checked_in:${seat2.checkout_id}`,
        payload: {
          checkoutId: seat2.checkout_id,
          itemKind: 'license',
          itemId: LICENSE_CLIENT,
          clientId: CLIENT_A,
          quantity: 1,
          holderKind: 'contact',
          holderId: CONTACT_2,
          source: 'api',
          acceptanceState: 'not_required',
          checkedInAt: '2026-12-10T16:30:00.000Z',
        },
        ctx: {
          tenantId: TENANT,
          occurredAt: '2026-12-10T16:30:00.000Z',
          actor: { actorType: 'SYSTEM' },
        },
      });
      expect(call2.payload).not.toHaveProperty('holderName');
      expect(call2.payload).not.toHaveProperty('assetId');
      expect(call2.payload).not.toHaveProperty('checkedInByUserId');
      assertPublishedEventsSchemaValid();
    });

    it('defers license event publishing until outermost commit, suppresses on rollback, and ignores post-commit bus rejections', async () => {
      // Deferred checkOut until outer commit
      h.publishWorkflowEvent.mockClear();
      let committedCheckoutId = '';
      await withTransaction(h.knexMock, async (trx) => {
        const res = await checkOut(
          trx,
          TENANT,
          { kind: 'license', id: LICENSE_CLIENT },
          { kind: 'contact', id: CONTACT_1 },
          { actorUserId: ACTOR },
        );
        committedCheckoutId = res.checkout.checkout_id;
        expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
      });
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      expect(h.publishWorkflowEvent.mock.calls[0][0].eventType).toBe('ASSET_CHECKED_OUT');

      // Deferred checkIn until outer commit
      h.publishWorkflowEvent.mockClear();
      await withTransaction(h.knexMock, async (trx) => {
        await checkIn(trx, TENANT, committedCheckoutId, { actorUserId: ACTOR });
        expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
      });
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      expect(h.publishWorkflowEvent.mock.calls[0][0].eventType).toBe('ASSET_CHECKED_IN');

      // Outer transaction rollback after inner license checkOut + checkIn -> 0 events
      h.publishWorkflowEvent.mockClear();
      await expect(
        withTransaction(h.knexMock, async (trx) => {
          const res = await checkOut(
            trx,
            TENANT,
            { kind: 'license', id: LICENSE_CLIENT },
            { kind: 'user', id: USER_1 },
            { actorUserId: ACTOR },
          );
          await checkIn(trx, TENANT, res.checkout.checkout_id, { actorUserId: ACTOR });
          throw new Error('simulated outer license rollback');
        }),
      ).rejects.toThrow('simulated outer license rollback');
      expect(h.publishWorkflowEvent).not.toHaveBeenCalled();

      // Post-commit event bus rejection does not fail committed license checkOut or checkIn
      h.publishWorkflowEvent.mockClear();
      h.publishWorkflowEvent.mockRejectedValueOnce(new Error('redis down on checkout'));
      const outRes = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_1 },
        { actorUserId: ACTOR },
      );
      expect(outRes.checkout.state).toBe('open');
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);

      h.publishWorkflowEvent.mockClear();
      h.publishWorkflowEvent.mockRejectedValueOnce(new Error('redis down on checkin'));
      const inRes = await checkIn(h.knexMock, TENANT, outRes.checkout.checkout_id, {
        actorUserId: ACTOR,
      });
      expect(inRes.checkout.state).toBe('closed');
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    });

    it('publishes zero events when license checkOut or checkIn fails', async () => {
      // Seed one non-reassignable checkout and two client-license seats to trigger seat exhaustion
      const nonReassignable = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_NON_REASSIGNABLE },
        { kind: 'contact', id: CONTACT_1 },
      );
      const seat1 = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_1 },
      );
      await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_2 },
      );
      await checkIn(h.knexMock, TENANT, seat1.checkout.checkout_id);
      await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'user', id: USER_1 },
      );

      h.publishWorkflowEvent.mockClear();

      // Failed checkOut cases
      await expectCheckoutError(
        checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'contact', id: CONTACT_1 }),
        'no_seats_available',
      );
      await expectCheckoutError(
        checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'location', id: LOCATION_A1 }),
        'invalid_holder_kind',
      );
      await expectCheckoutError(
        checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_CLIENT }, { kind: 'contact', id: CONTACT_B1 }),
        'holder_client_mismatch',
      );
      await expectCheckoutError(
        checkOut(h.knexMock, TENANT, { kind: 'license', id: 'missing-lic' }, { kind: 'contact', id: CONTACT_1 }),
        'license_not_found',
      );

      h.dbState.tenant_companies = [];
      await expectCheckoutError(
        checkOut(h.knexMock, TENANT, { kind: 'license', id: LICENSE_MSP }, { kind: 'user', id: USER_1 }),
        'missing_default_company',
      );

      // Failed checkIn cases
      await expectCheckoutError(
        checkIn(h.knexMock, TENANT, nonReassignable.checkout.checkout_id),
        'license_not_reassignable',
      );
      await expectCheckoutError(
        checkIn(h.knexMock, TENANT, seat1.checkout.checkout_id),
        'checkout_not_open',
      );

      h.dbState.software_licenses = h.dbState.software_licenses.filter(
        (l) => l.license_id !== LICENSE_NON_REASSIGNABLE,
      );
      await expectCheckoutError(
        checkIn(h.knexMock, TENANT, nonReassignable.checkout.checkout_id),
        'license_not_found',
      );

      expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
    });
  });
});

describe('accessory product checkout & check-in (F055, F058)', () => {
  const MSP_CLIENT = 'b0000000-0000-4000-8000-000000000099';
  const PROD_ACCESSORY = '55000000-0000-4000-8000-000000000001';
  const PROD_NONE = '55000000-0000-4000-8000-000000000002';
  const PROD_CONSUMABLE = '55000000-0000-4000-8000-000000000003';
  const PROD_COMPONENT = '55000000-0000-4000-8000-000000000004';
  const PROD_SERIALIZED = '55000000-0000-4000-8000-000000000005';
  const PROD_UNTRACKED = '55000000-0000-4000-8000-000000000006';
  const STOCK_LOC_CLIENT_A = '66000000-0000-4000-8000-000000000001';
  const STOCK_LOC_CLIENT_A2 = '66000000-0000-4000-8000-000000000002';
  const STOCK_LOC_MSP = '66000000-0000-4000-8000-000000000003';
  const STOCK_LOC_MSP_VAN = '66000000-0000-4000-8000-000000000004';
  const STOCK_LOC_INACTIVE = '66000000-0000-4000-8000-000000000005';

  beforeEach(() => {
    h.dbState.clients.push({ tenant: TENANT, client_id: MSP_CLIENT, client_name: 'MSP Internal' });
    h.dbState.tenant_companies.push({
      tenant: TENANT,
      client_id: MSP_CLIENT,
      is_default: true,
      deleted_at: null,
    });
    h.dbState.service_catalog.push(
      { tenant: TENANT, service_id: PROD_ACCESSORY, service_name: 'USB-C Headset' },
      { tenant: TENANT, service_id: PROD_NONE, service_name: 'Plain Cable' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE, service_name: 'Toner Cartridge' },
      { tenant: TENANT, service_id: PROD_COMPONENT, service_name: '16GB DDR5 RAM' },
      { tenant: TENANT, service_id: PROD_SERIALIZED, service_name: 'Serialized Switch' },
      { tenant: TENANT, service_id: PROD_UNTRACKED, service_name: 'Untracked Mouse' },
    );
    h.dbState.product_inventory_settings.push(
      { tenant: TENANT, service_id: PROD_ACCESSORY, track_stock: true, is_serialized: false, asset_role: 'accessory' },
      { tenant: TENANT, service_id: PROD_NONE, track_stock: true, is_serialized: false, asset_role: 'none' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE, track_stock: true, is_serialized: false, asset_role: 'consumable' },
      { tenant: TENANT, service_id: PROD_COMPONENT, track_stock: true, is_serialized: false, asset_role: 'component' },
      { tenant: TENANT, service_id: PROD_SERIALIZED, track_stock: true, is_serialized: true, asset_role: 'accessory' },
      { tenant: TENANT, service_id: PROD_UNTRACKED, track_stock: false, is_serialized: false, asset_role: 'accessory' },
    );
    h.dbState.stock_locations.push(
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A, name: 'Acme Spare Pool', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A2, name: 'Acme Annex Pool', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_MSP, name: 'Main Warehouse', location_type: 'warehouse', client_id: null, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_MSP_VAN, name: 'Tech Van', location_type: 'van', client_id: null, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_INACTIVE, name: 'Decommissioned Shelf', location_type: 'warehouse', client_id: null, is_active: false },
    );
    h.dbState.stock_levels.push(
      { tenant: TENANT, service_id: PROD_ACCESSORY, location_id: STOCK_LOC_CLIENT_A, quantity_on_hand: 10, reserved_quantity: 0, held_quantity: 0 },
      { tenant: TENANT, service_id: PROD_ACCESSORY, location_id: STOCK_LOC_MSP, quantity_on_hand: 5, reserved_quantity: 0, held_quantity: 0 },
    );
  });

  it('validates quantities, stock locations, product settings, roles, serialized flag, and holder kinds', async () => {
    for (const badQty of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectCheckoutError(
        checkOut(
          h.knexMock,
          TENANT,
          { kind: 'product', id: PROD_ACCESSORY },
          { kind: 'contact', id: CONTACT_1 },
          { quantity: badQty, stockLocationId: STOCK_LOC_CLIENT_A },
        ),
        'invalid_quantity',
      );
    }

    // Asset checkout/check-in rejects quantity !== 1
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        { quantity: 2 },
      ),
      'invalid_quantity',
    );
    const assetCo = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, assetCo.checkout.checkout_id, { quantity: 2 }),
      'invalid_quantity',
    );

    // Asset holder rejected for accessory products
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'asset', id: ASSET_2 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'invalid_holder_kind',
    );

    // Missing / inactive stock location
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'contact', id: CONTACT_1 },
      ),
      'invalid_stock_location',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: 'missing-loc' },
      ),
      'invalid_stock_location',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_INACTIVE },
      ),
      'invalid_stock_location',
    );

    // Missing / untracked / non-accessory / serialized products
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: '   ' },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'product_not_found',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: 'missing-prod' },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'product_not_found',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_UNTRACKED },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'product_not_tracked',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_NONE },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'unsupported_product_role',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_SERIALIZED },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'serialized_product_not_supported',
    );
  });

  it('enforces client-owned vs MSP-owned stock pool ownership and default company lookup', async () => {
    // Client-owned pool rejects another client's contact, location, and client holders
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'contact', id: CONTACT_B1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'location', id: LOCATION_B1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'client', id: CLIENT_B },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'holder_client_mismatch',
    );

    // Client-owned pool accepts same-client contact and sets client_id = CLIENT_A
    const clientOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_ACCESSORY },
      { kind: 'contact', id: CONTACT_1 },
      { quantity: 3, stockLocationId: STOCK_LOC_CLIENT_A, actorUserId: ACTOR, note: 'New hires' },
    );
    expect(clientOut.previousCheckout).toBeNull();
    expect(clientOut.checkout).toMatchObject({
      item_kind: 'product',
      item_id: PROD_ACCESSORY,
      quantity: 3,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      origin_stock_location_id: STOCK_LOC_CLIENT_A,
      state: 'open',
    });

    // MSP-owned pool allows any client's contact and records tenant default company as client_id
    const mspOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_ACCESSORY },
      { kind: 'contact', id: CONTACT_B1 },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    expect(mspOut.checkout.client_id).toBe(MSP_CLIENT);
    expect(mspOut.checkout.origin_stock_location_id).toBe(STOCK_LOC_MSP);

    // MSP-owned pool fails fast when tenant has no active default company
    h.dbState.tenant_companies.length = 0;
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'contact', id: CONTACT_B1 },
        { quantity: 1, stockLocationId: STOCK_LOC_MSP },
      ),
      'missing_default_company',
    );
  });

  const stockLevel = (serviceId: string, locationId: string) =>
    h.dbState.stock_levels.find((l) => l.service_id === serviceId && l.location_id === locationId);

  it('refuses checkouts that exceed on-hand, held, or reserved free stock while allowing exact-to-zero', async () => {
    const level = stockLevel(PROD_ACCESSORY, STOCK_LOC_MSP)!;
    level.quantity_on_hand = 5;
    level.held_quantity = 2;
    level.reserved_quantity = 1;

    // Exceeds on-hand
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'user', id: USER_1 },
        { quantity: 6, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );
    // Dips into held (onHand - held = 3)
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'user', id: USER_1 },
        { quantity: 4, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );
    // Dips into reserved (free = 2)
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_ACCESSORY },
        { kind: 'user', id: USER_1 },
        { quantity: 3, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );

    // Exact free quantity (2) succeeds and leaves quantity_on_hand = 3 (free = 0)
    const ok = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_ACCESSORY },
      { kind: 'user', id: USER_1 },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    expect(ok.checkout.quantity).toBe(2);
    expect(stockLevel(PROD_ACCESSORY, STOCK_LOC_MSP)?.quantity_on_hand).toBe(3);
    expect(h.dbState.stock_movements).toHaveLength(1);
    expect(h.dbState.stock_movements[0]).toMatchObject({
      movement_type: 'issue_out',
      service_id: PROD_ACCESSORY,
      from_location_id: STOCK_LOC_MSP,
      to_location_id: null,
      quantity: 2,
      source_doc_type: 'checkout',
      source_doc_id: ok.checkout.checkout_id,
      performed_by: ACTOR,
    });
  });

  it('supports full check-in, partial split check-in, lock ordering, and check-in validation', async () => {
    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_ACCESSORY },
      { kind: 'contact', id: CONTACT_1 },
      {
        quantity: 5,
        stockLocationId: STOCK_LOC_CLIENT_A,
        actorUserId: ACTOR,
        note: 'Initial kit',
        expectedCheckinAt: '2027-02-01T00:00:00.000Z',
        source: 'manual',
      },
    );
    expect(stockLevel(PROD_ACCESSORY, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(5);

    // Over-quantity and invalid quantities rejected
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id, { quantity: 6 }),
      'invalid_quantity',
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id, { quantity: 0 }),
      'invalid_quantity',
    );
    // Incompatible return stock location (MSP location for client-owned origin) rejected
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
        quantity: 2,
        stockLocationId: STOCK_LOC_MSP,
      }),
      'invalid_stock_location',
    );

    // Partial check-in of 2 units splits the checkout row
    h.lockLog.length = 0;
    const partial = await checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
      quantity: 2,
      actorUserId: ACTOR,
      note: 'Returned 2 spares',
    });

    // Deadlock-free lock order: stock_levels BEFORE checkouts
    expect(h.lockLog.map((e) => e.table)).toEqual(['stock_levels', 'checkouts']);

    expect(partial.checkout).toMatchObject({
      item_kind: 'product',
      item_id: PROD_ACCESSORY,
      quantity: 2,
      state: 'closed',
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      origin_stock_location_id: STOCK_LOC_CLIENT_A,
      checkout_note: 'Initial kit',
      checkin_note: 'Returned 2 spares',
      checked_out_by: ACTOR,
      checked_in_by: ACTOR,
    });
    expect(partial.checkout.checkout_id).not.toBe(out.checkout.checkout_id);
    expect(partial.remainingCheckout).toMatchObject({
      checkout_id: out.checkout.checkout_id,
      quantity: 3,
      state: 'open',
      checked_in_at: null,
    });
    expect(stockLevel(PROD_ACCESSORY, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(7);

    const partialMove = h.dbState.stock_movements.at(-1);
    expect(partialMove).toMatchObject({
      movement_type: 'issue_in',
      service_id: PROD_ACCESSORY,
      to_location_id: STOCK_LOC_CLIENT_A,
      from_location_id: null,
      quantity: 2,
      source_doc_type: 'checkout',
      source_doc_id: partial.checkout.checkout_id,
    });

    // Final check-in of remaining 3 units (to compatible sibling client stock pool)
    const full = await checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
      actorUserId: ACTOR,
      stockLocationId: STOCK_LOC_CLIENT_A2,
      note: 'Final return to annex',
    });
    expect(full.checkout).toMatchObject({
      checkout_id: out.checkout.checkout_id,
      quantity: 3,
      state: 'closed',
      checkin_note: 'Final return to annex',
    });
    expect(full.remainingCheckout).toBeNull();
    expect(full.locationId).toBe(STOCK_LOC_CLIENT_A2);
    expect(full.previousLocationId).toBe(STOCK_LOC_CLIENT_A);

    const annexLevel = h.dbState.stock_levels.find(
      (l) => l.service_id === PROD_ACCESSORY && l.location_id === STOCK_LOC_CLIENT_A2,
    );
    expect(annexLevel?.quantity_on_hand).toBe(3);

    // Already-closed checkout is rejected
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id),
      'checkout_not_open',
    );
  });
});

describe('assetCheckoutModel default checkout period (S27 / F016)', () => {
  it('applies tenant default_checkout_period_days across asset, license, and product when expectedCheckinAt is omitted', async () => {
    h.dbState.asset_checkout_settings.push({
      tenant: TENANT,
      default_checkout_period_days: 14,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const checkedOutAt = '2026-12-01T10:00:00.000Z';
    const expectedDue = '2026-12-15T10:00:00.000Z';

    const assetOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { checkedOutAt, actorUserId: ACTOR },
    );
    expect(assetOut.checkout.expected_checkin_at).toBe(expectedDue);

    const LIC_1 = '11111111-1111-4111-8111-111111111199';
    h.dbState.software_licenses.push({
      tenant: TENANT,
      license_id: LIC_1,
      client_id: CLIENT_A,
      seats: 5,
      reassignable: true,
    });
    const licenseOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'license', id: LIC_1 },
      { kind: 'contact', id: CONTACT_1 },
      { checkedOutAt, actorUserId: ACTOR },
    );
    expect(licenseOut.checkout.expected_checkin_at).toBe(expectedDue);

    const PROD_1 = '22222222-2222-4222-8222-222222222299';
    const LOC_1 = '33333333-3333-4333-8333-333333333399';
    h.dbState.service_catalog.push({ tenant: TENANT, service_id: PROD_1, service_name: 'USB-C Cable' });
    h.dbState.product_inventory_settings.push({
      tenant: TENANT,
      service_id: PROD_1,
      track_stock: true,
      is_serialized: false,
      asset_role: 'accessory',
    });
    h.dbState.stock_locations.push({
      tenant: TENANT,
      location_id: LOC_1,
      name: 'Client Closet',
      location_type: 'client_site',
      client_id: CLIENT_A,
      is_active: true,
    });
    h.dbState.stock_levels.push({
      tenant: TENANT,
      service_id: PROD_1,
      location_id: LOC_1,
      quantity_on_hand: 5,
      reserved_quantity: 0,
      held_quantity: 0,
    });

    const productOut = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_1 },
      { kind: 'contact', id: CONTACT_1 },
      { checkedOutAt, actorUserId: ACTOR, quantity: 1, stockLocationId: LOC_1 },
    );
    expect(productOut.checkout.expected_checkin_at).toBe(expectedDue);
  });

  it('preserves null when expectedCheckinAt is explicitly null even if a tenant default period is configured', async () => {
    h.dbState.asset_checkout_settings.push({
      tenant: TENANT,
      default_checkout_period_days: 30,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { checkedOutAt: '2026-12-01T10:00:00.000Z', expectedCheckinAt: null, actorUserId: ACTOR },
    );
    expect(out.checkout.expected_checkin_at).toBeNull();
  });

  it('uses an explicit expectedCheckinAt date instead of the tenant default period', async () => {
    h.dbState.asset_checkout_settings.push({
      tenant: TENANT,
      default_checkout_period_days: 30,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      {
        checkedOutAt: '2026-12-01T10:00:00.000Z',
        expectedCheckinAt: '2026-12-05T15:30:00.000Z',
        actorUserId: ACTOR,
      },
    );
    expect(out.checkout.expected_checkin_at).toBe('2026-12-05T15:30:00.000Z');
  });
});

describe('consumable product issue (F056, F058)', () => {
  const PROD_CONSUMABLE = '56000000-0000-4000-8000-000000000001';
  const PROD_CONSUMABLE_SERIALIZED = '56000000-0000-4000-8000-000000000002';
  const PROD_CONSUMABLE_UNTRACKED = '56000000-0000-4000-8000-000000000003';
  const STOCK_LOC_CLIENT_A = '67000000-0000-4000-8000-000000000001';
  const STOCK_LOC_CLIENT_A2 = '67000000-0000-4000-8000-000000000002';
  const STOCK_LOC_MSP = '67000000-0000-4000-8000-000000000003';
  const STOCK_LOC_INACTIVE = '67000000-0000-4000-8000-000000000004';

  const stockLevel = (serviceId: string, locationId: string) =>
    h.dbState.stock_levels.find((l) => l.service_id === serviceId && l.location_id === locationId);

  beforeEach(() => {
    h.dbState.service_catalog.push(
      { tenant: TENANT, service_id: PROD_CONSUMABLE, service_name: 'Laser Toner Cartridge' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE_SERIALIZED, service_name: 'Serialized Toner' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE_UNTRACKED, service_name: 'Untracked Tape' },
    );
    h.dbState.product_inventory_settings.push(
      { tenant: TENANT, service_id: PROD_CONSUMABLE, track_stock: true, is_serialized: false, asset_role: 'consumable' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE_SERIALIZED, track_stock: true, is_serialized: true, asset_role: 'consumable' },
      { tenant: TENANT, service_id: PROD_CONSUMABLE_UNTRACKED, track_stock: false, is_serialized: false, asset_role: 'consumable' },
    );
    h.dbState.stock_locations.push(
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A, name: 'Acme Supply Closet', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A2, name: 'Acme Annex Closet', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_MSP, name: 'MSP Warehouse', location_type: 'warehouse', client_id: null, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_INACTIVE, name: 'Closed Shelf', location_type: 'warehouse', client_id: null, is_active: false },
    );
    h.dbState.stock_levels.push(
      { tenant: TENANT, service_id: PROD_CONSUMABLE, location_id: STOCK_LOC_CLIENT_A, quantity_on_hand: 10, reserved_quantity: 0, held_quantity: 0 },
      { tenant: TENANT, service_id: PROD_CONSUMABLE, location_id: STOCK_LOC_MSP, quantity_on_hand: 8, reserved_quantity: 0, held_quantity: 0 },
    );
  });

  it('allows contact, user, location, and client holders, rejects asset holder, and records an immediately closed checkout + issue_out movement', async () => {
    // Reject asset holder
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'asset', id: ASSET_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'invalid_holder_kind',
    );
    // Reject serialized / untracked / inactive stock location
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE_SERIALIZED },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'serialized_product_not_supported',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE_UNTRACKED },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'product_not_tracked',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'contact', id: CONTACT_1 },
        { stockLocationId: STOCK_LOC_INACTIVE },
      ),
      'invalid_stock_location',
    );

    const holders = [
      { holder: { kind: 'contact' as const, id: CONTACT_1 }, qty: 2, expectedName: 'Jane Doe', actorUserId: ACTOR as string | undefined, source: 'manual' as const },
      { holder: { kind: 'user' as const, id: USER_1 }, qty: 1, expectedName: 'Alex Tech', actorUserId: undefined, source: 'api' as const },
      { holder: { kind: 'location' as const, id: LOCATION_A1 }, qty: 3, expectedName: 'HQ Lobby', actorUserId: ACTOR as string | undefined, source: 'manual' as const },
      { holder: { kind: 'client' as const, id: CLIENT_A }, qty: 1, expectedName: 'Acme Corp', actorUserId: ACTOR as string | undefined, source: 'system' as const },
    ];

    let expectedOnHand = 10;
    for (const tc of holders) {
      h.publishWorkflowEvent.mockClear();
      const issuedAt = '2026-12-11T10:00:00.000Z';
      const result = await checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        tc.holder,
        {
          quantity: tc.qty,
          stockLocationId: STOCK_LOC_CLIENT_A,
          ...(tc.actorUserId ? { actorUserId: tc.actorUserId } : {}),
          source: tc.source,
          note: `Issued to ${tc.holder.kind}`,
          checkedOutAt: issuedAt,
          // Even if caller passes expectedCheckinAt, consumables ignore/clear it
          expectedCheckinAt: '2027-06-01T00:00:00.000Z',
        },
      );
      expectedOnHand -= tc.qty;

      expect(result.previousCheckout).toBeNull();
      expect(result.checkout).toMatchObject({
        item_kind: 'product',
        item_id: PROD_CONSUMABLE,
        quantity: tc.qty,
        holder_kind: tc.holder.kind,
        holder_id: tc.holder.id,
        client_id: CLIENT_A,
        origin_stock_location_id: STOCK_LOC_CLIENT_A,
        checked_out_at: issuedAt,
        checked_in_at: issuedAt,
        checked_out_by: tc.actorUserId ?? null,
        checked_in_by: tc.actorUserId ?? null,
        expected_checkin_at: null,
        checkout_note: `Issued to ${tc.holder.kind}`,
        checkin_note: null,
        source: tc.source,
        state: 'closed',
        acceptance_state: 'not_required',
      });
      expect(result.checkout.checked_out_at).toBe(result.checkout.checked_in_at);
      expect(result.checkout.checked_out_by).toBe(result.checkout.checked_in_by);
      expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(expectedOnHand);

      const movement = h.dbState.stock_movements.at(-1);
      expect(movement).toMatchObject({
        movement_type: 'issue_out',
        service_id: PROD_CONSUMABLE,
        from_location_id: STOCK_LOC_CLIENT_A,
        to_location_id: null,
        quantity: tc.qty,
        source_doc_type: 'checkout',
        source_doc_id: result.checkout.checkout_id,
        performed_by: tc.actorUserId ?? null,
        reason: `Issued to ${tc.holder.kind}`,
      });

      // Exactly one ASSET_CHECKED_OUT event (no ASSET_CHECKED_IN, no ASSET_ASSIGNED, no expectedCheckinAt, no assetId)
      expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      const [call] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
      expect(call).toMatchObject({
        eventType: 'ASSET_CHECKED_OUT',
        idempotencyKey: `asset_checked_out:${result.checkout.checkout_id}`,
        payload: {
          checkoutId: result.checkout.checkout_id,
          itemKind: 'product',
          itemId: PROD_CONSUMABLE,
          clientId: CLIENT_A,
          quantity: tc.qty,
          holderKind: tc.holder.kind,
          holderId: tc.holder.id,
          holderName: tc.expectedName,
          source: tc.source,
          acceptanceState: 'not_required',
          checkedOutAt: issuedAt,
          ...(tc.actorUserId ? { checkedOutByUserId: tc.actorUserId } : {}),
          note: `Issued to ${tc.holder.kind}`,
        },
        ctx: {
          tenantId: TENANT,
          occurredAt: issuedAt,
          actor: tc.actorUserId
            ? { actorType: 'USER', actorUserId: tc.actorUserId }
            : { actorType: 'SYSTEM' },
        },
      });
      expect(call.payload).not.toHaveProperty('expectedCheckinAt');
      expect(call.payload).not.toHaveProperty('assetId');
      assertPublishedEventsSchemaValid();
    }
  });

  it('enforces client vs MSP pool ownership and missing_default_company for consumables', async () => {
    for (const wrongHolder of [
      { kind: 'contact' as const, id: CONTACT_B1 },
      { kind: 'location' as const, id: LOCATION_B1 },
      { kind: 'client' as const, id: CLIENT_B },
    ]) {
      await expectCheckoutError(
        checkOut(
          h.knexMock,
          TENANT,
          { kind: 'product', id: PROD_CONSUMABLE },
          wrongHolder,
          { quantity: 1, stockLocationId: STOCK_LOC_CLIENT_A },
        ),
        'holder_client_mismatch',
      );
    }

    // MSP pool allows any client's contact and records tenant default company as client_id
    const mspIssue = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_CONSUMABLE },
      { kind: 'contact', id: CONTACT_B1 },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    expect(mspIssue.checkout).toMatchObject({
      client_id: CLIENT_MSP,
      origin_stock_location_id: STOCK_LOC_MSP,
      state: 'closed',
    });
    expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_MSP)?.quantity_on_hand).toBe(6);

    // Missing default company fails fast for MSP pool
    h.dbState.tenant_companies.length = 0;
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'contact', id: CONTACT_B1 },
        { quantity: 1, stockLocationId: STOCK_LOC_MSP },
      ),
      'missing_default_company',
    );
  });

  it('enforces on-hand, held, and reserved bounds on consumable issue and suppresses events on rollback', async () => {
    const level = stockLevel(PROD_CONSUMABLE, STOCK_LOC_MSP)!;
    level.quantity_on_hand = 5;
    level.held_quantity = 2;
    level.reserved_quantity = 1;

    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'user', id: USER_1 },
        { quantity: 6, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'user', id: USER_1 },
        { quantity: 4, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_CONSUMABLE },
        { kind: 'user', id: USER_1 },
        { quantity: 3, stockLocationId: STOCK_LOC_MSP },
      ),
      'insufficient_stock',
    );

    // Rollback suppresses event publishing and restores stock
    h.publishWorkflowEvent.mockClear();
    await expect(
      withTransaction(h.knexMock, async (trx) => {
        await checkOut(
          trx,
          TENANT,
          { kind: 'product', id: PROD_CONSUMABLE },
          { kind: 'user', id: USER_1 },
          { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
        );
        expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
        throw new Error('abort consumable issue');
      }),
    ).rejects.toThrow('abort consumable issue');
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
    expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_MSP)?.quantity_on_hand).toBe(5);

    // Exact free stock (2) succeeds
    const ok = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_CONSUMABLE },
      { kind: 'user', id: USER_1 },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    expect(ok.checkout.state).toBe('closed');
    expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_MSP)?.quantity_on_hand).toBe(3);
  });

  it('refuses checkIn on closed consumable (checkout_not_open without creating stock_levels) and on malformed open consumable (unsupported_product_role)', async () => {
    const issued = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_CONSUMABLE },
      { kind: 'contact', id: CONTACT_1 },
      { quantity: 2, stockLocationId: STOCK_LOC_CLIENT_A, actorUserId: ACTOR },
    );

    h.publishWorkflowEvent.mockClear();
    const levelsBefore = h.dbState.stock_levels.length;
    const movementsBefore = h.dbState.stock_movements.length;

    // Closed consumable fails fast with checkout_not_open even when pointing at an uninitialized location
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, issued.checkout.checkout_id, {
        stockLocationId: STOCK_LOC_CLIENT_A2,
      }),
      'checkout_not_open',
    );
    expect(h.dbState.stock_levels).toHaveLength(levelsBefore);
    expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_CLIENT_A2)).toBeUndefined();
    expect(h.dbState.stock_movements).toHaveLength(movementsBefore);
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();

    // Manually seeded open consumable row is refused with unsupported_product_role without touching stock
    const malformedId = '99000000-0000-4000-8000-000000000001';
    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: malformedId,
      item_kind: 'product',
      item_id: PROD_CONSUMABLE,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: CLIENT_A,
      origin_stock_location_id: STOCK_LOC_CLIENT_A,
      checked_out_at: '2026-12-11T10:00:00.000Z',
      checked_out_by: ACTOR,
      checked_in_at: null,
      checked_in_by: null,
      expected_checkin_at: null,
      checkout_note: null,
      checkin_note: null,
      source: 'manual',
      state: 'open',
      acceptance_state: 'not_required',
    });

    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, malformedId, { stockLocationId: STOCK_LOC_CLIENT_A2 }),
      'unsupported_product_role',
    );
    expect(h.dbState.stock_levels).toHaveLength(levelsBefore);
    expect(stockLevel(PROD_CONSUMABLE, STOCK_LOC_CLIENT_A2)).toBeUndefined();
    expect(h.dbState.stock_movements).toHaveLength(movementsBefore);
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
  });
});

describe('component product install & removal (F057, F058)', () => {
  const PROD_COMPONENT = '57000000-0000-4000-8000-000000000001';
  const PROD_COMPONENT_SERIALIZED = '57000000-0000-4000-8000-000000000002';
  const PROD_COMPONENT_UNTRACKED = '57000000-0000-4000-8000-000000000003';
  const STOCK_LOC_CLIENT_A = '68000000-0000-4000-8000-000000000001';
  const STOCK_LOC_CLIENT_A2 = '68000000-0000-4000-8000-000000000002';
  const STOCK_LOC_CLIENT_B = '68000000-0000-4000-8000-000000000003';
  const STOCK_LOC_MSP = '68000000-0000-4000-8000-000000000004';
  const STOCK_LOC_MSP_VAN = '68000000-0000-4000-8000-000000000005';
  const STOCK_LOC_INACTIVE = '68000000-0000-4000-8000-000000000006';

  const stockLevel = (serviceId: string, locationId: string) =>
    h.dbState.stock_levels.find((l) => l.service_id === serviceId && l.location_id === locationId);

  beforeEach(() => {
    h.dbState.service_catalog.push(
      { tenant: TENANT, service_id: PROD_COMPONENT, service_name: '16GB DDR5 ECC RAM' },
      { tenant: TENANT, service_id: PROD_COMPONENT_SERIALIZED, service_name: 'Serialized GPU' },
      { tenant: TENANT, service_id: PROD_COMPONENT_UNTRACKED, service_name: 'Untracked Thermal Paste' },
    );
    h.dbState.product_inventory_settings.push(
      { tenant: TENANT, service_id: PROD_COMPONENT, track_stock: true, is_serialized: false, asset_role: 'component' },
      { tenant: TENANT, service_id: PROD_COMPONENT_SERIALIZED, track_stock: true, is_serialized: true, asset_role: 'component' },
      { tenant: TENANT, service_id: PROD_COMPONENT_UNTRACKED, track_stock: false, is_serialized: false, asset_role: 'component' },
    );
    h.dbState.stock_locations.push(
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A, name: 'Acme Server Room Stock', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_A2, name: 'Acme DR Cage Stock', location_type: 'client_site', client_id: CLIENT_A, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_CLIENT_B, name: 'Beta Server Room Stock', location_type: 'client_site', client_id: CLIENT_B, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_MSP, name: 'MSP Parts Warehouse', location_type: 'warehouse', client_id: null, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_MSP_VAN, name: 'MSP Field Van', location_type: 'van', client_id: null, is_active: true },
      { tenant: TENANT, location_id: STOCK_LOC_INACTIVE, name: 'Retired Bin', location_type: 'warehouse', client_id: null, is_active: false },
    );
    h.dbState.stock_levels.push(
      { tenant: TENANT, service_id: PROD_COMPONENT, location_id: STOCK_LOC_CLIENT_A, quantity_on_hand: 10, reserved_quantity: 0, held_quantity: 0 },
      { tenant: TENANT, service_id: PROD_COMPONENT, location_id: STOCK_LOC_MSP, quantity_on_hand: 6, reserved_quantity: 0, held_quantity: 0 },
    );
  });

  it('allows only asset holders, enforces client/MSP ownership and stock bounds, and leaves holder asset columns untouched', async () => {
    // Reject non-asset holder kinds
    for (const nonAssetHolder of [
      { kind: 'contact' as const, id: CONTACT_1 },
      { kind: 'user' as const, id: USER_1 },
      { kind: 'location' as const, id: LOCATION_A1 },
      { kind: 'client' as const, id: CLIENT_A },
    ]) {
      await expectCheckoutError(
        checkOut(
          h.knexMock,
          TENANT,
          { kind: 'product', id: PROD_COMPONENT },
          nonAssetHolder,
          { stockLocationId: STOCK_LOC_CLIENT_A },
        ),
        'invalid_holder_kind',
      );
    }

    // Reject serialized / untracked component products
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT_SERIALIZED },
        { kind: 'asset', id: ASSET_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'serialized_product_not_supported',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT_UNTRACKED },
        { kind: 'asset', id: ASSET_1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'product_not_tracked',
    );

    // Client pool rejects another client's asset and MSP default-company asset
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT },
        { kind: 'asset', id: ASSET_B1 },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT },
        { kind: 'asset', id: ASSET_MSP_DEFAULT },
        { stockLocationId: STOCK_LOC_CLIENT_A },
      ),
      'holder_client_mismatch',
    );

    // MSP pool rejects client assets (A4: asset holder must belong to itemClientId = default company)
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT },
        { kind: 'asset', id: ASSET_1 },
        { stockLocationId: STOCK_LOC_MSP },
      ),
      'holder_client_mismatch',
    );

    // Stock bounds (on-hand, held, reserved)
    const mspLevel = stockLevel(PROD_COMPONENT, STOCK_LOC_MSP)!;
    mspLevel.quantity_on_hand = 5;
    mspLevel.held_quantity = 2;
    mspLevel.reserved_quantity = 1;
    for (const qty of [6, 4, 3]) {
      await expectCheckoutError(
        checkOut(
          h.knexMock,
          TENANT,
          { kind: 'product', id: PROD_COMPONENT },
          { kind: 'asset', id: ASSET_MSP_DEFAULT },
          { quantity: qty, stockLocationId: STOCK_LOC_MSP },
        ),
        'insufficient_stock',
      );
    }

    // Install into same-client asset from client pool leaves holder asset columns & asset_history untouched
    const beforeAsset = { ...assetRow(ASSET_1) };
    h.publishWorkflowEvent.mockClear();
    const installedAt = '2026-12-11T11:00:00.000Z';
    const clientInstall = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_COMPONENT },
      { kind: 'asset', id: ASSET_1 },
      {
        quantity: 4,
        stockLocationId: STOCK_LOC_CLIENT_A,
        actorUserId: ACTOR,
        source: 'manual',
        note: 'Installed 4 DIMMs in ThinkPad X1',
        expectedCheckinAt: '2027-06-01T00:00:00.000Z',
        checkedOutAt: installedAt,
      },
    );

    expect(clientInstall.previousCheckout).toBeNull();
    expect(clientInstall.checkout).toMatchObject({
      item_kind: 'product',
      item_id: PROD_COMPONENT,
      quantity: 4,
      holder_kind: 'asset',
      holder_id: ASSET_1,
      client_id: CLIENT_A,
      origin_stock_location_id: STOCK_LOC_CLIENT_A,
      checked_out_at: installedAt,
      checked_out_by: ACTOR,
      checked_in_at: null,
      checked_in_by: null,
      expected_checkin_at: '2027-06-01T00:00:00.000Z',
      checkout_note: 'Installed 4 DIMMs in ThinkPad X1',
      source: 'manual',
      state: 'open',
      acceptance_state: 'not_required',
    });
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(6);
    expect(assetRow(ASSET_1)).toEqual(beforeAsset);
    expect(h.dbState.asset_history).toHaveLength(0);

    expect(h.dbState.stock_movements.at(-1)).toMatchObject({
      movement_type: 'issue_out',
      service_id: PROD_COMPONENT,
      from_location_id: STOCK_LOC_CLIENT_A,
      to_location_id: null,
      quantity: 4,
      source_doc_type: 'checkout',
      source_doc_id: clientInstall.checkout.checkout_id,
      performed_by: ACTOR,
    });

    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const [outCall] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
    expect(outCall).toMatchObject({
      eventType: 'ASSET_CHECKED_OUT',
      idempotencyKey: `asset_checked_out:${clientInstall.checkout.checkout_id}`,
      payload: {
        checkoutId: clientInstall.checkout.checkout_id,
        itemKind: 'product',
        itemId: PROD_COMPONENT,
        clientId: CLIENT_A,
        quantity: 4,
        holderKind: 'asset',
        holderId: ASSET_1,
        holderName: 'ThinkPad X1',
        expectedCheckinAt: '2027-06-01T00:00:00.000Z',
        source: 'manual',
        acceptanceState: 'not_required',
        checkedOutAt: installedAt,
        checkedOutByUserId: ACTOR,
        note: 'Installed 4 DIMMs in ThinkPad X1',
      },
      ctx: {
        tenantId: TENANT,
        occurredAt: installedAt,
        actor: { actorType: 'USER', actorUserId: ACTOR },
      },
    });
    expect(outCall.payload).not.toHaveProperty('assetId');
    assertPublishedEventsSchemaValid();

    // MSP pool -> default-company asset succeeds (exact free = 2)
    const beforeMspAsset = { ...assetRow(ASSET_MSP_DEFAULT) };
    const mspInstall = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_COMPONENT },
      { kind: 'asset', id: ASSET_MSP_DEFAULT },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    expect(mspInstall.checkout).toMatchObject({
      client_id: CLIENT_MSP,
      holder_kind: 'asset',
      holder_id: ASSET_MSP_DEFAULT,
      origin_stock_location_id: STOCK_LOC_MSP,
      state: 'open',
      quantity: 2,
    });
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_MSP)?.quantity_on_hand).toBe(3);
    expect(assetRow(ASSET_MSP_DEFAULT)).toEqual(beforeMspAsset);

    // Missing default company fails fast for MSP pool
    h.dbState.tenant_companies.length = 0;
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_COMPONENT },
        { kind: 'asset', id: ASSET_MSP_DEFAULT },
        { quantity: 1, stockLocationId: STOCK_LOC_MSP },
      ),
      'missing_default_company',
    );
  });

  it('supports partial and full component removal to origin or compatible stock location, enforces lock order, and tolerates deleted holder asset', async () => {
    const installed = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_COMPONENT },
      { kind: 'asset', id: ASSET_1 },
      {
        quantity: 4,
        stockLocationId: STOCK_LOC_CLIENT_A,
        actorUserId: ACTOR,
        note: 'Installed 4 DIMMs',
        checkedOutAt: '2026-12-11T10:00:00.000Z',
      },
    );
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(6);

    const beforeAsset = { ...assetRow(ASSET_1) };

    // Reject incompatible, inactive, empty, and missing return locations
    for (const badLoc of [STOCK_LOC_MSP, STOCK_LOC_CLIENT_B, STOCK_LOC_INACTIVE, '   ', 'missing-loc']) {
      await expectCheckoutError(
        checkIn(h.knexMock, TENANT, installed.checkout.checkout_id, {
          quantity: 1,
          stockLocationId: badLoc,
        }),
        'invalid_stock_location',
      );
    }

    // Partial removal of 1 unit back to origin (omitted stockLocationId)
    h.lockLog.length = 0;
    h.publishWorkflowEvent.mockClear();
    const partialAt = '2026-12-11T12:00:00.000Z';
    const partial = await checkIn(h.knexMock, TENANT, installed.checkout.checkout_id, {
      quantity: 1,
      actorUserId: ACTOR,
      note: 'Pulled 1 faulty DIMM',
      checkedInAt: partialAt,
    });

    expect(h.lockLog.map((e) => e.table)).toEqual(['stock_levels', 'checkouts']);
    expect(partial.checkout).toMatchObject({
      item_kind: 'product',
      item_id: PROD_COMPONENT,
      quantity: 1,
      holder_kind: 'asset',
      holder_id: ASSET_1,
      client_id: CLIENT_A,
      origin_stock_location_id: STOCK_LOC_CLIENT_A,
      state: 'closed',
      checkin_note: 'Pulled 1 faulty DIMM',
    });
    expect(partial.checkout.checkout_id).not.toBe(installed.checkout.checkout_id);
    expect(partial.remainingCheckout).toMatchObject({
      checkout_id: installed.checkout.checkout_id,
      quantity: 3,
      state: 'open',
      checked_in_at: null,
    });
    expect(partial.locationId).toBe(STOCK_LOC_CLIENT_A);
    expect(partial.previousLocationId).toBe(STOCK_LOC_CLIENT_A);
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(7);
    expect(assetRow(ASSET_1)).toEqual(beforeAsset);
    expect(h.dbState.asset_history).toHaveLength(0);

    expect(h.dbState.stock_movements.at(-1)).toMatchObject({
      movement_type: 'issue_in',
      service_id: PROD_COMPONENT,
      to_location_id: STOCK_LOC_CLIENT_A,
      from_location_id: null,
      quantity: 1,
      source_doc_type: 'checkout',
      source_doc_id: partial.checkout.checkout_id,
      performed_by: ACTOR,
    });

    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const [inCall1] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
    expect(inCall1).toMatchObject({
      eventType: 'ASSET_CHECKED_IN',
      idempotencyKey: `asset_checked_in:${partial.checkout.checkout_id}`,
      payload: {
        checkoutId: partial.checkout.checkout_id,
        itemKind: 'product',
        itemId: PROD_COMPONENT,
        clientId: CLIENT_A,
        quantity: 1,
        holderKind: 'asset',
        holderId: ASSET_1,
        holderName: 'ThinkPad X1',
        source: 'manual',
        acceptanceState: 'not_required',
        checkedInAt: partialAt,
        checkedInByUserId: ACTOR,
        note: 'Pulled 1 faulty DIMM',
        locationId: STOCK_LOC_CLIENT_A,
      },
      ctx: {
        tenantId: TENANT,
        occurredAt: partialAt,
        actor: { actorType: 'USER', actorUserId: ACTOR },
      },
    });
    expect(inCall1.payload).not.toHaveProperty('assetId');
    assertPublishedEventsSchemaValid();

    // Delete the holder asset, then remove remaining 3 units to sibling client stock location
    h.dbState.assets = h.dbState.assets.filter((a) => a.asset_id !== ASSET_1);
    h.lockLog.length = 0;
    h.publishWorkflowEvent.mockClear();
    const fullAt = '2026-12-11T13:00:00.000Z';
    const full = await checkIn(h.knexMock, TENANT, installed.checkout.checkout_id, {
      stockLocationId: STOCK_LOC_CLIENT_A2,
      note: 'Decommissioned server; returned to DR cage',
      checkedInAt: fullAt,
    });

    expect(h.lockLog.map((e) => e.table)).toEqual(['stock_levels', 'checkouts']);
    expect(full.checkout).toMatchObject({
      checkout_id: installed.checkout.checkout_id,
      quantity: 3,
      state: 'closed',
      checkin_note: 'Decommissioned server; returned to DR cage',
    });
    expect(full.remainingCheckout).toBeNull();
    expect(full.locationId).toBe(STOCK_LOC_CLIENT_A2);
    expect(full.previousLocationId).toBe(STOCK_LOC_CLIENT_A);
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A2)?.quantity_on_hand).toBe(3);

    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const [inCall2] = h.publishWorkflowEvent.mock.calls.map(([arg]) => arg);
    expect(inCall2).toMatchObject({
      eventType: 'ASSET_CHECKED_IN',
      idempotencyKey: `asset_checked_in:${full.checkout.checkout_id}`,
      payload: {
        checkoutId: full.checkout.checkout_id,
        itemKind: 'product',
        itemId: PROD_COMPONENT,
        clientId: CLIENT_A,
        quantity: 3,
        holderKind: 'asset',
        holderId: ASSET_1,
        locationId: STOCK_LOC_CLIENT_A2,
        checkedInAt: fullAt,
      },
      ctx: {
        tenantId: TENANT,
        occurredAt: fullAt,
        actor: { actorType: 'SYSTEM' },
      },
    });
    expect(inCall2.payload).not.toHaveProperty('holderName');
    expect(inCall2.payload).not.toHaveProperty('assetId');
    expect(inCall2.payload).not.toHaveProperty('checkedInByUserId');
    assertPublishedEventsSchemaValid();

    // MSP pool component can be returned to another MSP location (Field Van), but not to a client pool
    const mspInstalled = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_COMPONENT },
      { kind: 'asset', id: ASSET_MSP_DEFAULT },
      { quantity: 2, stockLocationId: STOCK_LOC_MSP, actorUserId: ACTOR },
    );
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, mspInstalled.checkout.checkout_id, {
        stockLocationId: STOCK_LOC_CLIENT_A,
      }),
      'invalid_stock_location',
    );
    const mspReturned = await checkIn(h.knexMock, TENANT, mspInstalled.checkout.checkout_id, {
      stockLocationId: STOCK_LOC_MSP_VAN,
      actorUserId: ACTOR,
    });
    expect(mspReturned.checkout.state).toBe('closed');
    expect(mspReturned.locationId).toBe(STOCK_LOC_MSP_VAN);
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_MSP_VAN)?.quantity_on_hand).toBe(2);
  });

  it('suppresses events and rolls back state on component install/removal transaction abort', async () => {
    h.publishWorkflowEvent.mockClear();
    await expect(
      withTransaction(h.knexMock, async (trx) => {
        const res = await checkOut(
          trx,
          TENANT,
          { kind: 'product', id: PROD_COMPONENT },
          { kind: 'asset', id: ASSET_1 },
          { quantity: 3, stockLocationId: STOCK_LOC_CLIENT_A, actorUserId: ACTOR },
        );
        await checkIn(trx, TENANT, res.checkout.checkout_id, {
          quantity: 1,
          stockLocationId: STOCK_LOC_CLIENT_A2,
          actorUserId: ACTOR,
        });
        expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
        throw new Error('abort component tx');
      }),
    ).rejects.toThrow('abort component tx');

    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A)?.quantity_on_hand).toBe(10);
    expect(stockLevel(PROD_COMPONENT, STOCK_LOC_CLIENT_A2)).toBeUndefined();
    expect(h.dbState.checkouts).toHaveLength(0);
    expect(h.dbState.stock_movements).toHaveLength(0);
  });
});

describe('assetCheckoutModel — S23 serialized loaner units (F030)', () => {
  const UNIT_1 = '11111111-1111-4111-8111-111111111101';
  const UNIT_2 = '11111111-1111-4111-8111-111111111102';
  const UNIT_ASSET = '11111111-1111-4111-8111-111111111103';
  const PROD_SERIALIZED = '88888888-8888-4888-8888-888888888801';
  const STOCK_LOC_MSP_1 = '99999999-9999-4999-8999-999999999901';
  const STOCK_LOC_MSP_2 = '99999999-9999-4999-8999-999999999902';
  const STOCK_LOC_INACTIVE = '99999999-9999-4999-8999-999999999903';
  const MSP_CLIENT = 'b0000000-0000-4000-8000-0000000000ff';
  const ASSET_MSP_LOANER = 'f0000000-0000-4000-8000-0000000000aa';
  const SHARED_MAILBOX_CONTACT = 'c0000000-0000-4000-8000-000000000099';

  beforeEach(() => {
    h.resetDb();
    h.dbState.clients.push(
      { tenant: TENANT, client_id: MSP_CLIENT, client_name: 'MSP Own Co' },
      { tenant: TENANT, client_id: CLIENT_A, client_name: 'Acme Corp' },
      { tenant: TENANT, client_id: CLIENT_B, client_name: 'Beta LLC' },
    );
    h.dbState.tenant_companies.push({
      tenant: TENANT,
      client_id: MSP_CLIENT,
      is_default: true,
      deleted_at: null,
    });
    h.dbState.contacts.push(
      {
        tenant: TENANT,
        contact_name_id: CONTACT_1,
        client_id: CLIENT_A,
        full_name: 'Jane Acme',
        contact_kind: 'person',
      },
      {
        tenant: TENANT,
        contact_name_id: CONTACT_B1,
        client_id: CLIENT_B,
        full_name: 'Bob Beta',
        contact_kind: 'person',
      },
      {
        tenant: TENANT,
        contact_name_id: SHARED_MAILBOX_CONTACT,
        client_id: CLIENT_A,
        full_name: 'Support Shared',
        contact_kind: 'shared_mailbox',
      },
    );
    h.dbState.service_catalog.push({
      tenant: TENANT,
      service_id: PROD_SERIALIZED,
      service_name: 'Loaner Laptop',
    });
    h.dbState.stock_locations.push(
      {
        tenant: TENANT,
        location_id: STOCK_LOC_MSP_1,
        name: 'Main Warehouse',
        location_type: 'warehouse',
        client_id: null,
        is_active: true,
      },
      {
        tenant: TENANT,
        location_id: STOCK_LOC_MSP_2,
        name: 'Branch Shelf',
        location_type: 'warehouse',
        client_id: null,
        is_active: true,
      },
      {
        tenant: TENANT,
        location_id: STOCK_LOC_INACTIVE,
        name: 'Closed Bin',
        location_type: 'warehouse',
        client_id: null,
        is_active: false,
      },
    );
    h.dbState.assets.push({
      tenant: TENANT,
      asset_id: ASSET_MSP_LOANER,
      client_id: MSP_CLIENT,
      ownership: 'msp',
      status: 'in_stock',
      location_id: null,
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    });
    h.dbState.asset_statuses.push({
      tenant: TENANT,
      status_id: 'st-1',
      slug: 'in_stock',
      label: 'In Stock',
      kind: 'deployable',
      is_active: true,
      display_order: 1,
    });
    h.dbState.stock_units.push(
      {
        tenant: TENANT,
        unit_id: UNIT_1,
        service_id: PROD_SERIALIZED,
        status: 'in_stock',
        location_id: STOCK_LOC_MSP_1,
        client_id: null,
        asset_id: null,
        loan_due_at: null,
      },
      {
        tenant: TENANT,
        unit_id: UNIT_2,
        service_id: PROD_SERIALIZED,
        status: 'in_stock',
        location_id: STOCK_LOC_MSP_1,
        client_id: null,
        asset_id: null,
        loan_due_at: null,
      },
      {
        tenant: TENANT,
        unit_id: UNIT_ASSET,
        service_id: PROD_SERIALIZED,
        status: 'in_stock',
        location_id: STOCK_LOC_MSP_1,
        client_id: null,
        asset_id: ASSET_MSP_LOANER,
        loan_due_at: null,
      },
    );
  });

  it('loans out and returns a non-asset serialized unit (client + contact), mirroring stock_units and movements', async () => {
    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'product', id: PROD_SERIALIZED },
      { kind: 'contact', id: CONTACT_1 },
      {
        actorUserId: ACTOR,
        source: 'manual',
        expectedCheckinAt: '2027-03-01T00:00:00.000Z',
        stockUnitId: UNIT_1,
        borrowerClientId: CLIENT_A,
      },
    );

    expect(out.checkout).toMatchObject({
      item_kind: 'product',
      item_id: PROD_SERIALIZED,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: MSP_CLIENT,
      origin_stock_location_id: STOCK_LOC_MSP_1,
      expected_checkin_at: '2027-03-01T00:00:00.000Z',
      state: 'open',
    });
    expect(out.stockMovement).toMatchObject({
      movement_type: 'loan_out',
      unit_id: UNIT_1,
      from_location_id: STOCK_LOC_MSP_1,
      source_doc_type: 'loan',
      source_doc_id: out.checkout.checkout_id,
    });
    expect(h.dbState.stock_units.find((u) => u.unit_id === UNIT_1)).toMatchObject({
      status: 'on_loan',
      client_id: CLIENT_A,
      loan_due_at: '2027-03-01T00:00:00.000Z',
      location_id: null,
    });

    // findOpenLoanerCheckoutForUnit resolves via primary loan_out movement link
    const found = await findOpenLoanerCheckoutForUnit(h.knexMock, TENANT, { unit_id: UNIT_1, asset_id: null });
    expect(found?.checkout_id).toBe(out.checkout.checkout_id);

    // updateCheckoutExpectedCheckin updates ledger + mirrors stock_units without adding a movement
    const movesBeforeDueUpdate = h.dbState.stock_movements.length;
    const updated = await updateCheckoutExpectedCheckin(
      h.knexMock,
      TENANT,
      out.checkout.checkout_id,
      '2027-04-15T00:00:00.000Z',
      { actorUserId: ACTOR, stockUnitId: UNIT_1 },
    );
    expect(updated.expected_checkin_at).toBe('2027-04-15T00:00:00.000Z');
    expect(h.dbState.stock_units.find((u) => u.unit_id === UNIT_1)?.loan_due_at).toBe('2027-04-15T00:00:00.000Z');
    expect(h.dbState.stock_movements).toHaveLength(movesBeforeDueUpdate);

    // Inactive return location is rejected
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
        actorUserId: ACTOR,
        stockUnitId: UNIT_1,
        stockLocationId: STOCK_LOC_INACTIVE,
      }),
      'invalid_stock_location',
    );

    // Return into active location closes checkout and restores unit
    h.lockLog.length = 0;
    const returned = await checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
      actorUserId: ACTOR,
      stockUnitId: UNIT_1,
      stockLocationId: STOCK_LOC_MSP_2,
    });
    expect(h.lockLog.map((l) => l.table)).toEqual(['stock_units', 'checkouts']);
    expect(returned.checkout.state).toBe('closed');
    expect(returned.stockMovement).toMatchObject({
      movement_type: 'loan_in',
      unit_id: UNIT_1,
      to_location_id: STOCK_LOC_MSP_2,
      source_doc_type: 'loan',
      source_doc_id: out.checkout.checkout_id,
    });
    expect(h.dbState.stock_units.find((u) => u.unit_id === UNIT_1)).toMatchObject({
      status: 'in_stock',
      location_id: STOCK_LOC_MSP_2,
      client_id: null,
      loan_due_at: null,
    });
  });

  it('rejects mismatched borrower contact, shared mailbox, non-in_stock unit, and closed checkout due-date updates', async () => {
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_SERIALIZED },
        { kind: 'contact', id: CONTACT_B1 },
        { stockUnitId: UNIT_1, borrowerClientId: CLIENT_A },
      ),
      'holder_client_mismatch',
    );

    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_SERIALIZED },
        { kind: 'contact', id: SHARED_MAILBOX_CONTACT },
        { stockUnitId: UNIT_1, borrowerClientId: CLIENT_A },
      ),
      'shared_mailbox_contact',
    );

    h.dbState.stock_units.find((u) => u.unit_id === UNIT_2)!.status = 'allocated';
    await expect(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'product', id: PROD_SERIALIZED },
        { kind: 'client', id: CLIENT_A },
        { stockUnitId: UNIT_2, borrowerClientId: CLIENT_A },
      ),
    ).rejects.toThrow('Unit must be in_stock to loan out (current status: allocated)');

    // Closed checkout cannot update expected_checkin_at
    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: '00000000-0000-4000-8000-00000000c105',
      item_kind: 'product',
      item_id: PROD_SERIALIZED,
      quantity: 1,
      holder_kind: 'client',
      holder_id: CLIENT_A,
      client_id: MSP_CLIENT,
      checked_out_at: '2026-12-01T00:00:00.000Z',
      checked_in_at: '2026-12-05T00:00:00.000Z',
      state: 'closed',
      source: 'manual',
      acceptance_state: 'not_required',
    });
    await expectCheckoutError(
      updateCheckoutExpectedCheckin(h.knexMock, TENANT, '00000000-0000-4000-8000-00000000c105', null),
      'checkout_not_open',
    );
  });

  it('loans out and returns an asset-backed unit and enforces lock order stock_units -> assets -> checkouts', async () => {
    h.lockLog.length = 0;
    const out = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP_LOANER },
      { kind: 'contact', id: CONTACT_1 },
      {
        actorUserId: ACTOR,
        stockUnitId: UNIT_ASSET,
        borrowerClientId: CLIENT_A,
        expectedCheckinAt: '2027-05-01T00:00:00.000Z',
      },
    );
    expect(h.lockLog.map((l) => l.table)).toEqual(['stock_units', 'assets', 'checkouts']);
    expect(out.checkout).toMatchObject({
      item_kind: 'asset',
      item_id: ASSET_MSP_LOANER,
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      client_id: MSP_CLIENT,
      origin_stock_location_id: STOCK_LOC_MSP_1,
    });
    expect(h.dbState.assets.find((a) => a.asset_id === ASSET_MSP_LOANER)).toMatchObject({
      holder_kind: 'contact',
      holder_id: CONTACT_1,
      contact_name_id: CONTACT_1,
    });
    expect(h.dbState.stock_units.find((u) => u.unit_id === UNIT_ASSET)).toMatchObject({
      status: 'on_loan',
      client_id: CLIENT_A,
      loan_due_at: '2027-05-01T00:00:00.000Z',
    });

    h.lockLog.length = 0;
    const returned = await checkIn(h.knexMock, TENANT, out.checkout.checkout_id, {
      actorUserId: ACTOR,
      stockUnitId: UNIT_ASSET,
      stockLocationId: STOCK_LOC_MSP_1,
    });
    expect(h.lockLog.map((l) => l.table)).toEqual(['stock_units', 'assets', 'checkouts']);
    expect(returned.checkout.state).toBe('closed');
    expect(returned.status).toBe('in_stock');
    expect(h.dbState.assets.find((a) => a.asset_id === ASSET_MSP_LOANER)).toMatchObject({
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
      status: 'in_stock',
    });
    expect(h.dbState.stock_units.find((u) => u.unit_id === UNIT_ASSET)).toMatchObject({
      status: 'in_stock',
      location_id: STOCK_LOC_MSP_1,
      client_id: null,
      loan_due_at: null,
    });
  });

  it('resolves open loaner checkout across all 3 precedence rules (movement link, backfill md5, asset fallback)', async () => {
    // Rule 2: backfilled checkout id = md5('stock_units:' || unit_id)
    const backfilledId = backfilledLoanerCheckoutId(UNIT_1);
    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: backfilledId,
      item_kind: 'product',
      item_id: PROD_SERIALIZED,
      quantity: 1,
      holder_kind: 'client',
      holder_id: CLIENT_A,
      client_id: MSP_CLIENT,
      checked_out_at: '2026-11-01T00:00:00.000Z',
      checked_in_at: null,
      state: 'open',
      source: 'system',
      acceptance_state: 'not_required',
    });
    const viaBackfill = await findOpenLoanerCheckoutForUnit(h.knexMock, TENANT, {
      unit_id: UNIT_1,
      asset_id: null,
    });
    expect(viaBackfill?.checkout_id).toBe(backfilledId);

    // Rule 3: asset-backed fallback when neither movement nor backfill matches
    const assetCheckoutId = '00000000-0000-4000-8000-00000000a55e';
    h.dbState.checkouts.push({
      tenant: TENANT,
      checkout_id: assetCheckoutId,
      item_kind: 'asset',
      item_id: ASSET_MSP_LOANER,
      quantity: 1,
      holder_kind: 'client',
      holder_id: CLIENT_A,
      client_id: MSP_CLIENT,
      checked_out_at: '2026-11-05T00:00:00.000Z',
      checked_in_at: null,
      state: 'open',
      source: 'manual',
      acceptance_state: 'not_required',
    });
    const viaAsset = await findOpenLoanerCheckoutForUnit(h.knexMock, TENANT, {
      unit_id: UNIT_ASSET,
      asset_id: ASSET_MSP_LOANER,
    });
    expect(viaAsset?.checkout_id).toBe(assetCheckoutId);
  });
});

describe('recordHistoricalCheckout (F083 / FR-J J5)', () => {
  beforeEach(() => {
    h.resetDb();
    h.dbState.clients.push(
      { tenant: TENANT, client_id: CLIENT_A, client_name: 'Client A' },
      { tenant: TENANT, client_id: CLIENT_B, client_name: 'Client B' },
      { tenant: TENANT, client_id: CLIENT_MSP, client_name: 'MSP Internal' },
    );
    h.dbState.assets.push(
      {
        tenant: TENANT,
        asset_id: ASSET_1,
        client_id: CLIENT_A,
        ownership: 'client',
        status: 'active',
        location_id: LOCATION_A1,
        holder_kind: null,
        holder_id: null,
        contact_name_id: null,
        name: 'Laptop-1',
        asset_tag: 'AST-001',
      },
      {
        tenant: TENANT,
        asset_id: ASSET_2,
        client_id: CLIENT_A,
        ownership: 'client',
        status: 'active',
        location_id: LOCATION_A1,
        holder_kind: 'asset',
        holder_id: ASSET_1,
        contact_name_id: null,
        name: 'Dock-2',
        asset_tag: 'AST-002',
      },
      {
        tenant: TENANT,
        asset_id: ASSET_B1,
        client_id: CLIENT_B,
        ownership: 'client',
        status: 'active',
        location_id: LOCATION_B1,
        holder_kind: null,
        holder_id: null,
        contact_name_id: null,
        name: 'ClientB-Laptop',
        asset_tag: 'AST-B01',
      },
      {
        tenant: TENANT,
        asset_id: ASSET_MSP,
        client_id: CLIENT_MSP,
        ownership: 'msp',
        status: 'active',
        location_id: null,
        holder_kind: null,
        holder_id: null,
        contact_name_id: null,
        name: 'MSP-Loaner',
        asset_tag: 'AST-MSP-1',
      },
    );
    h.dbState.contacts.push(
      { tenant: TENANT, contact_name_id: CONTACT_1, client_id: CLIENT_A, full_name: 'Jane Doe', contact_kind: 'person' },
      { tenant: TENANT, contact_name_id: CONTACT_B1, client_id: CLIENT_B, full_name: 'Bob ClientB', contact_kind: 'person' },
      { tenant: TENANT, contact_name_id: CONTACT_SHARED_A, client_id: CLIENT_A, full_name: 'Support Inbox', contact_kind: 'shared_mailbox' },
    );
    h.dbState.users.push(
      { tenant: TENANT, user_id: USER_1, first_name: 'Active', last_name: 'Tech', username: 'atech', user_type: 'internal', is_inactive: false },
      { tenant: TENANT, user_id: USER_INACTIVE, first_name: 'Former', last_name: 'Tech', username: 'ftech', user_type: 'internal', is_inactive: true },
      { tenant: TENANT, user_id: USER_PORTAL, first_name: 'Portal', last_name: 'User', username: 'puser', user_type: 'portal', is_inactive: false },
    );
    h.dbState.client_locations.push(
      { tenant: TENANT, location_id: LOCATION_A1, client_id: CLIENT_A, location_name: 'HQ Active', is_active: true },
      { tenant: TENANT, location_id: LOCATION_INACTIVE, client_id: CLIENT_A, location_name: 'Old Branch', is_active: false },
      { tenant: TENANT, location_id: LOCATION_B1, client_id: CLIENT_B, location_name: 'Client B Site', is_active: true },
    );
  });

  it('writes closed ledger rows across all 5 holder kinds without mutating open checkouts, assets, asset_history, or publishing live events', async () => {
    // Open a live checkout on ASSET_1 first so we prove closed history coexists cleanly.
    const live = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      {
        actorUserId: ACTOR,
        source: 'manual',
        checkedOutAt: '2026-01-10T09:00:00Z',
        note: 'Current live checkout',
      },
    );
    const assetSnapshotBefore = { ...assetRow(ASSET_1) };
    const historyCountBefore = h.dbState.asset_history.length;
    h.publishWorkflowEvent.mockClear();

    const holders: Array<{ kind: 'contact' | 'user' | 'location' | 'asset' | 'client'; id: string }> = [
      { kind: 'contact', id: CONTACT_1 },
      { kind: 'user', id: USER_INACTIVE }, // inactive licensed MSP user allowed for historical stays
      { kind: 'location', id: LOCATION_INACTIVE }, // inactive client location allowed for historical stays
      { kind: 'asset', id: ASSET_2 }, // ASSET_2 currently points at ASSET_1 — allowed (no live cycle check)
      { kind: 'client', id: CLIENT_A },
    ];

    for (let i = 0; i < holders.length; i += 1) {
      const holder = holders[i];
      const outIso = `2025-0${i + 1}-01T08:00:00.000Z`;
      const inIso = `2025-0${i + 1}-15T17:30:00.000Z`;
      const result = await recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        holder,
        {
          actorUserId: ACTOR,
          source: 'import',
          checkedOutAt: outIso,
          checkedInAt: inIso,
          checkoutNote: `Out note ${holder.kind}`,
          checkinNote: `In note ${holder.kind}`,
        },
      );

      expect(result.checkout).toMatchObject({
        item_kind: 'asset',
        item_id: ASSET_1,
        quantity: 1,
        holder_kind: holder.kind,
        holder_id: holder.id,
        client_id: CLIENT_A,
        checked_out_at: outIso,
        checked_out_by: ACTOR,
        checked_in_at: inIso,
        checked_in_by: ACTOR,
        expected_checkin_at: null,
        checkout_note: `Out note ${holder.kind}`,
        checkin_note: `In note ${holder.kind}`,
        source: 'import',
        state: 'closed',
        acceptance_state: 'not_required',
      });
    }

    // Open checkout untouched, all 5 historical stays recorded
    expect(h.dbState.checkouts).toHaveLength(6);
    const openCheckout = await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_1);
    expect(openCheckout?.checkout_id).toBe(live.checkout.checkout_id);

    // Current asset holder columns, status, location untouched
    expect(assetRow(ASSET_1)).toEqual(assetSnapshotBefore);
    // No live asset_history mutations and ZERO live workflow/webhook events published
    expect(h.dbState.asset_history).toHaveLength(historyCountBefore);
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('allows MSP-owned asset historical stays to cross-client holders while enforcing client ownership, timestamps, and holder invariants', async () => {
    const mspStay = await recordHistoricalCheckout(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'contact', id: CONTACT_B1 },
      {
        actorUserId: ACTOR,
        source: 'import',
        checkedOutAt: '2025-02-01T10:00:00Z',
        checkedInAt: '2025-02-01T10:00:00Z', // equal timestamps allowed
      },
    );
    expect(mspStay.checkout.state).toBe('closed');
    expect(mspStay.checkout.client_id).toBe(CLIENT_MSP);
    expect(mspStay.checkout.holder_id).toBe(CONTACT_B1);

    // Reject inverted timestamps
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        {
          checkedOutAt: '2025-05-10T10:00:00Z',
          checkedInAt: '2025-05-09T10:00:00Z',
        },
      ),
      'invalid_timestamp',
    );

    // Reject invalid/blank timestamps
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        {
          checkedOutAt: 'not-a-date',
          checkedInAt: '2025-05-10T10:00:00Z',
        },
      ),
      'invalid_timestamp',
    );

    // Reject non-asset item kind and quantity != 1
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'license', id: LICENSE_CLIENT },
        { kind: 'contact', id: CONTACT_1 },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'unsupported_item_kind',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        { quantity: 2, checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'invalid_quantity',
    );

    // Reject client-ownership mismatches, shared mailbox, non-MSP user, and self-holder
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_B1 },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'location', id: LOCATION_B1 },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'asset', id: ASSET_B1 },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'client', id: CLIENT_B },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'holder_client_mismatch',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_SHARED_A },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'shared_mailbox_contact',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'user', id: USER_PORTAL },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'non_msp_user',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'asset', id: ASSET_1 },
        { checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'self_holder',
    );
    await expectCheckoutError(
      recordHistoricalCheckout(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_1 },
        { kind: 'contact', id: CONTACT_1 },
        { source: 'bogus' as any, checkedOutAt: '2025-05-01T10:00:00Z', checkedInAt: '2025-05-02T10:00:00Z' },
      ),
      'invalid_source',
    );
  });
});


describe('S24 — requested checkouts, approval, rejection, and separation of duties (F089, F090)', () => {
  it('starts an explicit requested asset checkout holding nothing and emits only CHECKOUT_REQUESTED', async () => {
    const req = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      {
        actorUserId: USER_1,
        requested: true,
        source: 'request',
        note: 'Requested via portal',
      },
    );

    expect(req.checkout).toMatchObject({
      state: 'requested',
      requested_by: USER_1,
      approved_by: null,
      approved_at: null,
      rejection_note: null,
      checked_in_at: null,
      checked_in_by: null,
    });
    expect(assetRow(ASSET_1)).toMatchObject({
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    });
    expect(await getOpenAssetCheckout(h.knexMock, TENANT, ASSET_1)).toBeNull();
    expect(h.dbState.asset_history.at(-1)).toMatchObject({
      asset_id: ASSET_1,
      change_type: 'checkout_requested',
    });
    expect(h.publishWorkflowEvent.mock.calls.map(([c]) => c.eventType)).toEqual(['CHECKOUT_REQUESTED']);
    assertPublishedEventsSchemaValid();
  });

  it('with strict custody on, auto-records MSP-owned self-checkout as requested, refuses self-approval and self-custody, and opens when approved by another user', async () => {
    setStrictCustody(true);
    const req = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_1 },
      { actorUserId: USER_1, note: 'Need loaner laptop' },
    );
    expect(req.checkout.state).toBe('requested');
    expect(req.checkout.requested_by).toBe(USER_1);
    expect(assetRow(ASSET_MSP).holder_id).toBeNull();

    // Missing approver
    await expectCheckoutError(
      approveCheckout(h.knexMock, TENANT, req.checkout.checkout_id, { actorUserId: '' }),
      'approver_required',
    );
    // Requester cannot approve their own request
    await expectCheckoutError(
      approveCheckout(h.knexMock, TENANT, req.checkout.checkout_id, { actorUserId: USER_1 }),
      'self_approval_forbidden',
    );

    // Different user requesting on behalf of USER_1: USER_1 still cannot approve their own held checkout
    const reqForUser1 = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_1 },
      { actorUserId: ACTOR, requested: true, requestedByUserId: ACTOR },
    );
    await expectCheckoutError(
      approveCheckout(h.knexMock, TENANT, reqForUser1.checkout.checkout_id, { actorUserId: USER_1 }),
      'self_custody_forbidden',
    );

    // Manager (ACTOR) approves USER_1's request
    h.publishWorkflowEvent.mockClear();
    const approved = await approveCheckout(h.knexMock, TENANT, req.checkout.checkout_id, {
      actorUserId: ACTOR,
      note: 'Approved for field work',
    });
    expect(approved.checkout).toMatchObject({
      checkout_id: req.checkout.checkout_id,
      state: 'open',
      requested_by: USER_1,
      approved_by: ACTOR,
      checked_out_by: ACTOR,
    });
    expect(approved.checkout.approved_at).toBeTruthy();
    expect(assetRow(ASSET_MSP)).toMatchObject({
      holder_kind: 'user',
      holder_id: USER_1,
    });
    expect(h.publishWorkflowEvent.mock.calls.map(([c]) => c.eventType)).toEqual([
      'CHECKOUT_APPROVED',
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
    ]);
    assertPublishedEventsSchemaValid();

    // Cannot approve an already-open checkout
    await expectCheckoutError(
      approveCheckout(h.knexMock, TENANT, req.checkout.checkout_id, { actorUserId: ACTOR }),
      'checkout_not_requested',
    );
  });

  it('enforces separation of duties on approve and mark-accepted regardless of strict custody', async () => {
    const heldByUser1 = { holder_kind: 'user' as const, holder_id: USER_1, requested_by: ACTOR };

    expect(() => assertActorCanMarkCheckoutAccepted(heldByUser1, USER_1)).toThrow(AssetCheckoutError);
    expect(() => assertActorCanMarkCheckoutAccepted(heldByUser1, ACTOR)).not.toThrow();

    expect(() => assertActorCanApproveCheckout(heldByUser1, USER_1)).toThrow(AssetCheckoutError);
    expect(() => assertActorCanApproveCheckout(heldByUser1, ACTOR)).toThrow(AssetCheckoutError);
    expect(() => assertActorCanApproveCheckout(heldByUser1, USER_NO_NAME)).not.toThrow();
  });

  it('with strict custody off (default), MSP-owned self-checkout opens and the holder can check in and transfer what they hold', async () => {
    const own = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_1 },
      { actorUserId: USER_1 },
    );
    expect(own.checkout.state).toBe('open');
    expect(assetRow(ASSET_MSP).holder_id).toBe(USER_1);

    const transferred = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_NO_NAME },
      { actorUserId: USER_1, transfer: true },
    );
    expect(transferred.previousCheckout?.checkout_id).toBe(own.checkout.checkout_id);
    expect(transferred.checkout.state).toBe('open');

    const again = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'user', id: USER_1 },
      { actorUserId: USER_1 },
    );
    const checkedIn = await checkIn(h.knexMock, TENANT, again.checkout.checkout_id, { actorUserId: USER_1 });
    expect(checkedIn.checkout.state).toBe('closed');
  });

  it('with strict custody on, refuses holder check-in and transfer; a check-in request lets another user close it and is cleared on close', async () => {
    // Open the MSP-owned checkout to USER_1 on someone else's say-so (no self-request).
    const open = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_1 },
      { actorUserId: ACTOR },
    );
    expect(open.checkout.state).toBe('open');
    setStrictCustody(true);

    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: USER_1 }),
      'self_custody_forbidden',
    );
    await expectCheckoutError(
      checkOut(
        h.knexMock,
        TENANT,
        { kind: 'asset', id: ASSET_MSP },
        { kind: 'user', id: USER_NO_NAME },
        { actorUserId: USER_1, transfer: true },
      ),
      'self_custody_forbidden',
    );

    // Only the holder can request; others are refused.
    await expectCheckoutError(
      requestCheckin(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: ACTOR }),
      'checkin_request_forbidden',
    );

    h.publishWorkflowEvent.mockClear();
    const requested = await requestCheckin(h.knexMock, TENANT, open.checkout.checkout_id, {
      actorUserId: USER_1,
      requestedAt: '2026-12-12T10:00:00.000Z',
    });
    expect(requested.alreadyRequested).toBe(false);
    expect(requested.checkout).toMatchObject({
      state: 'open',
      checkin_requested_by: USER_1,
      checkin_requested_at: '2026-12-12T10:00:00.000Z',
    });
    expect(h.dbState.asset_history.at(-1)).toMatchObject({
      asset_id: ASSET_MSP,
      change_type: 'checkin_requested',
    });
    expect(h.publishWorkflowEvent.mock.calls.map(([c]) => c.eventType)).toEqual(['CHECKOUT_CHECKIN_REQUESTED']);
    expect(h.publishWorkflowEvent.mock.calls[0][0].payload).toMatchObject({
      checkoutId: open.checkout.checkout_id,
      checkinRequestedByUserId: USER_1,
    });
    assertPublishedEventsSchemaValid();

    // Idempotent: a repeat keeps the first request and publishes nothing.
    h.publishWorkflowEvent.mockClear();
    const repeat = await requestCheckin(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: USER_1 });
    expect(repeat.alreadyRequested).toBe(true);
    expect(repeat.checkout.checkin_requested_at).toBe('2026-12-12T10:00:00.000Z');
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();

    // The holder still cannot complete their own requested check-in, even with approve permission.
    grantCheckoutApprove(USER_1);
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: USER_1 }),
      'self_custody_forbidden',
    );

    // A non-approver cannot close a pending request; a distinct approver can, and the request is cleared.
    await expectCheckoutError(
      checkIn(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: ACTOR }),
      'checkin_approver_required',
    );
    expect(h.dbState.checkouts.find((c) => c.checkout_id === open.checkout.checkout_id)).toMatchObject({
      state: 'open',
      checkin_requested_by: USER_1,
    });
    grantCheckoutApprove(ACTOR);
    const closed = await checkIn(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: ACTOR });
    expect(closed.checkout).toMatchObject({
      state: 'closed',
      checkin_requested_by: null,
      checkin_requested_at: null,
    });

    await expectCheckoutError(
      requestCheckin(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: USER_1 }),
      'checkout_not_open',
    );
    await expectCheckoutError(
      requestCheckin(h.knexMock, TENANT, 'missing-checkout', { actorUserId: USER_1 }),
      'checkout_not_found',
    );
  });

  it('clears a check-in request when another user transfers the checkout away', async () => {
    const open = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_1 },
      { actorUserId: ACTOR },
    );
    setStrictCustody(true);
    await requestCheckin(h.knexMock, TENANT, open.checkout.checkout_id, { actorUserId: USER_1 });
    grantCheckoutApprove(ACTOR);

    const transferred = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_MSP },
      { kind: 'user', id: USER_NO_NAME },
      { actorUserId: ACTOR, transfer: true },
    );
    expect(transferred.previousCheckout).toMatchObject({
      checkout_id: open.checkout.checkout_id,
      state: 'closed',
      checkin_requested_by: null,
      checkin_requested_at: null,
    });
    expect(transferred.checkout.checkin_requested_by).toBeNull();
  });

  it('rejects requested checkout with note, sets checked_in_at, and emits CHECKOUT_REJECTED', async () => {
    const req = await checkOut(
      h.knexMock,
      TENANT,
      { kind: 'asset', id: ASSET_1 },
      { kind: 'contact', id: CONTACT_1 },
      { actorUserId: USER_1, requested: true },
    );

    h.publishWorkflowEvent.mockClear();
    const rejected = await rejectCheckout(h.knexMock, TENANT, req.checkout.checkout_id, {
      actorUserId: ACTOR,
      note: 'Duplicate request',
    });

    expect(rejected.checkout).toMatchObject({
      checkout_id: req.checkout.checkout_id,
      state: 'rejected',
      rejection_note: 'Duplicate request',
      checked_in_by: ACTOR,
    });
    expect(rejected.checkout.checked_in_at).toBeTruthy();
    expect(assetRow(ASSET_1).holder_id).toBeNull();
    expect(h.dbState.asset_history.at(-1)).toMatchObject({
      asset_id: ASSET_1,
      change_type: 'checkout_rejected',
    });
    expect(h.publishWorkflowEvent.mock.calls.map(([c]) => c.eventType)).toEqual(['CHECKOUT_REJECTED']);
    assertPublishedEventsSchemaValid();

    await expectCheckoutError(
      rejectCheckout(h.knexMock, TENANT, req.checkout.checkout_id, { actorUserId: ACTOR }),
      'checkout_not_requested',
    );
  });
});
