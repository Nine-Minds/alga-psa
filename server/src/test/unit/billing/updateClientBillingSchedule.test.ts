import { describe, expect, it, vi, beforeEach } from 'vitest';

type Call =
  | { table: string; method: 'update'; args: unknown[]; where?: unknown[]; andWhere?: unknown[] }
  | { table: string; method: 'select'; args: unknown[]; where?: unknown[]; andWhere?: unknown[] }
  | { table: string; method: 'insert'; args: unknown[]; where?: unknown[]; andWhere?: unknown[] };

// The shared cadence helpers build queries in several orderings (first()
// .select(), select().first(), or select() awaited directly) and also assemble
// `db.subquery(...)` fragments for whereNotExists(). To cover all of them the
// fake builder is fully chainable (every builder method returns `this`) and
// thenable: awaiting it resolves to the canned response keyed by table + first().
class FakeQuery {
  private readonly calls: Call[];
  private readonly table: string;
  private readonly responses: Record<string, any>;
  private readonly missingTables: Set<string>;
  private whereClauses: unknown[] = [];
  private andWhereClauses: unknown[] = [];
  private isFirst = false;

  constructor(table: string, calls: Call[], responses: Record<string, any>, missingTables?: Iterable<string>) {
    this.table = table;
    this.calls = calls;
    this.responses = responses;
    this.missingTables = new Set(missingTables ?? []);
  }

  where(...args: unknown[]): this {
    this.whereClauses.push(args);
    return this;
  }

  andWhere(...args: unknown[]): this {
    this.andWhereClauses.push(args);
    return this;
  }

  whereIn(): this {
    return this;
  }

  whereNotIn(): this {
    return this;
  }

  whereNull(): this {
    return this;
  }

  whereNotNull(): this {
    return this;
  }

  whereRaw(): this {
    return this;
  }

  andWhereRaw(): this {
    return this;
  }

  orWhere(): this {
    return this;
  }

  leftJoin(): this {
    return this;
  }

  join(_table: string, onFn?: Function): this {
    if (typeof onFn === 'function') {
      const clause = {
        on: () => clause,
        andOn: () => clause,
      };
      onFn.call(clause);
    }
    return this;
  }

  orderBy(): this {
    return this;
  }

  groupBy(): this {
    return this;
  }

  distinct(): this {
    return this;
  }

  modify(fn?: (q: this) => void): this {
    if (typeof fn === 'function') {
      fn(this);
    }
    return this;
  }

  first(..._args: unknown[]): this {
    this.isFirst = true;
    return this;
  }

  select(...args: unknown[]): this {
    this.calls.push({ table: this.table, method: 'select', args, where: this.whereClauses, andWhere: this.andWhereClauses });
    return this;
  }

  whereNotExists(arg?: Function | unknown): this {
    if (typeof arg === 'function') {
      const builder: any = {
        select: () => builder,
        from: () => builder,
        where: () => builder,
        whereRaw: () => builder,
        andWhereRaw: () => builder,
      };
      (arg as Function).call(builder);
    }
    return this;
  }

  whereExists(arg?: Function | unknown): this {
    return this.whereNotExists(arg);
  }

  private resolveResult(): Promise<any> {
    const baseTable = this.table.split(/\s+as\s+/i)[0] ?? this.table;
    if (this.missingTables.has(baseTable)) {
      return Promise.reject(new Error(`relation "${baseTable}" does not exist`));
    }
    const key = `${this.table}:select:${this.isFirst ? 'first' : 'many'}`;
    return Promise.resolve(this.responses[key] ?? (this.isFirst ? undefined : []));
  }

  then(onfulfilled?: ((value: any) => any) | null, onrejected?: ((reason: unknown) => any) | null): Promise<any> {
    return this.resolveResult().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }

  catch(onrejected?: (reason: unknown) => any): Promise<any> {
    return this.resolveResult().catch(onrejected);
  }

  async pluck(_column?: string): Promise<any[]> {
    const result = await this.resolveResult();
    return Array.isArray(result) ? result : [];
  }

  forUpdate(): this {
    return this;
  }

  update(...args: unknown[]): any {
    this.calls.push({ table: this.table, method: 'update', args, where: this.whereClauses, andWhere: this.andWhereClauses });
    return Promise.resolve(1);
  }

  insert(...args: unknown[]): any {
    this.calls.push({ table: this.table, method: 'insert', args, where: this.whereClauses, andWhere: this.andWhereClauses });
    return Promise.resolve(1);
  }

  del(): any {
    return Promise.resolve(1);
  }

  delete(): any {
    return Promise.resolve(1);
  }
}

function makeFakeTransaction(
  responses: Record<string, any>,
  options?: { missingTables?: string[] },
): { trx: any; calls: Call[] } {
  const calls: Call[] = [];
  const trx: any = (table: string) => new FakeQuery(table, calls, responses, options?.missingTables);
  trx.fn = { now: () => 'NOW' };
  trx.raw = (value: string) => value;
  // The shared schedule helpers branch on isKnexTransaction() (commit+rollback
  // present) to reuse the caller's transaction instead of opening a new one.
  trx.commit = async () => {};
  trx.rollback = async () => {};
  return { trx, calls };
}

let currentTrx: any | null = null;

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: async () => [{
      msp: true, client: false,
      permissions: (['billing:update']).map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action, msp: true, client: false };
      }),
    }],
  },
}));
vi.mock('@alga-psa/db', () => ({
  withTransaction: async (_knex: any, fn: any) => {
    if (!currentTrx) throw new Error('No test transaction configured');
    return await fn(currentTrx);
  },
  createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: 'tenant-1' })),
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
  getTenantContext: vi.fn(async () => 'tenant-1'),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          tenant: 'tenant-1',
          user_type: 'internal',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
  getSession: vi.fn(async () => ({ user: { id: 'user-1' } })),
}));

const mockEnsureClientBillingSettingsRow = vi.fn(async () => ({ created: false }));

// The shared schedule helper imports ensureClientBillingSettingsRow directly from
// shared/billingClients/billingSettings (billingCycleAnchorActions only re-exports
// it), so the stub must target that module to keep the heavy settings-row /
// default-contract bootstrap out of this builder-focused unit test.
vi.mock('../../../../../shared/billingClients/billingSettings', async () => {
  const actual = await vi.importActual<any>('../../../../../shared/billingClients/billingSettings');
  return {
    ...actual,
    ensureClientBillingSettingsRow: (...args: any[]) => mockEnsureClientBillingSettingsRow(...args),
  };
});

describe('updateClientBillingSchedule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentTrx = null;
    vi.resetModules();
  });

  it('T052: updates billing schedule settings, regenerates future recurring service periods beyond billed history, and retires non-invoiced client_billing_cycles from the billed boundary', async () => {
    const responses = {
      'clients:select:first': { client_id: 'client-1', billing_cycle: 'monthly' },
      // Client-cadence lines of this client's own contracts: read by the
      // post-change frequency refresh (and by the cadence-change preview).
      'contract_lines as cl:select:many': [],
      'client_billing_cycles as cbc:select:first': { period_end_date: '2026-01-10T00:00:00Z' },
      // Per-contract billed-boundary ledger (no billed rows): a many-select, not first().
      'recurring_service_periods as rsp:select:many': [],
      'client_contracts as cc:select:many': [
        {
          client_contract_line_id: 'line-1',
          start_date: '2025-01-10T00:00:00Z',
          end_date: null,
          contract_line_type: 'Fixed',
          billing_timing: 'arrears',
        },
      ],
      'recurring_service_periods:select:many': [
        {
          record_id: 'rsp-1',
          tenant: 'tenant-1',
          schedule_key: 'schedule:tenant-1:line-1:client:arrears',
          period_key: 'period:2026-01-10:2026-02-10',
          revision: 1,
          obligation_id: 'line-1',
          charge_family: 'fixed',
          cadence_owner: 'client',
          due_position: 'arrears',
          lifecycle_state: 'generated',
          service_period_start: '2026-01-10',
          service_period_end: '2026-02-10',
          invoice_window_start: '2026-02-10',
          invoice_window_end: '2026-03-10',
          activity_window_start: null,
          activity_window_end: null,
          timing_metadata: null,
          provenance_kind: 'generated',
          source_rule_version: 'legacy',
          reason_code: 'initial_materialization',
          source_run_key: 'legacy-run',
          supersedes_record_id: null,
          invoice_id: null,
          invoice_charge_id: null,
          invoice_charge_detail_id: null,
          invoice_linked_at: null,
          created_at: '2025-12-01T00:00:00Z',
          updated_at: '2025-12-01T00:00:00Z',
        },
      ],
    };
    const { trx, calls } = makeFakeTransaction(responses, {
      missingTables: ['client_contract_lines'],
    });
    currentTrx = trx;
    const { updateClientBillingSchedule: updateWithMock } = await import('../../../../../packages/billing/src/actions/billingScheduleActions');

    await updateWithMock({
      clientId: 'client-1',
      billingCycle: 'quarterly',
      anchor: { monthOfYear: 1, dayOfMonth: 10 }
    });

    expect(mockEnsureClientBillingSettingsRow).toHaveBeenCalled();

    const clientUpdate = calls.find(c => c.method === 'update' && c.table === 'clients') as any;
    expect(clientUpdate).toBeTruthy();
    expect(clientUpdate.args[0]).toMatchObject({ billing_cycle: 'quarterly' });

    const settingsUpdate = calls.find(c => c.method === 'update' && c.table === 'client_billing_settings') as any;
    expect(settingsUpdate).toBeTruthy();
    expect(settingsUpdate.args[0]).toMatchObject({
      billing_cycle_anchor_day_of_month: 10,
      billing_cycle_anchor_month_of_year: 1,
    });

    const supersedeUpdate = calls.find(
      c => c.method === 'update' && c.table === 'recurring_service_periods',
    ) as any;
    expect(supersedeUpdate).toBeTruthy();
    expect(supersedeUpdate.args[0]).toMatchObject({ lifecycle_state: 'superseded' });

    const regeneratedInsert = calls.find(
      c => c.method === 'insert' && c.table === 'recurring_service_periods',
    ) as any;
    expect(regeneratedInsert).toBeTruthy();
    const insertedRows = regeneratedInsert.args[0];
    expect(Array.isArray(insertedRows)).toBe(true);
    expect(insertedRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          obligation_id: 'line-1',
          cadence_owner: 'client',
          due_position: 'arrears',
          provenance_kind: 'regenerated',
          reason_code: 'billing_schedule_changed',
          supersedes_record_id: 'rsp-1',
        }),
      ]),
    );
    expect(insertedRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          obligation_id: 'line-1',
          cadence_owner: 'client',
          due_position: 'arrears',
          provenance_kind: 'generated',
          reason_code: 'backfill_materialization',
        }),
      ]),
    );

    // Since 9b88ef86c7 every cadence change also retires non-invoiced
    // client_billing_cycles windows; billed history stays untouched via the
    // last-invoiced cutover boundary.
    const deactivateUpdate = calls.find(
      c => c.method === 'update' && c.table === 'client_billing_cycles',
    ) as any;
    expect(deactivateUpdate).toBeTruthy();
    expect(deactivateUpdate.args[0]).toMatchObject({ is_active: false });
    expect(deactivateUpdate.where).toContainEqual([{ client_id: 'client-1', is_active: true }]);
    expect(deactivateUpdate.andWhere).toContainEqual(['period_start_date', '>=', '2026-01-10T00:00:00Z']);
  });

  it('T053: legitimate client billing schedule management still updates client settings while regenerating recurring service periods', async () => {
    const responses = {
      'clients:select:first': { client_id: 'client-1', billing_cycle: 'monthly' },
      // Client-cadence lines of this client's own contracts: read by the
      // post-change frequency refresh (and by the cadence-change preview).
      'contract_lines as cl:select:many': [],
      'client_billing_cycles as cbc:select:first': null,
      // Per-contract billed-boundary ledger (no billed rows): a many-select, not first().
      'recurring_service_periods as rsp:select:many': [],
      'client_contracts as cc:select:many': [
        {
          client_contract_line_id: 'line-1',
          start_date: '2025-01-01T00:00:00Z',
          end_date: null,
          contract_line_type: 'Fixed',
          billing_timing: 'arrears',
        },
      ],
      'recurring_service_periods:select:many': [],
    };
    const { trx, calls } = makeFakeTransaction(responses, {
      missingTables: ['client_contract_lines'],
    });
    currentTrx = trx;
    const { updateClientBillingSchedule: updateWithMock } = await import('../../../../../packages/billing/src/actions/billingScheduleActions');

    await updateWithMock({
      clientId: 'client-1',
      billingCycle: 'monthly',
      anchor: { dayOfMonth: 10 }
    });

    const clientUpdate = calls.find(c => c.method === 'update' && c.table === 'clients') as any;
    expect(clientUpdate).toBeFalsy();

    const regeneratedInsert = calls.find(
      c => c.method === 'insert' && c.table === 'recurring_service_periods',
    ) as any;
    expect(regeneratedInsert).toBeTruthy();
    expect(regeneratedInsert.args[0][0]).toMatchObject({
      obligation_id: 'line-1',
      cadence_owner: 'client',
      provenance_kind: 'generated',
      reason_code: 'backfill_materialization',
    });

    // No invoiced history: all active non-invoiced windows are retired.
    const deactivateUpdate = calls.find(
      c => c.method === 'update' && c.table === 'client_billing_cycles',
    ) as any;
    expect(deactivateUpdate).toBeTruthy();
    expect(deactivateUpdate.args[0]).toMatchObject({ is_active: false });
    expect(deactivateUpdate.where).toContainEqual([{ client_id: 'client-1', is_active: true }]);
    expect(deactivateUpdate.andWhere).toEqual([]);
  });
});
