import { generateInvoiceForCycle } from '../../../test-utils/billingTestHelpers';
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';
import {
  createSeatCatalog,
  createSeatClient,
  ensureFixtureTenant,
  tenantTable,
  dateOnly,
  type SeatCatalogService,
} from '../../../test-utils/perSeatFixtures';

// REST mid-period quantity true-ups: PUT /contract-lines/{id}/services/{serviceId}
// with allow_mid_period. Parity with the web scheduling path, retries/conflicts,
// error codes (billing state unchanged) and same-transaction draft recalculation.

let db: Knex;
let tenantId: string;
let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;
let syncRecurringServicePeriodsForContractLine: typeof import('@alga-psa/billing/actions/recurringServicePeriodSync').syncRecurringServicePeriodsForContractLine;
let ContractLineService: typeof import('../../lib/api/services/ContractLineService').ContractLineService;
let schemas: typeof import('../../lib/api/schemas/contractLineSchemas');

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    // A real transaction, so a rejected submission rolls back like production.
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      (knexOrTrx as Knex).transaction((trx) => callback(trx)),
    ),
    requireTenantId: vi.fn(async () => tenantId),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        { user_id: 'per-seat-test-user', tenant: tenantId, user_type: 'internal', roles: [{ role_name: 'Admin' }] } as any,
        { tenant: tenantId },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

const HOOK_TIMEOUT = 180_000;
const DECEMBER_START = '2024-12-01';
const JANUARY_START = '2025-01-01';
const FEBRUARY_START = '2025-02-01';
const MARCH_START = '2025-03-01';

let apiContext: { tenant: string; userId: string };
let scheduleRecurringUnitRevisionInTransaction: typeof import('@alga-psa/billing/lib/billing/seatRevisions').scheduleRecurringUnitRevisionInTransaction;
let resolveMidPeriodServicePeriod: typeof import('@alga-psa/billing/lib/billing/seatRevisions').resolveMidPeriodServicePeriod;
let BillingEngine: typeof import('@alga-psa/billing/services').BillingEngine;
let ContractLineServiceConfigurationService: typeof import('@alga-psa/billing/services').ContractLineServiceConfigurationService;

function apiService() {
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

async function syncLine(contractLineId: string) {
  await db.transaction((trx) =>
    syncRecurringServicePeriodsForContractLine(trx, { tenant: tenantId, contractLineId, sourceRunPrefix: 'mid-period-api-test' }),
  );
}

async function hostLineWithSeats(quantity = 20) {
  const [placeholder, user] = await createSeatCatalog(db, tenantId, [
    { name: 'Anchor', rateCents: 100 },
    { name: 'Managed User', rateCents: 10000 },
  ]);
  const client = await createSeatClient(db, tenantId);
  const januaryCycle = await client.addMonthlyCycle(JANUARY_START, FEBRUARY_START);
  const februaryCycle = await client.addMonthlyCycle(FEBRUARY_START, MARCH_START);
  const result: any = await createClientContractFromWizard({
    contract_name: `Mid-period host ${uuidv4().slice(0, 6)}`,
    client_id: client.clientId,
    start_date: DECEMBER_START,
    end_date: '2025-06-30',
    billing_frequency: 'monthly',
    enable_proration: false,
    fixed_services: [{ service_id: placeholder.serviceId, pricing_basis: 'unit', quantity: 0, unit_rate: 100 }],
    hourly_services: [],
    usage_services: [],
  } as any);
  expect(result, JSON.stringify(result)).toHaveProperty('contract_line_id');
  const lineId = result.contract_line_id as string;
  const service = apiService();
  await service.addServiceToPlan(
    lineId,
    { service_id: user.serviceId, quantity, type_config: { pricing_basis: 'unit', base_rate: 10000 } } as any,
    apiContext as any,
  );
  await syncLine(lineId);
  const config = await tenantTable(db, tenantId, 'contract_line_service_configuration')
    .where({ tenant: tenantId, contract_line_id: lineId, service_id: user.serviceId })
    .first();
  const period = await db.transaction((trx) =>
    resolveMidPeriodServicePeriod({ trx, tenant: tenantId, contractLineId: lineId, midDate: '2025-01-15' }),
  );
  expect(period, 'fixture needs an unbilled period around 2025-01-15').toBeTruthy();
  return { lineId, serviceId: user.serviceId, configId: config.config_id as string, service, period: period!, januaryCycle, februaryCycle };
}

const revisions = (lineId: string) =>
  tenantTable(db, tenantId, 'contract_line_unit_pricing_revisions').where({ tenant: tenantId, contract_line_id: lineId });
const adjustments = (lineId: string) =>
  tenantTable(db, tenantId, 'contract_recurring_unit_adjustments').where({ tenant: tenantId, contract_line_id: lineId });
const history = (lineId: string) =>
  tenantTable(db, tenantId, 'contract_line_unit_pricing_revision_history').where({ tenant: tenantId, contract_line_id: lineId });

async function snapshot(lineId: string) {
  const strip = (rows: any[]) => rows.map((r) => ({ ...r, updated_at: undefined }));
  return JSON.stringify({
    revisions: strip(await revisions(lineId).orderBy('effective_period_start')),
    adjustments: strip(await adjustments(lineId).orderBy('created_at')),
    history: strip(await history(lineId).orderBy('created_at')),
  });
}

const mid = (extra: Record<string, unknown> = {}) => ({
  allow_mid_period: true,
  quantity: 25,
  mid_period_effective_date: '2025-01-15',
  ...extra,
});

async function expectRejected(promise: Promise<unknown>, status: number, code: string) {
  const error: any = await promise.then(() => null, (e) => e);
  expect(error, `expected ${code}`).toBeTruthy();
  expect(error.statusCode).toBe(status);
  expect(error.code).toBe(code);
  return error;
}

describe('contract line API: mid-period quantity true-ups', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    await db.migrate.latest();
    tenantId = await ensureFixtureTenant(db);
    setupCommonMocks({ tenantId, userId: 'per-seat-test-user', permissionCheck: () => true });
    apiContext = { tenant: tenantId, userId: uuidv4() };
    ({ createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions'));
    ({ syncRecurringServicePeriodsForContractLine } = await import('@alga-psa/billing/actions/recurringServicePeriodSync'));
    ({ ContractLineService } = await import('../../lib/api/services/ContractLineService'));
    schemas = await import('../../lib/api/schemas/contractLineSchemas');
    ({ scheduleRecurringUnitRevisionInTransaction, resolveMidPeriodServicePeriod } = await import('@alga-psa/billing/lib/billing/seatRevisions'));
    ({ BillingEngine, ContractLineServiceConfigurationService } = await import('@alga-psa/billing/services'));
  }, HOOK_TIMEOUT);

  // Spies on shared prototypes (recalculateInvoice, updateConfigurationWithResult) must not leak between tests.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('schema: validates dates and the mid-period required/forbidden fields', () => {
    const parse = (body: unknown) => schemas.updatePlanServiceSchema.safeParse(body);
    expect(parse(mid()).success).toBe(true);
    expect(parse({ quantity: 3 }).success).toBe(true);
    expect(parse(mid({ mid_period_effective_date: '15/01/2025' })).success).toBe(false);
    expect(parse(mid({ mid_period_effective_date: '2025-02-30' })).success).toBe(false);
    expect(parse(mid({ effective_period_start: 'soon' })).success).toBe(false);
    expect(parse({ allow_mid_period: true, mid_period_effective_date: '2025-01-15' }).success).toBe(false);
    expect(parse({ allow_mid_period: true, quantity: 3 }).success).toBe(false);
    expect(parse(mid({ custom_rate: 500 })).success).toBe(false);
    expect(parse(mid({ type_config: { base_rate: 500 } })).success).toBe(false);
    expect(parse(mid({ expected_version: 0 })).success).toBe(false);
  });

  it.each([
    ['custom_rate', { custom_rate: 500 }],
    ['type_config', { type_config: { base_rate: 500 } }],
    ['rate_tiers', { rate_tiers: [{ min_quantity: 0, rate: 5 }] }],
    ['user_type_rates', { user_type_rates: [{ user_type: 'internal', rate: 5 }] }],
  ])('schema: rejects %s on a mid-period request with a VALIDATION_ERROR issue on that field', (field, extra) => {
    const result = schemas.updatePlanServiceSchema.safeParse(mid(extra));
    expect(result.success).toBe(false);
    const issue = result.success ? undefined : result.error.issues.find((i) => i.path[0] === field);
    expect(issue?.message).toMatch(/quantity only/i);
    // Without the opt-in the same fields stay valid.
    expect(schemas.updatePlanServiceSchema.safeParse({ quantity: 3, ...extra }).success).toBe(true);  });

  it('produces the same revision and charge as the web scheduling path; standing quantity changes at period end', async () => {
    const api = await hostLineWithSeats();
    const web = await hostLineWithSeats();

    await api.service.updatePlanService(api.lineId, api.serviceId, mid() as any, apiContext as any);
    const webResult = await db.transaction((trx) =>
      scheduleRecurringUnitRevisionInTransaction({
        trx, tenant: tenantId, userId: apiContext.userId,
        contractLineId: web.lineId, serviceId: web.serviceId, configId: web.configId,
        kind: 'service', quantity: 25, pricePolicy: 'override', unitRateCents: 10000,
        effectivePeriodStart: web.period.end, allowMidPeriod: true, midPeriodEffectiveDate: '2025-01-15',
        expectedVersion: null,
      }),
    );
    expect(webResult.ok).toBe(true);

    const [apiRevision] = await revisions(api.lineId);
    const [webRevision] = await revisions(web.lineId);
    for (const key of ['quantity', 'unit_rate_cents', 'price_policy', 'version'] as const) {
      expect(String(apiRevision[key])).toBe(String(webRevision[key]));
    }
    expect(dateOnly(apiRevision.effective_period_start)).toBe(api.period.end);
    expect(dateOnly(apiRevision.mid_period_effective_date)).toBe('2025-01-15');

    const [apiAdj] = await adjustments(api.lineId);
    const [webAdj] = await adjustments(web.lineId);
    expect(apiAdj).toBeTruthy();
    expect(Number(apiAdj.amount_cents)).toBeGreaterThan(0);
    for (const key of ['amount_cents', 'quantity_delta', 'covered_days', 'full_period_days', 'previous_quantity', 'new_quantity'] as const) {
      expect(String(apiAdj[key])).toBe(String(webAdj[key]));
    }
  }, HOOK_TIMEOUT);

  it('a quantity-only request still uses the automatically chosen boundary', async () => {
    const { service, lineId, serviceId, configId } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, { quantity: 22 } as any, apiContext as any);
    const rows = await revisions(lineId);
    expect(rows).toHaveLength(1);
    expect(rows[0].mid_period_effective_date).toBeNull();
    expect(rows[0].idempotency_key).toBeNull();
    expect(await adjustments(lineId)).toHaveLength(0);
    expect(Number(rows[0].quantity)).toBe(22);
    expect(configId).toBeTruthy();
  }, HOOK_TIMEOUT);

  it('replays the same idempotency key without a new charge; the same key with another payload is 409', async () => {
    const { service, lineId, serviceId } = await hostLineWithSeats();
    const first: any = await service.updatePlanService(lineId, serviceId, mid({ idempotency_key: 'k-1' }) as any, apiContext as any);
    expect(first.replayed).toBe(false);
    const before = await snapshot(lineId);
    const second: any = await service.updatePlanService(lineId, serviceId, mid({ idempotency_key: 'k-1' }) as any, apiContext as any);
    expect(second.replayed).toBe(true);
    expect(await adjustments(lineId)).toHaveLength(1);
    expect(await snapshot(lineId)).toBe(before);

    await expectRejected(
      service.updatePlanService(lineId, serviceId, mid({ idempotency_key: 'k-1', quantity: 30 }) as any, apiContext as any),
      409, 'IDEMPOTENCY_KEY_REUSED',
    );
    expect(await snapshot(lineId)).toBe(before);
  }, HOOK_TIMEOUT);

  it('identical values without a key are reported unchanged', async () => {
    const { service, lineId, serviceId } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    const before = await snapshot(lineId);
    const again: any = await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    expect(again.unchanged).toBe(true);
    expect(await snapshot(lineId)).toBe(before);
  }, HOOK_TIMEOUT);

  it('a different change at the same boundary: REVISION_EXISTS, stale version conflicts, matching version replaces in place', async () => {
    const { service, lineId, serviceId } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    const before = await snapshot(lineId);

    const exists = await expectRejected(
      service.updatePlanService(lineId, serviceId, mid({ quantity: 30 }) as any, apiContext as any),
      409, 'REVISION_EXISTS',
    );
    expect(Number(exists.details.current_revision.quantity)).toBe(25);
    await expectRejected(
      service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 7 }) as any, apiContext as any),
      409, 'REVISION_VERSION_CONFLICT',
    );
    expect(await snapshot(lineId)).toBe(before);

    const [original] = await revisions(lineId);
    const [originalAdj] = await adjustments(lineId);
    await service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 1, idempotency_key: 'k-2' }) as any, apiContext as any);

    const rows = await revisions(lineId);
    expect(rows).toHaveLength(1);
    expect(rows[0].revision_id).toBe(original.revision_id);
    expect(Number(rows[0].quantity)).toBe(30);
    expect(Number(rows[0].version)).toBe(2);
    expect(rows[0].idempotency_key).toBe('k-2');
    expect(await history(lineId)).toHaveLength(1);
    const adj = await adjustments(lineId);
    expect(adj).toHaveLength(1);
    expect(adj[0].adjustment_id).toBe(originalAdj.adjustment_id);
    expect(Number(adj[0].new_quantity)).toBe(30);
    expect(Number(adj[0].amount_cents)).toBeGreaterThan(Number(originalAdj.amount_cents));
  }, HOOK_TIMEOUT);

  it('rejects with the documented codes and leaves billing state unchanged', async () => {
    const { service, lineId, serviceId, period } = await hostLineWithSeats();
    const before = await snapshot(lineId);
    const put = (body: Record<string, unknown>) => service.updatePlanService(lineId, serviceId, body as any, apiContext as any);

    await expectRejected(put(mid({ mid_period_effective_date: '2031-01-15' })), 422, 'MID_PERIOD_DATE_NOT_ELIGIBLE');
    await expectRejected(put(mid({ effective_period_start: '2025-01-01' })), 422, 'MID_PERIOD_BOUNDARY_MISMATCH');
    await expectRejected(put({ allow_mid_period: true, mid_period_effective_date: '2025-01-15' }), 400, 'VALIDATION_ERROR');
    await expectRejected(put(mid({ custom_rate: 500 })), 400, 'VALIDATION_ERROR');
    await expectRejected(put(mid({ mid_period_effective_date: 'nope' })), 400, 'VALIDATION_ERROR');
    expect(await snapshot(lineId)).toBe(before);

    // A matching boundary guard is accepted.
    await put(mid({ effective_period_start: period.end }));
    expect(await adjustments(lineId)).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('TRUE_UP_NOT_ELIGIBLE for a bundle-priced service', async () => {
    const { service, lineId } = await hostLineWithSeats();
    const [bundle] = await createSeatCatalog(db, tenantId, [{ name: 'Bundle svc', rateCents: 5000 }]);
    await service.addServiceToPlan(lineId, { service_id: bundle.serviceId, quantity: 3 } as any, apiContext as any);
    const before = await snapshot(lineId);
    await expectRejected(
      service.updatePlanService(lineId, bundle.serviceId, mid() as any, apiContext as any),
      422, 'TRUE_UP_NOT_ELIGIBLE',
    );
    expect(await snapshot(lineId)).toBe(before);
  }, HOOK_TIMEOUT);

  it('recalculates the settled draft invoice inside the same transaction, and rolls back if it fails', async () => {
    const { service, lineId, serviceId } = await hostLineWithSeats();
    const draftId = uuidv4();
    const real = ContractLineServiceConfigurationService.prototype.updateConfigurationWithResult;
    let seenTrx: unknown;
    vi.spyOn(ContractLineServiceConfigurationService.prototype, 'updateConfigurationWithResult').mockImplementation(
      async function (this: any, ...args: any[]) {
        const result = await (real as any).apply(this, args);
        return { ...result, settledInvoiceId: draftId };
      },
    );
    const recalc = vi.spyOn(BillingEngine.prototype, 'recalculateInvoice').mockImplementation(async (id: string, trx: any) => {
      seenTrx = trx;
      // The revision written by this request is visible on the very transaction used to recalculate.
      const rows = await trx('contract_line_unit_pricing_revisions').where({ tenant: tenantId, contract_line_id: lineId });
      expect(rows).toHaveLength(1);
      expect(id).toBe(draftId);
    });
    await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    expect(recalc).toHaveBeenCalledTimes(1);
    expect(recalc.mock.calls[0][0]).toBe(draftId);
    expect(recalc.mock.calls[0][2]).toBe(tenantId);
    expect(seenTrx).toBeTruthy();

    // A recalculation failure rolls the whole change back.
    await db('contract_line_unit_pricing_revisions').where({ tenant: tenantId, contract_line_id: lineId }).del();
    await adjustments(lineId).del();
    const before = await snapshot(lineId);
    recalc.mockRejectedValueOnce(new Error('recalc boom'));
    await expect(service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any)).rejects.toThrow(/recalc boom/);
    expect(await snapshot(lineId)).toBe(before);
  }, HOOK_TIMEOUT);

  it('a late retry of the original key after a replace gets REVISION_EXISTS, with no new charge', async () => {
    const { service, lineId, serviceId } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, mid({ idempotency_key: 'key-A' }) as any, apiContext as any);
    await service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 1, idempotency_key: 'key-B' }) as any, apiContext as any);
    const before = await snapshot(lineId);
    const [adjBefore] = await adjustments(lineId);

    await expectRejected(
      service.updatePlanService(lineId, serviceId, mid({ idempotency_key: 'key-A' }) as any, apiContext as any),
      409, 'REVISION_EXISTS',
    );
    expect(await adjustments(lineId)).toHaveLength(1);
    expect(Number((await adjustments(lineId))[0].amount_cents)).toBe(Number(adjBefore.amount_cents));
    expect(await snapshot(lineId)).toBe(before);
    // The replacing key still replays.
    const replay: any = await service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 1, idempotency_key: 'key-B' }) as any, apiContext as any);
    expect(replay.replayed).toBe(true);
  }, HOOK_TIMEOUT);

  it('reprices a real settled draft invoice in the same transaction after a replace', async () => {
    const { service, lineId, serviceId, januaryCycle } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    const [pending] = await adjustments(lineId);
    expect(pending.status).toBe('pending');

    // Generating the cycle's invoice settles the pending true-up onto the editable draft.
    const generated: any = await generateInvoiceForCycle(januaryCycle);
    expect(generated, JSON.stringify(generated)).toHaveProperty('invoice_id');
    const invoiceId = generated.invoice_id as string;
    const [settled] = await adjustments(lineId);
    expect(settled.status).toBe('settled');
    expect(settled.settled_invoice_id).toBe(invoiceId);
    const invoice = () => tenantTable(db, tenantId, 'invoices').where({ tenant: tenantId, invoice_id: invoiceId }).first();
    const trueUpCharge = () => tenantTable(db, tenantId, 'invoice_charges')
      .where({ tenant: tenantId, invoice_id: invoiceId, adjustment_source_kind: 'contract_change' }).first();
    const chargeBefore = await trueUpCharge();
    const invoiceBefore = await invoice();
    expect(chargeBefore).toBeTruthy();
    expect(invoiceBefore.status).toBe('draft');
    expect(Number(chargeBefore.total_price ?? chargeBefore.net_amount)).toBe(Number(settled.amount_cents));

    const recalc = vi.spyOn(BillingEngine.prototype, 'recalculateInvoice');
    await service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 1 }) as any, apiContext as any);
    expect(recalc).toHaveBeenCalledTimes(1);
    expect(recalc.mock.calls[0][0]).toBe(invoiceId);

    const [updated] = await adjustments(lineId);
    expect(updated.settled_invoice_id).toBe(invoiceId);
    expect(Number(updated.amount_cents)).toBeGreaterThan(Number(settled.amount_cents));
    const chargeAfter = await trueUpCharge();
    expect(Number(chargeAfter.total_price ?? chargeAfter.net_amount)).toBe(Number(updated.amount_cents));
    const invoiceAfter = await invoice();
    const delta = Number(updated.amount_cents) - Number(settled.amount_cents);
    expect(Number(invoiceAfter.subtotal) - Number(invoiceBefore.subtotal)).toBe(delta);
    expect(Number(invoiceAfter.total_amount ?? invoiceAfter.total)).toBeGreaterThan(Number(invoiceBefore.total_amount ?? invoiceBefore.total));
  }, HOOK_TIMEOUT);

  it('replaces a true-up whose settled draft was deleted, without recalculating the missing invoice', async () => {
    const { service, lineId, serviceId, januaryCycle } = await hostLineWithSeats();
    await service.updatePlanService(lineId, serviceId, mid() as any, apiContext as any);
    const generated: any = await generateInvoiceForCycle(januaryCycle);
    expect(generated, JSON.stringify(generated)).toHaveProperty('invoice_id');
    expect((await adjustments(lineId))[0].settled_invoice_id).toBe(generated.invoice_id);
    const { deleteDraftInvoice } = await import('@alga-psa/billing/actions/invoiceModification');
    expect(await deleteDraftInvoice(generated.invoice_id)).toEqual({ success: true });

    const recalc = vi.spyOn(BillingEngine.prototype, 'recalculateInvoice');
    await service.updatePlanService(lineId, serviceId, mid({ quantity: 30, expected_version: 1 }) as any, apiContext as any);
    expect(recalc).not.toHaveBeenCalled();
    const rows = await adjustments(lineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', settled_invoice_id: null });
    expect(Number(rows[0].new_quantity)).toBe(30);
  }, HOOK_TIMEOUT);
});
