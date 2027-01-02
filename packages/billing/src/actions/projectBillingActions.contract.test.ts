import { beforeEach, describe, expect, it, vi } from 'vitest';

const IDS = {
  tenant: '10000000-0000-4000-8000-000000000001',
  user: '10000000-0000-4000-8000-000000000002',
  project: '10000000-0000-4000-8000-000000000003',
  client: '10000000-0000-4000-8000-000000000004',
  config: '10000000-0000-4000-8000-000000000005',
  entry1: '10000000-0000-4000-8000-000000000006',
  entry2: '10000000-0000-4000-8000-000000000007',
  phase: '10000000-0000-4000-8000-000000000008',
  invoice: '10000000-0000-4000-8000-000000000009',
};

const state = vi.hoisted(() => ({
  tenant: '10000000-0000-4000-8000-000000000001',
  user: { user_id: '10000000-0000-4000-8000-000000000002' },
  permissions: new Map<string, boolean>(),
  project: {
    project_id: '10000000-0000-4000-8000-000000000003',
    client_id: '10000000-0000-4000-8000-000000000004',
  },
  clientCurrency: 'USD' as string | null,
  contractCurrencies: [] as string[],
  config: null as any,
  entries: [] as any[],
  transitionFailure: false,
  configUpdateFailure: false,
  publishedEvents: [] as any[],
  capUsageResets: [] as string[],
  generatedInvoiceResult: {
    invoice_id: '10000000-0000-4000-8000-000000000009',
    warnings: [] as string[],
  } as any,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) => (
    action(state.user, { tenant: state.tenant }, ...args)
  ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => (
    state.permissions.get(`${resource}:${action}`) ?? false
  )),
}));

vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  authorizeProjectRecordAccess: vi.fn(async (_trx: unknown, _tenant: string, _user: unknown, projectId: string) => {
    if (!state.project || state.project.project_id !== projectId) {
      throw new Error('Permission denied: Cannot access project');
    }
    return state.project;
  }),
  createProjectReadAuthorizer: vi.fn(async () => async () => true),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: { eventType: string; payload: Record<string, unknown>; ctx: { tenantId: string } }) => {
    // publishWorkflowEvent stamps tenantId from ctx; mirror that so assertions see the wire payload.
    state.publishedEvents.push({
      eventType: event.eventType,
      payload: { tenantId: event.ctx.tenantId, ...event.payload },
    });
  }),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('./invoiceGeneration', () => ({
  generateProjectInvoice: vi.fn(async () => state.generatedInvoiceResult),
}));

vi.mock('@alga-psa/db', () => {
  function queryFor(table: string) {
    let whereValues: Record<string, unknown> = {};
    const query: Record<string, any> = {};
    for (const method of [
      'select',
      'whereNotNull',
      'whereIn',
      'andWhere',
      'orWhere',
      'whereNull',
      'max',
      'orderBy',
    ]) {
      query[method] = vi.fn(() => query);
    }
    query.where = vi.fn((condition: unknown) => {
      if (typeof condition === 'function') condition(query);
      else if (condition && typeof condition === 'object') whereValues = { ...whereValues, ...condition };
      return query;
    });
    query.first = vi.fn(async () => {
      if (table === 'projects') return state.project;
      if (table === 'clients') return { default_currency_code: state.clientCurrency };
      if (table === 'default_billing_settings') return { default_currency_code: 'USD' };
      if (table === 'project_phases') {
        return whereValues.phase_id === IDS.phase
          ? { phase_id: IDS.phase, project_id: IDS.project, phase_name: 'Delivery' }
          : undefined;
      }
      if (table === 'project_billing_schedule_entries') {
        const max = state.entries.reduce((value, entry) => Math.max(value, entry.display_order), -1);
        return { max_order: max };
      }
      if (table === 'invoices') return { invoice_number: 'INV-100' };
      return undefined;
    });
    query.distinct = vi.fn(async () => (
      state.contractCurrencies.map((currency_code) => ({ currency_code }))
    ));
    return query;
  }

  return {
    createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: state.tenant })),
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: unknown) => unknown) => {
      const configBefore = state.config ? { ...state.config } : null;
      const entriesBefore = state.entries.map((entry) => ({ ...entry }));
      try {
        return await callback({});
      } catch (error) {
        state.config = configBefore;
        state.entries = entriesBefore;
        throw error;
      }
    }),
    tenantDb: vi.fn(() => ({
      table: vi.fn((table: string) => queryFor(table)),
      tenantJoin: vi.fn(),
    })),
  };
});

vi.mock('../models/projectBillingConfig', () => ({
  default: {
    getById: vi.fn(async (configId: string) => (
      state.config?.config_id === configId ? state.config : null
    )),
    getByProject: vi.fn(async (projectId: string) => (
      state.config?.project_id === projectId ? state.config : null
    )),
    insert: vi.fn(async (input: any) => {
      if (state.config?.project_id === input.project_id) {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint project_billing_configs_tenant_project_unique'),
          { code: '23505' },
        );
      }
      state.config = {
        tenant: state.tenant,
        config_id: IDS.config,
        total_price: null,
        contract_id: null,
        cap_amount: null,
        cap_behavior: null,
        cap_notify_thresholds: [75, 90, 100],
        deposit_treatment: 'credit',
        is_taxable: true,
        tax_region: null,
        created_at: '2026-07-15T00:00:00.000Z',
        updated_at: '2026-07-15T00:00:00.000Z',
        ...input,
      };
      return state.config;
    }),
    update: vi.fn(async (configId: string, updates: any) => {
      if (state.configUpdateFailure) throw new Error('Config update failed');
      if (state.config?.config_id !== configId) return null;
      state.config = { ...state.config, ...updates };
      return state.config;
    }),
    delete: vi.fn(async (configId: string) => {
      if (state.config?.config_id !== configId) return false;
      state.config = null;
      return true;
    }),
    getRollupByProject: vi.fn(),
  },
}));

vi.mock('../models/projectBillingCapUsage', () => ({
  default: {
    getByConfig: vi.fn(async () => null),
    reset: vi.fn(async (configId: string) => { state.capUsageResets.push(configId); }),
  },
}));

vi.mock('../models/projectPhaseRateOverride', () => ({
  default: {
    listByProject: vi.fn(async () => []),
    getById: vi.fn(async () => null),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('../models/projectBillingScheduleEntry', () => ({
  default: {
    getById: vi.fn(async (entryId: string) => (
      state.entries.find((entry) => entry.schedule_entry_id === entryId) ?? null
    )),
    listByConfig: vi.fn(async (configId: string) => (
      state.entries
        .filter((entry) => entry.config_id === configId)
        .sort((left, right) => left.display_order - right.display_order)
    )),
    insert: vi.fn(async (input: any) => {
      const entry = makeEntry({
        ...input,
        schedule_entry_id: state.entries.length === 0 ? IDS.entry1 : IDS.entry2,
      });
      state.entries.push(entry);
      return entry;
    }),
    update: vi.fn(async (entryId: string, updates: any) => {
      const index = state.entries.findIndex((entry) => entry.schedule_entry_id === entryId);
      if (index < 0) return null;
      state.entries[index] = { ...state.entries[index], ...updates };
      return state.entries[index];
    }),
    delete: vi.fn(async (entryId: string) => {
      const index = state.entries.findIndex((entry) => entry.schedule_entry_id === entryId);
      if (index < 0) return false;
      state.entries.splice(index, 1);
      return true;
    }),
    transitionStatus: vi.fn(async (entryId: string, from: string, to: string, extra: any) => {
      if (state.transitionFailure) return null;
      const index = state.entries.findIndex((entry) => (
        entry.schedule_entry_id === entryId && entry.status === from
      ));
      if (index < 0) return null;
      state.entries[index] = { ...state.entries[index], ...extra, status: to };
      return state.entries[index];
    }),
    listReadyQueue: vi.fn(async () => []),
  },
}));

import {
  createProjectBillingConfig,
  deleteProjectBillingConfig,
  updateProjectBillingConfig,
} from './projectBillingConfigActions';
import {
  approveAndInvoiceNow,
  approveScheduleEntry,
  cancelScheduleEntry,
  createScheduleEntry,
  deleteScheduleEntry,
  holdScheduleEntry,
  markEntryReady,
  releaseScheduleEntryHold,
  unapproveScheduleEntry,
  updateScheduleEntry,
} from './projectBillingScheduleActions';

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    tenant: IDS.tenant,
    config_id: IDS.config,
    project_id: IDS.project,
    billing_model: 'fixed_price',
    total_price: 10_000,
    currency: 'USD',
    invoice_mode: 'standalone',
    contract_id: null,
    cap_amount: null,
    cap_behavior: null,
    cap_notify_thresholds: [75, 90, 100],
    deposit_treatment: 'credit',
    is_taxable: true,
    tax_region: null,
    created_at: '2026-07-15T00:00:00.000Z',
    updated_at: '2026-07-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    tenant: IDS.tenant,
    schedule_entry_id: IDS.entry1,
    config_id: IDS.config,
    entry_type: 'milestone',
    description: 'Discovery complete',
    amount: 5_000,
    percentage: null,
    frozen_amount: null,
    trigger_type: 'manual',
    phase_id: null,
    trigger_date: null,
    status: 'pending',
    requires_payment_before_work: false,
    invoice_id: null,
    invoice_charge_id: null,
    ready_at: null,
    hold_reason: null,
    held_at: null,
    held_by: null,
    approved_at: null,
    approved_by: null,
    invoiced_at: null,
    display_order: 0,
    created_at: '2026-07-15T00:00:00.000Z',
    updated_at: '2026-07-15T00:00:00.000Z',
    ...overrides,
  };
}

function allowBillingMutations() {
  state.permissions.set('invoice:create', true);
}

function returnedErrorMessage(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const candidate = result as { actionError?: unknown; permissionError?: unknown };
  if (typeof candidate.actionError === 'string') return candidate.actionError;
  if (typeof candidate.permissionError === 'string') return candidate.permissionError;
  return null;
}

beforeEach(() => {
  state.permissions = new Map([
    ['billing:read', true],
    ['invoice:create', true],
    ['invoice:generate', false],
  ]);
  state.project = { project_id: IDS.project, client_id: IDS.client };
  state.clientCurrency = 'USD';
  state.contractCurrencies = [];
  state.config = null;
  state.entries = [];
  state.transitionFailure = false;
  state.configUpdateFailure = false;
  state.publishedEvents = [];
  state.capUsageResets = [];
  state.generatedInvoiceResult = {
    invoice_id: IDS.invoice,
    warnings: [],
  };
  vi.clearAllMocks();
});

describe('project billing config action contract', () => {
  it('T002: creates a config with normalized client currency and rejects a second config', async () => {
    const created = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'fixed_price',
      total_price: 10_000,
      currency: 'usd',
      invoice_mode: 'standalone',
    });

    expect(created).toMatchObject({
      project_id: IDS.project,
      billing_model: 'fixed_price',
      total_price: 10_000,
      currency: 'USD',
    });
    const duplicate = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'fixed_price',
      total_price: 20_000,
      invoice_mode: 'recurring',
    });
    expect(returnedErrorMessage(duplicate)).toMatch(/conflicting project billing record/i);
  });

  it('T002: rejects a currency that differs from the client billing currency', async () => {
    state.clientCurrency = 'EUR';
    const result = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'fixed_price',
      total_price: 10_000,
      currency: 'USD',
      invoice_mode: 'standalone',
    });
    expect(returnedErrorMessage(result)).toContain("must match the client's billing currency (EUR)");
  });

  // Reported from production: a client billing CHF kept getting new projects
  // pinned to the USD of a legacy active contract, and nothing read as stale
  // because the stored currency matched what the resolver kept returning.
  it('T002: pins a new config to the client currency, not an active contract currency', async () => {
    state.clientCurrency = 'CHF';
    state.contractCurrencies = ['USD'];

    const created = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'time_and_materials',
      invoice_mode: 'standalone',
    });

    expect(created).toMatchObject({ currency: 'CHF' });
  });

  it('T002: infers the contract currency when the client has none', async () => {
    state.clientCurrency = null;
    state.contractCurrencies = ['GBP'];

    const created = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'time_and_materials',
      invoice_mode: 'standalone',
    });

    expect(created).toMatchObject({ currency: 'GBP' });
  });

  // The invoice run tells the biller to set the project to the currency the
  // invoice bills in and re-enter the cap. For a CHF client invoiced through a
  // legacy USD contract that is USD, and the save has to accept it — otherwise
  // the cap it names is dormant with nowhere to go.
  it('T002: accepts a currency this client is invoiced in through a contract', async () => {
    state.clientCurrency = 'CHF';
    state.contractCurrencies = ['USD'];

    const created = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'time_and_materials',
      currency: 'usd',
      invoice_mode: 'standalone',
    });

    expect(created).toMatchObject({ currency: 'USD' });
  });

  it('T002: still rejects a currency this client is never billed in', async () => {
    state.clientCurrency = 'CHF';
    state.contractCurrencies = ['USD'];

    const result = await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'time_and_materials',
      currency: 'EUR',
      invoice_mode: 'standalone',
    });

    expect(returnedErrorMessage(result)).toContain(
      'must be one of the currencies this client is billed in (CHF, USD)',
    );
  });

  it('T002: re-pins a stranded cap to the contract currency on update', async () => {
    state.clientCurrency = 'CHF';
    state.contractCurrencies = ['USD'];
    state.config = makeConfig({
      billing_model: 'time_and_materials',
      total_price: null,
      currency: 'CHF',
      cap_amount: 50_000,
      cap_behavior: 'hard_cap',
    });

    await expect(updateProjectBillingConfig(IDS.config, {
      currency: 'USD',
      cap_amount: 60_000,
    })).resolves.toMatchObject({ currency: 'USD', cap_amount: 60_000 });
    // Usage counted in CHF says nothing about a USD cap.
    expect(state.capUsageResets).toEqual([IDS.config]);
  });

  it('T002: keeps cap usage when the currency does not change', async () => {
    state.clientCurrency = 'CHF';
    state.config = makeConfig({
      billing_model: 'time_and_materials',
      total_price: null,
      currency: 'CHF',
      cap_amount: 50_000,
      cap_behavior: 'hard_cap',
    });

    await updateProjectBillingConfig(IDS.config, { currency: 'chf', cap_amount: 60_000 });

    expect(state.capUsageResets).toEqual([]);
  });

  it('T003: allows billing-model changes before invoicing and rejects them afterward', async () => {
    state.config = makeConfig();
    await expect(updateProjectBillingConfig(IDS.config, {
      billing_model: 'time_and_materials',
    })).resolves.toMatchObject({ billing_model: 'time_and_materials' });

    state.config = makeConfig();
    state.entries = [makeEntry({ status: 'invoiced' })];
    const result = await updateProjectBillingConfig(IDS.config, {
      billing_model: 'time_and_materials',
    });
    expect(returnedErrorMessage(result)).toBe('Billing model cannot be changed after a schedule entry has been invoiced');
  });

  it('T003: revalidates schedule allocation after total_price edits and returns a warning', async () => {
    state.config = makeConfig();
    state.entries = [makeEntry({ amount: 9_000 })];

    const updated = await updateProjectBillingConfig(IDS.config, { total_price: 12_000 });
    expect(updated).toMatchObject({
      total_price: 12_000,
      allocation_warning: 'Schedule allocation differs from total price by 3000 cents.',
    });
  });

  it('T003: preserves frozen amounts and rejects a total below the locked sum', async () => {
    state.config = makeConfig();
    state.entries = [
      makeEntry({ status: 'approved', amount: null, percentage: 50, frozen_amount: 5_000 }),
      makeEntry({ schedule_entry_id: IDS.entry2, amount: null, percentage: 50, display_order: 1 }),
    ];

    const updated = await updateProjectBillingConfig(IDS.config, { total_price: 12_000 });
    expect(updated).toMatchObject({ total_price: 12_000 });
    expect(state.entries[0].frozen_amount).toBe(5_000);

    const rejected = await updateProjectBillingConfig(IDS.config, { total_price: 4_999 });
    expect(returnedErrorMessage(rejected)).toContain('5000 cents already locked');
    expect(state.config.total_price).toBe(12_000);
  });
});

describe('project billing schedule action contract', () => {
  beforeEach(() => {
    state.config = makeConfig();
  });

  it('T004: creates and edits a pending entry while enforcing amount XOR percentage', async () => {
    const created = await createScheduleEntry(IDS.config, {
      entry_type: 'milestone',
      description: 'Kickoff',
      percentage: 25,
      trigger_type: 'manual',
    });
    expect(created.entry).toMatchObject({ status: 'pending', percentage: 25, amount: null });

    const updated = await updateScheduleEntry(created.entry.schedule_entry_id, { amount: 2_500 });
    expect(updated).toMatchObject({ amount: 2_500, percentage: null });

    const invalid = await createScheduleEntry(IDS.config, {
      entry_type: 'milestone',
      description: 'Invalid',
      amount: 1_000,
      percentage: 10,
      trigger_type: 'manual',
    });
    expect(returnedErrorMessage(invalid)).toMatch(/exactly one of amount or percentage is required/i);
  });

  it('T004: snapshots approval dollars and thaws them when approval is removed', async () => {
    state.entries = [makeEntry({
      status: 'ready',
      amount: null,
      percentage: 100,
      frozen_amount: null,
    })];

    const approved = await approveScheduleEntry(IDS.entry1);
    expect(approved.entry).toMatchObject({ status: 'approved', frozen_amount: 10_000 });

    const thawed = await unapproveScheduleEntry(IDS.entry1);
    expect(thawed).toMatchObject({ status: 'ready', frozen_amount: null });
  });

  it('T004: thaws approval when invoice generation returns a structured error', async () => {
    state.entries = [makeEntry({
      status: 'ready',
      amount: 10_000,
      frozen_amount: null,
    })];
    state.generatedInvoiceResult = {
      actionError: 'Nothing to bill',
      errorType: 'validation',
    };

    const result = await approveAndInvoiceNow(IDS.entry1);

    expect(returnedErrorMessage(result)).toBe('Nothing to bill');
    expect(state.entries[0]).toMatchObject({
      status: 'ready',
      approved_by: null,
      approved_at: null,
      frozen_amount: null,
    });
  });

  it('T004: atomically creates an amount add-on and increases the project total', async () => {
    state.entries = [makeEntry({
      status: 'approved',
      amount: 5_000,
      frozen_amount: 5_000,
    })];

    const result = await createScheduleEntry(IDS.config, {
      entry_type: 'milestone',
      description: 'Scope change',
      amount: 2_500,
      trigger_type: 'manual',
      increase_total: true,
    });

    expect(result.config.total_price).toBe(12_500);
    expect(result.entry).toMatchObject({ amount: 2_500 });
    expect(state.entries[0].frozen_amount).toBe(5_000);

    state.config = makeConfig();
    state.entries = [];
    state.configUpdateFailure = true;
    const failed = await createScheduleEntry(IDS.config, {
      entry_type: 'milestone',
      description: 'Rolled back scope change',
      amount: 1_000,
      trigger_type: 'manual',
      increase_total: true,
    });
    expect(returnedErrorMessage(failed)).toBe(
      'Project billing could not complete the request. Please refresh and try again.',
    );
    expect(state.config.total_price).toBe(10_000);
    expect(state.entries).toHaveLength(0);
  });

  it('T004: keeps invoiced entries immutable and undeletable', async () => {
    state.entries = [makeEntry({ status: 'invoiced' })];
    expect(returnedErrorMessage(await updateScheduleEntry(IDS.entry1, { description: 'Changed' })))
      .toBe('Only pending schedule entries can be edited');
    expect(returnedErrorMessage(await deleteScheduleEntry(IDS.entry1)))
      .toBe('Only pending or canceled schedule entries can be deleted');
  });

  it('T006: approves an earlier under-allocated entry with a warning', async () => {
    state.entries = [
      makeEntry({ status: 'ready', amount: 4_000, display_order: 0 }),
      makeEntry({ schedule_entry_id: IDS.entry2, amount: 5_000, display_order: 1 }),
    ];

    const result = await approveScheduleEntry(IDS.entry1);
    expect(result.entry.status).toBe('approved');
    expect(result.allocation_warning).toBe('Schedule is under-allocated by 1000 cents.');
  });

  it('T006: blocks approval when the imbalanced entry is the final unapproved entry', async () => {
    state.entries = [
      makeEntry({ status: 'approved', amount: 4_000, display_order: 0 }),
      makeEntry({ schedule_entry_id: IDS.entry2, status: 'ready', amount: 5_000, display_order: 1 }),
    ];

    expect(returnedErrorMessage(await approveScheduleEntry(IDS.entry2)))
      .toBe('Schedule is under-allocated by 1000 cents.');
    expect(state.entries[1].status).toBe('ready');
  });

  it('T007: supports pending to ready to approved and rejects illegal source states', async () => {
    state.entries = [makeEntry({ amount: 10_000 })];
    await expect(markEntryReady(IDS.entry1)).resolves.toMatchObject({ status: 'ready' });
    await expect(approveScheduleEntry(IDS.entry1)).resolves.toMatchObject({
      entry: expect.objectContaining({ status: 'approved' }),
    });

    state.entries = [makeEntry({ status: 'pending', amount: 10_000 })];
    expect(returnedErrorMessage(await approveScheduleEntry(IDS.entry1)))
      .toBe('Only ready schedule entries can be approved');

    state.entries = [makeEntry({ status: 'invoiced', amount: 10_000 })];
    expect(returnedErrorMessage(await markEntryReady(IDS.entry1)))
      .toBe('Schedule entry must be pending before it can become ready');
  });

  it('T007: optimistic status precondition prevents a double approval', async () => {
    state.entries = [makeEntry({ status: 'ready', amount: 10_000 })];
    state.transitionFailure = true;

    expect(returnedErrorMessage(await approveScheduleEntry(IDS.entry1)))
      .toBe('Schedule entry status changed before it could be approved');
    expect(state.entries[0].status).toBe('ready');
  });

  it('T007: holds a ready entry with audit metadata and releases it back to ready', async () => {
    state.entries = [makeEntry({ status: 'ready', amount: 10_000 })];

    const held = await holdScheduleEntry(IDS.entry1, '  Waiting for customer approval  ');
    expect(held).toMatchObject({
      status: 'held',
      hold_reason: 'Waiting for customer approval',
      held_by: IDS.user,
      held_at: expect.any(String),
    });
    expect(held.ready_at).toBeNull();

    const released = await releaseScheduleEntryHold(IDS.entry1);
    expect(released).toMatchObject({
      status: 'ready',
      hold_reason: null,
      held_at: null,
      held_by: null,
    });
  });

  it('T007: requires a non-empty hold reason and rejects release from a non-held state', async () => {
    state.entries = [makeEntry({ status: 'ready', amount: 10_000 })];

    expect(returnedErrorMessage(await holdScheduleEntry(IDS.entry1, '   '))).toBe('A hold reason is required');
    expect(returnedErrorMessage(await releaseScheduleEntryHold(IDS.entry1)))
      .toBe('Schedule entry must be held before it can become ready');
  });

  it('T010: a deleted phase falls back to a flagged manual trigger that can be marked ready', async () => {
    state.entries = [makeEntry({
      trigger_type: 'phase',
      phase_id: null,
      amount: 10_000,
    })];

    const result = await markEntryReady(IDS.entry1);
    expect(result).toMatchObject({
      status: 'ready',
      trigger_type: 'manual',
      phase_deleted: true,
    });
  });

  it('T026: publishes PROJECT_MILESTONE_READY after a successful ready transition', async () => {
    state.entries = [makeEntry({ amount: 10_000, description: 'Go live' })];

    await markEntryReady(IDS.entry1);

    expect(state.publishedEvents).toEqual([{
      eventType: 'PROJECT_MILESTONE_READY',
      payload: {
        tenantId: IDS.tenant,
        projectId: IDS.project,
        entryId: IDS.entry1,
        description: 'Go live',
        computedAmount: 10_000,
        trigger: 'manual',
      },
    }, {
      eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
      payload: {
        tenantId: IDS.tenant,
        projectId: IDS.project,
        configId: IDS.config,
        entryId: IDS.entry1,
        description: 'Go live',
        status: 'ready',
        previousStatus: 'pending',
        requiresPaymentBeforeWork: false,
        userId: IDS.user,
        changes: undefined,
      },
    }]);
  });
});

describe('project billing action RBAC contract (T027)', () => {
  beforeEach(() => {
    state.permissions = new Map([
      ['invoice:create', false],
      ['invoice:generate', false],
      ['billing:read', true],
    ]);
    state.config = makeConfig();
    state.entries = [makeEntry({ status: 'ready', amount: 10_000 })];
  });

  it('rejects config CRUD without invoice create or generate permission', async () => {
    expect(returnedErrorMessage(await createProjectBillingConfig({
      project_id: IDS.project,
      billing_model: 'fixed_price',
      total_price: 10_000,
      invoice_mode: 'standalone',
    }))).toBe('Permission denied: invoice create or generate required');
    expect(returnedErrorMessage(await updateProjectBillingConfig(IDS.config, { total_price: 11_000 })))
      .toBe('Permission denied: invoice create or generate required');
    expect(returnedErrorMessage(await deleteProjectBillingConfig(IDS.config)))
      .toBe('Permission denied: invoice create or generate required');
  });

  it('rejects approve, hold, cancel, and schedule CRUD without billing mutation permission', async () => {
    expect(returnedErrorMessage(await approveScheduleEntry(IDS.entry1))).toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await holdScheduleEntry(IDS.entry1, 'Needs review'))).toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await releaseScheduleEntryHold(IDS.entry1))).toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await cancelScheduleEntry(IDS.entry1))).toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await createScheduleEntry(IDS.config, {
      entry_type: 'milestone',
      description: 'No permission',
      amount: 100,
      trigger_type: 'manual',
    }))).toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await updateScheduleEntry(IDS.entry1, { description: 'No permission' })))
      .toMatch(/invoice create or generate required/);
    expect(returnedErrorMessage(await deleteScheduleEntry(IDS.entry1))).toMatch(/invoice create or generate required/);
  });
});
