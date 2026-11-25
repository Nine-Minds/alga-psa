import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  normalizeClientContract: vi.fn(),
  createTicketWithSideEffects: vi.fn(),
  withTransaction: vi.fn(),
  scheduleRenewalIssuances: vi.fn(async () => []),
  syncRecurringServicePeriods: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  checkAndReactivateExpiredContract: vi.fn(async () => undefined),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: mocks.publishWorkflowEvent,
  publishNonCatalogWorkflowEvent: mocks.publishNonCatalogWorkflowEvent,
}));

vi.mock('@shared/billingClients/contracts', () => ({
  checkAndReactivateExpiredContract: mocks.checkAndReactivateExpiredContract,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  resolveEffectiveTimeZone: mocks.resolveEffectiveTimeZone,
  // The facade scopes each table by tenant; the fake builder's where() merges
  // object criteria, so the recorded update where still carries { tenant, ... }.
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError,
  },
}));

vi.mock('@alga-psa/billing/services/prepaidBlockRenewalService', () => ({
  scheduleRenewalIssuancesForRolledCycle: mocks.scheduleRenewalIssuances,
}));

vi.mock('@alga-psa/billing/services/renewalServicePeriodRemainder', () => ({
  materializeRenewalServicePeriodRemainders: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContract: mocks.syncRecurringServicePeriods,
}));

// Only normalization is faked; the renewal-term date math is the real shared helper, so the
// extension pass is tested against the same rule the renewal draft uses.
vi.mock('@shared/billingClients/clientContracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/billingClients/clientContracts')>();
  return { ...actual, normalizeClientContract: mocks.normalizeClientContract };
});

vi.mock('@shared/services/tickets/createTicketWithSideEffects', () => ({
  createTicketWithSideEffects: mocks.createTicketWithSideEffects,
}));

import { processRenewalQueueHandler, runAutoRenewalExtensionPass } from '@alga-psa/jobs/handlers/processRenewalQueueHandler';

const TENANT = 'b7e7a1f2-0000-4000-8000-000000000001';
const CLIENT_ID = 'b7e7a1f2-0000-4000-8000-0000000000c1';
const CONTRACT_ROW_ID = 'b7e7a1f2-0000-4000-8000-0000000000cc';
const BOARD_ID = 'b7e7a1f2-0000-4000-8000-0000000000b1';
const STATUS_ID = 'b7e7a1f2-0000-4000-8000-0000000000a1';
const PRIORITY_ID = 'b7e7a1f2-0000-4000-8000-0000000000a2';
const EXISTING_TICKET_ID = 'b7e7a1f2-0000-4000-8000-0000000000e1';
const NEW_TICKET_ID = 'b7e7a1f2-0000-4000-8000-0000000000e2';

const todayDateOnly = () => new Date().toISOString().slice(0, 10);
const futureDateOnly = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

interface FakeKnexConfig {
  missingColumns?: Array<[string, string]>;
  candidateRows?: Record<string, unknown>[];
  existingTicket?: { ticket_id: string } | undefined;
  /** Row the auto-renew extension re-reads under its lock (defaults to the candidate row). */
  lockedAssignment?: Record<string, unknown> | null;
  /** A linked renewal draft contract still in draft status, when one exists. */
  liveDraftContract?: { contract_id: string } | undefined;
}

function buildFakeKnex(config: FakeKnexConfig) {
  const updates: { table: string; where: Record<string, unknown>; payload: Record<string, unknown> }[] = [];
  const inserts: { table: string; payload: Record<string, unknown> }[] = [];
  const missing = new Set((config.missingColumns ?? []).map(([t, c]) => `${t}.${c}`));

  const makeBuilder = (table: string) => {
    let whereFilters: Record<string, unknown> = {};
    const builder: any = {
      join: () => builder,
      leftJoin: () => builder,
      where(arg1: unknown, arg2?: unknown) {
        if (typeof arg1 === 'object' && arg1 !== null) {
          Object.assign(whereFilters, arg1);
        } else if (arg2 !== undefined) {
          whereFilters[arg1 as string] = arg2;
        }
        return builder;
      },
      whereRaw: () => builder,
      whereNotNull: () => builder,
      // The extension pass narrows the contract header to the statuses that still mean
      // "live" (active or an already-derived expired), so the stub has to chain whereIn.
      whereIn: () => builder,
      andWhere: () => builder,
      forUpdate: () => builder,
      forShare: () => builder,
      orderBy: () => builder,
      select: async () => {
        if (table === 'client_contracts as cc') return config.candidateRows ?? [];
        throw new Error(`Unexpected select on ${table}`);
      },
      first: async () => {
        if (table === 'tickets') return config.existingTicket;
        if (table === 'client_contracts') {
          return config.lockedAssignment === undefined
            ? (config.candidateRows ?? [])[0]
            : config.lockedAssignment ?? undefined;
        }
        if (table === 'contracts') return whereFilters.status === 'draft' ? config.liveDraftContract : { status: 'active' };
        if (table === 'default_billing_settings') return {};
        throw new Error(`Unexpected first on ${table}`);
      },
      update: async (payload: Record<string, unknown>) => {
        updates.push({ table, where: { ...whereFilters }, payload });
      },
      insert: async (payload: Record<string, unknown>) => {
        inserts.push({ table, payload });
      },
      // The contract scan now builds the query (where().select()) and then awaits
      // the builder directly, so it must be thenable and resolve to the candidate
      // rows rather than relying on select()'s return value.
      then: (resolve: any, reject: any) =>
        Promise.resolve(table === 'client_contracts as cc' ? (config.candidateRows ?? []) : []).then(resolve, reject),
      catch: (reject: any) =>
        Promise.resolve(table === 'client_contracts as cc' ? (config.candidateRows ?? []) : []).catch(reject),
    };
    return builder;
  };

  const knex: any = (table: string) => makeBuilder(table);
  knex.schema = {
    hasColumn: async (table: string, column: string) => !missing.has(`${table}.${column}`),
    hasTable: async (_table: string) => true,
  };
  // The audit row sets app.current_tenant transaction-locally before inserting.
  knex.raw = async () => ({ rows: [] });

  return { knex, updates, inserts };
}

function buildCandidateRow(overrides: Record<string, unknown> = {}) {
  return {
    client_contract_id: CONTRACT_ROW_ID,
    client_id: CLIENT_ID,
    tenant: TENANT,
    client_name: 'Acme Corp',
    contract_name: 'Gold Support',
    is_active: true,
    status: 'pending',
    decision_due_date: null,
    renewal_cycle_start: null,
    renewal_cycle_end: null,
    renewal_cycle_key: null,
    created_ticket_id: null,
    renewal_due_date_action_policy: null,
    use_tenant_renewal_defaults: true,
    tenant_renewal_due_date_action_policy: 'create_ticket',
    tenant_renewal_ticket_board_id: BOARD_ID,
    tenant_renewal_ticket_status_id: STATUS_ID,
    tenant_renewal_ticket_priority: PRIORITY_ID,
    tenant_renewal_ticket_assignee_id: null,
    ...overrides,
  };
}

describe('processRenewalQueueHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEffectiveTimeZone.mockResolvedValue('UTC');
    // By default normalization is a passthrough of the raw row.
    mocks.normalizeClientContract.mockImplementation((row: Record<string, unknown>) => ({ ...row }));
    // withTransaction owns the frame (so after-commit events flush); here it just runs the callback.
    mocks.withTransaction.mockImplementation(async (knex: unknown, fn: (trx: unknown) => Promise<unknown>) => fn(knex));
    mocks.createTicketWithSideEffects.mockResolvedValue({ ticketId: NEW_TICKET_ID, ticketNumber: 'T-1' });
  });

  it('should throw when tenantId is missing without opening a connection', async () => {
    await expect(processRenewalQueueHandler({ tenantId: '' })).rejects.toThrow(
      'Tenant ID is required for renewal queue processing job',
    );
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });

  it('should fail fast with the list of missing renewal schema columns', async () => {
    const { knex } = buildFakeKnex({
      missingColumns: [
        ['client_contracts', 'decision_due_date'],
        ['default_billing_settings', 'renewal_due_date_action_policy'],
      ],
    });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await expect(processRenewalQueueHandler({ tenantId: TENANT })).rejects.toThrow(
      /Renewal schema is not ready\. Missing required columns: client_contracts\.decision_due_date, default_billing_settings\.renewal_due_date_action_policy/,
    );
  });

  it('should complete with an empty scan summary when there are no candidate contracts', async () => {
    const { knex, updates } = buildFakeKnex({ candidateRows: [] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(updates).toHaveLength(0);
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({
        tenantId: TENANT,
        scannedRows: 0,
        eligibleRows: 0,
        upsertedCount: 0,
        createdTicketCount: 0,
      }),
    );
  });

  it('normalizes evergreen cycles using the tenant business date across UTC midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T02:00:00Z'));
    try {
      mocks.resolveEffectiveTimeZone.mockResolvedValue('America/New_York');
      const row = buildCandidateRow({ end_date: null, decision_due_date: '2026-11-30' });
      const { knex } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      expect(mocks.normalizeClientContract).toHaveBeenCalledWith(row, { today: '2026-11-30' });
      expect(mocks.normalizeClientContract.mock.calls.every(([, options]) => options.today === '2026-11-30')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should normalize an unknown status to pending under queue_only policy without creating tickets', async () => {
    const dueDate = futureDateOnly(10);
    const row = buildCandidateRow({
      status: 'mystery-status',
      decision_due_date: dueDate,
      tenant_renewal_due_date_action_policy: 'queue_only',
    });
    mocks.normalizeClientContract.mockImplementation((r: Record<string, unknown>) => ({
      ...r,
      renewal_cycle_key: 'cycle-1',
    }));
    const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(mocks.createTicketWithSideEffects).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ tenant: TENANT, client_contract_id: CONTRACT_ROW_ID });
    expect(updates[0].payload).toMatchObject({
      status: 'pending',
      snoozed_until: null,
      renewal_cycle_key: 'cycle-1',
      renewal_due_date_action_policy: 'queue_only',
    });
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({ eligibleRows: 1, queueOnlyPolicyCount: 1, createdTicketCount: 0 }),
    );
  });

  it.each([
    { status: 'non_renewing', draft: null, cycle: null },
    { status: 'non_renewing', draft: null, cycle: 'previous' },
    { status: 'renewing', draft: 'draft-1', cycle: null },
    { status: 'renewing', draft: 'draft-1', cycle: 'previous' },
    { status: 'pending', draft: 'draft-1', cycle: null },
  ])('maintains cycle metadata without erasing $status or its draft ($cycle)', async ({ status, draft, cycle }) => {
    const row = buildCandidateRow({ status, created_draft_contract_id: draft, renewal_cycle_key: cycle,
      decision_due_date: futureDateOnly(5), tenant_renewal_due_date_action_policy: 'queue_only' });
    mocks.normalizeClientContract.mockImplementation((r) => ({ ...r, renewal_cycle_key: 'fixed-term:2027-12-31' }));
    const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });
    await processRenewalQueueHandler({ tenantId: TENANT });
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).not.toHaveProperty('status');
    expect(updates[0].payload).not.toHaveProperty('created_draft_contract_id');
  });

  it('should skip rows outside the processing horizon', async () => {
    const row = buildCandidateRow({ decision_due_date: futureDateOnly(120) });
    const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT, horizonDays: 90 });

    expect(updates).toHaveLength(0);
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({ scannedRows: 1, eligibleRows: 0 }),
    );
  });

  it('should link an existing ticket via the idempotency key instead of creating a duplicate', async () => {
    const dueDate = todayDateOnly();
    const row = buildCandidateRow({ decision_due_date: dueDate });
    const { knex, updates } = buildFakeKnex({
      candidateRows: [row],
      existingTicket: { ticket_id: EXISTING_TICKET_ID },
    });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    // No new ticket may be created when one already exists for this cycle.
    expect(mocks.createTicketWithSideEffects).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      created_ticket_id: EXISTING_TICKET_ID,
      automation_error: null,
      last_action: 'system_ticket_automation_linked',
    });
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({ duplicateTicketSkipCount: 1, createdTicketCount: 1 }),
    );
  });

  it('should create the renewal ticket through the shared service as a SYSTEM actor with contact mail suppressed', async () => {
    const dueDate = todayDateOnly();
    const row = buildCandidateRow({ decision_due_date: dueDate });
    const { knex, updates } = buildFakeKnex({
      candidateRows: [row],
      existingTicket: undefined,
    });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(mocks.createTicketWithSideEffects).toHaveBeenCalledTimes(1);
    const [, tenantArg, serviceInput] = mocks.createTicketWithSideEffects.mock.calls[0];
    expect(tenantArg).toBe(TENANT);
    expect(serviceInput.actor).toEqual({ type: 'system' });
    expect(serviceInput.notificationSuppression).toEqual({ suppressContactNotifications: true });
    const ticketInput = serviceInput.ticket;
    expect(ticketInput).toMatchObject({
      client_id: CLIENT_ID,
      board_id: BOARD_ID,
      status_id: STATUS_ID,
      priority_id: PRIORITY_ID,
      source: 'renewal_due_date_automation',
      title: `Renewal Decision Due ${dueDate}: Acme Corp / Gold Support`,
    });
    expect(ticketInput.attributes.idempotency_key).toBe(
      `renewal-ticket:${TENANT}:${CONTRACT_ROW_ID}:${dueDate}`,
    );

    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      created_ticket_id: NEW_TICKET_ID,
      automation_error: null,
      last_action: 'system_ticket_automation_linked',
    });
  });

  it('should record an automation error instead of throwing when ticket creation fails', async () => {
    const dueDate = todayDateOnly();
    const row = buildCandidateRow({ decision_due_date: dueDate });
    mocks.createTicketWithSideEffects.mockRejectedValue(new Error('boards are misconfigured'));
    const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Renewal automation ticket creation failed',
      expect.objectContaining({ error: 'boards are misconfigured' }),
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      automation_error: 'boards are misconfigured',
    });
    expect(updates[0].payload.created_ticket_id).toBeUndefined();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({ automationErrorCount: 1, createdTicketCount: 0 }),
    );
  });

  it('should record an automation error when ticket routing defaults are missing', async () => {
    const dueDate = todayDateOnly();
    const row = buildCandidateRow({
      decision_due_date: dueDate,
      tenant_renewal_ticket_board_id: null,
    });
    const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(mocks.createTicketWithSideEffects).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      automation_error: 'Missing renewal ticket routing defaults for create_ticket policy',
    });
  });

  it('should not create a second ticket when the contract already links one for the cycle', async () => {
    const dueDate = todayDateOnly();
    const row = buildCandidateRow({
      decision_due_date: dueDate,
      created_ticket_id: EXISTING_TICKET_ID,
    });
    const { knex } = buildFakeKnex({ candidateRows: [row] });
    mocks.createTenantKnex.mockResolvedValue({ knex });

    await processRenewalQueueHandler({ tenantId: TENANT });

    expect(mocks.createTicketWithSideEffects).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Renewal queue processing completed',
      expect.objectContaining({ createdTicketCount: 0 }),
    );
  });

  describe('auto-renew extension pass', () => {
    const pastDateOnly = (days: number) => futureDateOnly(-days);

    /**
     * A fixed-term assignment on its last day, effective mode auto. normalizeClientContract is
     * mocked as a passthrough here, so the row carries the effective fields the pass reads.
     */
    const buildAutoRenewRow = (overrides: Record<string, unknown> = {}) => buildCandidateRow({
      contract_id: 'b7e7a1f2-0000-4000-8000-0000000000f1',
      start_date: '2026-01-01',
      end_date: todayDateOnly(),
      decision_due_date: pastDateOnly(30),
      effective_renewal_mode: 'auto',
      effective_notice_period_days: 30,
      renewal_term_months: 12,
      ...overrides,
    });

    const extensionUpdate = (updates: { table: string; payload: Record<string, unknown> }[]) =>
      updates.find((update) => update.payload.last_action === 'system_auto_renewal_extension');

    it('extends a two-day fallback term only once on the same business date', async () => {
      const row = buildAutoRenewRow({
        start_date: futureDateOnly(-1), renewal_term_months: null,
      });
      const first = buildFakeKnex({ candidateRows: [row] });
      expect((await runAutoRenewalExtensionPass(first.knex, TENANT, todayDateOnly()))[0].action).toBe('extended');
      const rolled = extensionUpdate(first.updates)!.payload;
      expect(rolled.end_date).toBe(futureDateOnly(2));
      const second = buildFakeKnex({ candidateRows: [{
        ...row, ...rolled, current_term_start_date: rolled.renewal_cycle_start,
      }] });
      expect((await runAutoRenewalExtensionPass(second.knex, TENANT, todayDateOnly()))[0]).toMatchObject({
        action: 'skipped', reason: 'next_term_not_started',
      });
      expect(extensionUpdate(second.updates)).toBeUndefined();
    });

    it('retries a blocked renewal block from the recorded fixed-term start', async () => {
      const row = buildAutoRenewRow({
        end_date: futureDateOnly(30), decision_due_date: futureDateOnly(20),
        renewal_cycle_start: '2026-01-01', current_term_start_date: todayDateOnly(),
      });
      const { knex } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });
      mocks.scheduleRenewalIssuances.mockResolvedValueOnce([{ action: 'skipped_pending_block', contractLineId: 'line' }] as any);
      await processRenewalQueueHandler({ tenantId: TENANT });
      mocks.scheduleRenewalIssuances.mockResolvedValueOnce([{ action: 'scheduled', contractLineId: 'line' }] as any);
      await processRenewalQueueHandler({ tenantId: TENANT });
      expect(mocks.scheduleRenewalIssuances).toHaveBeenCalledTimes(2);
      expect(mocks.scheduleRenewalIssuances).toHaveBeenLastCalledWith(knex, TENANT, expect.objectContaining({ newCycleStart: todayDateOnly() }));
    });

    it('extends a fixed-term auto-renew assignment on the last day of its term, as a system action', async () => {
      const row = buildAutoRenewRow();
      const { knex, updates, inserts } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      const extension = extensionUpdate(updates);
      const expectedEnd = (() => {
        const start = new Date(`${todayDateOnly()}T00:00:00.000Z`);
        start.setUTCDate(start.getUTCDate() + 1);
        const end = new Date(Date.UTC(start.getUTCFullYear() + 1, start.getUTCMonth(), start.getUTCDate()));
        end.setUTCDate(end.getUTCDate() - 1);
        return end.toISOString().slice(0, 10);
      })();
      expect(extension).toBeDefined();
      expect(extension!.payload).toMatchObject({
        end_date: expectedEnd,
        renewal_cycle_end: expectedEnd,
        renewal_cycle_key: `fixed-term:${expectedEnd}`,
        status: 'pending',
        last_action: 'system_auto_renewal_extension',
        last_action_by: null,
        created_ticket_id: null,
        automation_error: null,
      });
      // The contract renewed: block lines with trigger_on_renewal owe a block for the new term,
      // and the new term needs service periods to bill.
      expect(mocks.scheduleRenewalIssuances).toHaveBeenCalledWith(
        expect.anything(),
        TENANT,
        expect.objectContaining({ endDate: expectedEnd }),
      );
      expect(mocks.syncRecurringServicePeriods).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceRunPrefix: 'auto_renewal_extension' }),
      );
      expect(mocks.loggerInfo).toHaveBeenCalledWith(
        'Renewal queue processing completed',
        expect.objectContaining({ autoRenewalExtendedCount: 1 }),
      );
      // The rolled term's own first day, so the NEXT renewal measures one term, not two.
      expect(extension!.payload.renewal_cycle_start).toBe(futureDateOnly(1));
      // A durable record of a change no person made, and the same two events a manual
      // end-date edit publishes.
      const audit = inserts.find((insert) => insert.table === 'audit_logs');
      expect(audit).toBeDefined();
      expect(audit!.payload).toMatchObject({
        operation: 'contract_auto_renewal_extension',
        table_name: 'client_contracts',
        record_id: CONTRACT_ROW_ID,
        user_id: null,
      });
      expect(mocks.publishWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'CONTRACT_UPDATED' }),
      );
      expect(mocks.publishNonCatalogWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'CLIENT_CONTRACT_UPDATED' }),
      );
    });

    it('never extends an assignment whose term already ended (no lookback, no back-billing)', async () => {
      const row = buildAutoRenewRow({ end_date: pastDateOnly(1) });
      const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      expect(extensionUpdate(updates)).toBeUndefined();
      expect(mocks.scheduleRenewalIssuances).not.toHaveBeenCalled();
    });

    it('is a no-op on a second run: the extended term is months outside the window', async () => {
      const row = buildAutoRenewRow({ end_date: futureDateOnly(300) });
      const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      expect(extensionUpdate(updates)).toBeUndefined();
    });

    it('does not extend before the notice period has elapsed, and does within the 3-day lead', async () => {
      const early = buildAutoRenewRow({
        end_date: futureDateOnly(2),
        decision_due_date: futureDateOnly(1),
      });
      const earlyRun = buildFakeKnex({ candidateRows: [early] });
      mocks.createTenantKnex.mockResolvedValue({ knex: earlyRun.knex });
      await processRenewalQueueHandler({ tenantId: TENANT });
      expect(extensionUpdate(earlyRun.updates)).toBeUndefined();

      const due = buildAutoRenewRow({
        end_date: futureDateOnly(2),
        decision_due_date: pastDateOnly(1),
      });
      const dueRun = buildFakeKnex({ candidateRows: [due] });
      mocks.createTenantKnex.mockResolvedValue({ knex: dueRun.knex });
      await processRenewalQueueHandler({ tenantId: TENANT });
      expect(extensionUpdate(dueRun.updates)).toBeDefined();
    });

    it('respects "mark non-renewing" and never extends manual or none modes', async () => {
      for (const overrides of [
        { status: 'non_renewing' },
        { effective_renewal_mode: 'manual' },
        { effective_renewal_mode: 'none' },
      ]) {
        const row = buildAutoRenewRow(overrides);
        const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
        mocks.createTenantKnex.mockResolvedValue({ knex });
        await processRenewalQueueHandler({ tenantId: TENANT });
        expect(extensionUpdate(updates)).toBeUndefined();
      }
    });

    it('wakes a snoozed item to pending (a snooze is not a renewal decision)', async () => {
      const row = buildAutoRenewRow({ status: 'snoozed', snoozed_until: futureDateOnly(10) });
      const { knex, updates } = buildFakeKnex({ candidateRows: [row] });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      expect(extensionUpdate(updates)!.payload).toMatchObject({ status: 'pending', snoozed_until: null });
    });

    it('keeps renewing (and the draft link) when a live renewal draft exists, resets to pending when none does', async () => {
      const draftId = 'b7e7a1f2-0000-4000-8000-0000000000d1';
      const withDraft = buildAutoRenewRow({ status: 'renewing', created_draft_contract_id: draftId });
      const withDraftRun = buildFakeKnex({
        candidateRows: [withDraft],
        liveDraftContract: { contract_id: draftId },
      });
      mocks.createTenantKnex.mockResolvedValue({ knex: withDraftRun.knex });
      await processRenewalQueueHandler({ tenantId: TENANT });
      const keptPayload = extensionUpdate(withDraftRun.updates)!.payload;
      expect(keptPayload).toMatchObject({ status: 'renewing' });
      expect(keptPayload).not.toHaveProperty('created_draft_contract_id');

      const withoutDraft = buildAutoRenewRow({ status: 'renewing', created_draft_contract_id: null });
      const withoutDraftRun = buildFakeKnex({ candidateRows: [withoutDraft] });
      mocks.createTenantKnex.mockResolvedValue({ knex: withoutDraftRun.knex });
      await processRenewalQueueHandler({ tenantId: TENANT });
      expect(extensionUpdate(withoutDraftRun.updates)!.payload).toMatchObject({ status: 'pending' });
    });

    it('skips the extension when the term moved between the scan and the lock', async () => {
      const row = buildAutoRenewRow();
      const { knex, updates } = buildFakeKnex({
        candidateRows: [row],
        lockedAssignment: { ...row, end_date: futureDateOnly(400) },
      });
      mocks.createTenantKnex.mockResolvedValue({ knex });

      await processRenewalQueueHandler({ tenantId: TENANT });

      expect(extensionUpdate(updates)).toBeUndefined();
    });
  });
});
