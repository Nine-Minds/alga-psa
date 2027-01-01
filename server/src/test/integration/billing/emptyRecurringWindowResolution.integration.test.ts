import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { createUser } from '../../../../test-utils/testDataFactory';
import { createTestTimeEntry } from '../../e2e/utils/timeEntryTestDataFactory';
import {
  setupClientTaxConfiguration,
  assignServiceTaxRate,
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
  generateInvoiceForCycle,
} from '../../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../../test-utils/billingProfileTestHelpers';
import {
  NO_BILLABLE_ACTIVITY_MESSAGE_KEY,
  USAGE_RECORDS_MISSING_ACK_REQUIRED_MESSAGE_KEY,
} from '@alga-psa/billing/actions/invoiceGeneration.constants';
import {
  registerTimeEntryWorkContributor,
  resetTimeEntryWorkContributorsForTests,
} from '@alga-psa/billing/lib/billing/timeEntryWorkContext';
import { probeRecurringBillableActivity } from '@alga-psa/billing/lib/billing/recurringBillableActivityProbe';

/**
 * DB integration suite for Resolve Empty Recurring Invoice Windows (T001–T005).
 */

let db: Knex;
let tenantId: string;
let currentUser: { user_id: string; user_type: string };
let denyManageFuture = false;

let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;
let getAvailableRecurringDueWork: typeof import('@alga-psa/billing/actions/billingAndTax').getAvailableRecurringDueWork;
let getLateApprovedHourlyTime: typeof import('@alga-psa/billing/actions/billingAndTax').getLateApprovedHourlyTime;
let previewInvoiceForSelectionInput: typeof import('@alga-psa/billing/actions/invoiceGeneration').previewInvoiceForSelectionInput;
let generateInvoiceForSelectionInputs: typeof import('@alga-psa/billing/actions/invoiceGeneration').generateInvoiceForSelectionInputs;
let generateGroupedInvoicesAsRecurringBillingRun: typeof import('@alga-psa/billing/actions/recurringBillingRunActions').generateGroupedInvoicesAsRecurringBillingRun;
let skipRecurringServicePeriod: typeof import('@alga-psa/billing/actions/recurringServicePeriodActions').skipRecurringServicePeriod;
let restoreRecurringServicePeriod: typeof import('@alga-psa/billing/actions/recurringServicePeriodActions').restoreRecurringServicePeriod;
let syncRecurringServicePeriodsForContractLine: typeof import('@alga-psa/billing/actions/recurringServicePeriodSync').syncRecurringServicePeriodsForContractLine;

function tenantTable<Row extends object = Record<string, unknown>>(
  connection: Knex,
  tenant: string,
  tableExpression: string,
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(connection, tenant).table<Row>(tableExpression);
}

function tenantRows(connection: Knex): Knex.QueryBuilder<Record<string, unknown>, Record<string, unknown>[]> {
  return tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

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
    requireTenantId: vi.fn(async () => tenantId),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/auth/withAuth')>('@alga-psa/auth/withAuth');
  return {
    ...actual,
    withAuth: (action: (...args: any[]) => Promise<unknown>) =>
      (...args: any[]) =>
        action(
          { ...currentUser, roles: [{ role_name: 'Admin' }], tenant: tenantId } as any,
          { tenant: tenantId },
          ...args,
        ),
  };
});

vi.mock('@alga-psa/auth', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth');
  return {
    ...actual,
    withAuth: (action: (...args: any[]) => Promise<unknown>) =>
      (...args: any[]) =>
        action(
          { ...currentUser, roles: [{ role_name: 'Admin' }], tenant: tenantId } as any,
          { tenant: tenantId },
          ...args,
        ),
    hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => {
      if (denyManageFuture && resource === 'billing.recurring_service_periods' && action === 'manage_future') {
        return false;
      }
      return true;
    }),
    getCurrentUser: vi.fn(async () => ({
      ...currentUser,
      roles: [{ role_name: 'Admin' }],
      tenant: tenantId,
    })),
    localizeActionError: <T,>(err: T) => err,
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => {
    if (denyManageFuture && resource === 'billing.recurring_service_periods' && action === 'manage_future') {
      return false;
    }
    return true;
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getCurrentUserAsync: vi.fn(async () => ({
    ...currentUser,
    roles: [{ role_name: 'Admin' }],
    tenant: tenantId,
  })),
  hasPermissionAsync: vi.fn(async (_user: unknown, resource: string, action: string) => {
    if (denyManageFuture && resource === 'billing.recurring_service_periods' && action === 'manage_future') {
      return false;
    }
    return true;
  }),
  getAnalyticsAsync: vi.fn(async () => ({
    analytics: { capture: vi.fn() },
    AnalyticsEvents: { INVOICE_GENERATED: 'invoice_generated' },
  })),
}));

const HOOK_TIMEOUT = 180_000;
const HOURLY_RATE_CENTS = 15000;
const FIXED_RATE_CENTS = 50000;
const USAGE_RATE_CENTS = 2500;

type ClientFixture = {
  clientId: string;
  clientName: string;
  serviceId: string;
  contractLineId: string;
  techId: string;
  ticketId: string;
  cycleIds: { january: string; february: string };
};

type UsageClientFixture = {
  clientId: string;
  clientName: string;
  usageServiceId: string;
  usageLineId: string;
  fixedServiceId?: string;
  fixedLineId?: string;
  secondUsageLineId?: string;
  cycleIds: { january: string; february: string };
};

async function seedUsageClient(options: {
  measurementMode: 'additive' | 'period_total';
  withFixedLine?: boolean;
  withSecondSharedUsageLine?: boolean;
  contractStart?: string;
}): Promise<UsageClientFixture> {
  const contractStart = options.contractStart ?? '2024-12-01';
  const clientId = uuidv4();
  const clientName = `EmptyWin usage ${options.measurementMode} ${clientId.slice(0, 8)}`;
  await tenantTable(db, tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: clientName,
    billing_cycle: 'monthly',
    is_tax_exempt: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await tenantTable(db, tenantId, 'client_locations').insert({
    location_id: uuidv4(),
    tenant: tenantId,
    client_id: clientId,
    location_name: 'Billing',
    address_line1: '10 Usage Window Rd',
    city: 'Testville',
    state_province: 'NY',
    postal_code: '10001',
    country_code: 'US',
    country_name: 'United States',
    email: `${clientId.slice(0, 8)}@usage-win.test`,
    is_default: true,
    is_billing_address: true,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  const contextLike = { db, tenantId, clientId } as const;
  await ensureDefaultBillingSettings(contextLike as any);
  await ensureClientPlanBundlesTable(contextLike as any);
  await setupClientTaxConfiguration(contextLike as any, {
    regionCode: 'US-NY',
    regionName: 'New York',
    description: 'New York Tax',
    startDate: '2024-01-01T00:00:00.000Z',
    taxPercentage: 0,
  });

  const cycleIds = { january: uuidv4(), february: uuidv4() };
  for (const [cycleId, start, end] of [
    [cycleIds.january, '2025-01-01', '2025-02-01'],
    [cycleIds.february, '2025-02-01', '2025-03-01'],
  ] as const) {
    await seedBillingCycle(db, tenantId, {
      billing_cycle_id: cycleId,
      tenant: tenantId,
      client_id: clientId,
      billing_cycle: 'monthly',
      effective_date: `${start}T00:00:00Z`,
      period_start_date: `${start}T00:00:00Z`,
      period_end_date: `${end}T00:00:00Z`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }

  const serviceTypeId = uuidv4();
  await tenantTable(db, tenantId, 'service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `UsageWin Type ${serviceTypeId.slice(0, 8)}`,
    order_number: Math.floor(Math.random() * 1000000),
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  const usageServiceId = uuidv4();
  await tenantTable(db, tenantId, 'service_catalog').insert({
    tenant: tenantId,
    service_id: usageServiceId,
    service_name: options.measurementMode === 'period_total' ? 'Backup Storage GB' : 'Metered API Calls',
    description: `${options.measurementMode} usage test service`,
    default_rate: USAGE_RATE_CENTS,
    unit_of_measure: 'unit',
    billing_method: 'per_unit',
    custom_service_type_id: serviceTypeId,
    tax_rate_id: null,
    category_id: null,
  });
  await tenantTable(db, tenantId, 'service_prices').insert({
    tenant: tenantId,
    service_id: usageServiceId,
    currency_code: 'USD',
    rate: USAGE_RATE_CENTS,
  });

  let fixedServiceId: string | undefined;
  if (options.withFixedLine) {
    fixedServiceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: fixedServiceId,
      service_name: 'Managed Fixed Plan',
      description: 'fixed companion test service',
      default_rate: FIXED_RATE_CENTS,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null,
    });
    await tenantTable(db, tenantId, 'service_prices').insert({
      tenant: tenantId,
      service_id: fixedServiceId,
      currency_code: 'USD',
      rate: FIXED_RATE_CENTS,
    });
  }
  await assignServiceTaxRate(contextLike as any, '*', 'US-NY', { onlyUnset: true });

  const wizardResult = await createClientContractFromWizard({
    contract_name: options.withFixedLine ? 'Mixed Fixed + Usage Contract' : 'Usage Billing Contract',
    description: `${options.measurementMode} usage contract`,
    client_id: clientId,
    start_date: contractStart,
    end_date: null,
    billing_frequency: 'monthly',
    enable_proration: false,
    fixed_services: fixedServiceId ? [{ service_id: fixedServiceId, rate: FIXED_RATE_CENTS, quantity: 1 }] : [],
    hourly_services: [],
    usage_services: [{ service_id: usageServiceId, unit_rate: USAGE_RATE_CENTS, unit_of_measure: 'unit' }],
    po_required: false,
  });

  const contractLines = (await tenantTable(db, tenantId, 'contract_lines')
    .where({ contract_id: wizardResult.contract_id })
    .select('contract_line_id', 'contract_line_type')) as Array<{
    contract_line_id: string;
    contract_line_type: string;
  }>;
  const usageLine = contractLines.find((line) => line.contract_line_type === 'Usage');
  const fixedLine = contractLines.find((line) => line.contract_line_type === 'Fixed');
  expect(usageLine?.contract_line_id).toBeDefined();
  const usageLineId = usageLine!.contract_line_id;

  if (options.measurementMode === 'period_total') {
    const configRow = (await tenantTable(db, tenantId, 'contract_line_service_configuration')
      .where({ contract_line_id: usageLineId, service_id: usageServiceId, configuration_type: 'Usage' })
      .first('config_id')) as { config_id: string } | undefined;
    expect(configRow?.config_id).toBeDefined();
    await tenantTable(db, tenantId, 'contract_line_service_usage_config')
      .where({ config_id: configRow!.config_id })
      .update({ measurement_mode: 'period_total' });
  }

  let secondUsageLineId: string | undefined;
  if (options.withSecondSharedUsageLine) {
    const secondWizard = await createClientContractFromWizard({
      contract_name: 'Second Shared Usage Contract',
      description: 'Second usage contract sharing the same service',
      client_id: clientId,
      start_date: contractStart,
      end_date: null,
      billing_frequency: 'monthly',
      enable_proration: false,
      fixed_services: [],
      hourly_services: [],
      usage_services: [{ service_id: usageServiceId, unit_rate: USAGE_RATE_CENTS, unit_of_measure: 'unit' }],
      po_required: false,
    });
    secondUsageLineId = secondWizard.contract_line_id!;
    expect(secondUsageLineId).toBeDefined();
  }

  const linesToSync = [usageLineId, ...(fixedLine ? [fixedLine.contract_line_id] : []), ...(secondUsageLineId ? [secondUsageLineId] : [])];
  await db.transaction(async (trx) => {
    for (const lineId of linesToSync) {
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: tenantId,
        contractLineId: lineId,
        sourceRunPrefix: 'empty-window-usage-test',
      });
    }
  });

  return {
    clientId,
    clientName,
    usageServiceId,
    usageLineId,
    fixedServiceId,
    fixedLineId: fixedLine?.contract_line_id,
    secondUsageLineId,
    cycleIds,
  };
}

async function seedClient(kind: 'hourly' | 'fixed', contractStart = '2024-12-01'): Promise<ClientFixture> {
  const clientId = uuidv4();
  const clientName = `EmptyWin ${kind} ${clientId.slice(0, 8)}`;
  await tenantTable(db, tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: clientName,
    billing_cycle: 'monthly',
    is_tax_exempt: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await tenantTable(db, tenantId, 'client_locations').insert({
    location_id: uuidv4(),
    tenant: tenantId,
    client_id: clientId,
    location_name: 'Billing',
    address_line1: '10 Empty Window Rd',
    city: 'Testville',
    state_province: 'NY',
    postal_code: '10001',
    country_code: 'US',
    country_name: 'United States',
    email: `${clientId.slice(0, 8)}@empty-win.test`,
    is_default: true,
    is_billing_address: true,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  const contextLike = { db, tenantId, clientId } as const;
  await ensureDefaultBillingSettings(contextLike as any);
  await ensureClientPlanBundlesTable(contextLike as any);
  await setupClientTaxConfiguration(contextLike as any, {
    regionCode: 'US-NY',
    regionName: 'New York',
    description: 'New York Tax',
    startDate: '2024-01-01T00:00:00.000Z',
    taxPercentage: 0,
  });

  const cycleIds = { january: uuidv4(), february: uuidv4() };
  for (const [cycleId, start, end] of [
    [cycleIds.january, '2025-01-01', '2025-02-01'],
    [cycleIds.february, '2025-02-01', '2025-03-01'],
  ] as const) {
    await seedBillingCycle(db, tenantId, {
      billing_cycle_id: cycleId,
      tenant: tenantId,
      client_id: clientId,
      billing_cycle: 'monthly',
      effective_date: `${start}T00:00:00Z`,
      period_start_date: `${start}T00:00:00Z`,
      period_end_date: `${end}T00:00:00Z`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }

  const serviceTypeId = uuidv4();
  await tenantTable(db, tenantId, 'service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `EmptyWin Type ${serviceTypeId.slice(0, 8)}`,
    order_number: Math.floor(Math.random() * 1000000),
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  const serviceId = uuidv4();
  const rate = kind === 'hourly' ? HOURLY_RATE_CENTS : FIXED_RATE_CENTS;
  await tenantTable(db, tenantId, 'service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: kind === 'hourly' ? 'Remote Hourly Support' : 'Managed Fixed Plan',
    description: `${kind} test service`,
    default_rate: rate,
    unit_of_measure: kind === 'hourly' ? 'hour' : 'month',
    billing_method: kind === 'hourly' ? 'per_unit' : 'fixed',
    custom_service_type_id: serviceTypeId,
    tax_rate_id: null,
    category_id: null,
  });
  await assignServiceTaxRate(contextLike as any, '*', 'US-NY', { onlyUnset: true });
  await tenantTable(db, tenantId, 'service_prices').insert({
    tenant: tenantId,
    service_id: serviceId,
    currency_code: 'USD',
    rate,
  });

  const wizardResult = await createClientContractFromWizard({
    contract_name: kind === 'hourly' ? 'T&M Support Contract' : 'Fixed Retainer Contract',
    description: `${kind} test contract`,
    client_id: clientId,
    start_date: contractStart,
    end_date: null,
    billing_frequency: 'monthly',
    enable_proration: false,
    fixed_services: kind === 'fixed' ? [{ service_id: serviceId, rate: FIXED_RATE_CENTS, quantity: 1 }] : [],
    hourly_services: kind === 'hourly' ? [{ service_id: serviceId, hourly_rate: HOURLY_RATE_CENTS }] : [],
    usage_services: [],
    po_required: false,
  });
  const contractLineId = wizardResult.contract_line_id!;
  expect(contractLineId).toBeDefined();

  await db.transaction(async (trx) => {
    await syncRecurringServicePeriodsForContractLine(trx, {
      tenant: tenantId,
      contractLineId,
      sourceRunPrefix: 'empty-window-test',
    });
  });

  const techId = await createUser(db, tenantId, {
    email: `tech-${uuidv4().slice(0, 8)}@empty-win.test`,
    user_type: 'internal',
    first_name: 'Field',
    last_name: 'Engineer',
  });
  const statusId = uuidv4();
  await tenantTable(db, tenantId, 'statuses').insert({
    tenant: tenantId,
    status_id: statusId,
    name: `Open ${statusId.slice(0, 6)}`,
    status_type: 'ticket',
    is_closed: false,
    order_number: Math.floor(Math.random() * 1000000),
    created_at: db.fn.now(),
  });
  const boardId = uuidv4();
  await tenantTable(db, tenantId, 'boards').insert({
    tenant: tenantId,
    board_id: boardId,
    board_name: `Board ${boardId.slice(0, 6)}`,
    is_inactive: false,
  });
  const ticketId = uuidv4();
  await tenantTable(db, tenantId, 'tickets').insert({
    tenant: tenantId,
    ticket_id: ticketId,
    ticket_number: `EW-${ticketId.slice(0, 8)}`,
    title: 'Client engineering work',
    client_id: clientId,
    status_id: statusId,
    board_id: boardId,
    entered_by: techId,
    entered_at: '2024-12-01T09:00:00Z',
    updated_at: db.fn.now(),
  });

  return { clientId, clientName, serviceId, contractLineId, techId, ticketId, cycleIds };
}

async function logApprovedHours(fixture: ClientFixture, start: string, minutes: number) {
  const startTime = new Date(start);
  return createTestTimeEntry(db, tenantId, {
    work_item_id: fixture.ticketId,
    work_item_type: 'ticket',
    service_id: fixture.serviceId,
    user_id: fixture.techId,
    start_time: startTime,
    end_time: new Date(startTime.getTime() + minutes * 60_000),
    billable_duration: minutes,
    approval_status: 'APPROVED',
    contract_line_id: fixture.contractLineId,
    tax_region: 'US-NY',
  });
}

async function findDueCandidateForPeriod(clientName: string, servicePeriodStart: string) {
  const dueWork = (await getAvailableRecurringDueWork({
    page: 1,
    pageSize: 50,
    dateRange: { from: '2024-12-01', to: '2025-03-01' },
    clientName,
  })) as any;
  expect(dueWork?.permissionError).toBeUndefined();
  return (dueWork.invoiceCandidates ?? []).find(
    (c: any) => c.servicePeriodStart === servicePeriodStart,
  );
}

describe('Resolve empty recurring invoice windows (T001–T005)', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    await db.migrate.latest();
    tenantId = await ensureTenant(db);
    currentUser = { user_id: uuidv4(), user_type: 'internal' };
    setupCommonMocks({
      tenantId,
      userId: currentUser.user_id,
      permissionCheck: (_user: unknown, resource?: string, action?: string) =>
        !(denyManageFuture && resource === 'billing.recurring_service_periods' && action === 'manage_future'),
    });

    ({ createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions'));
    ({ getAvailableRecurringDueWork, getLateApprovedHourlyTime } = await import('@alga-psa/billing/actions/billingAndTax'));
    ({ previewInvoiceForSelectionInput, generateInvoiceForSelectionInputs } = await import('@alga-psa/billing/actions/invoiceGeneration'));
    ({ generateGroupedInvoicesAsRecurringBillingRun } = await import('@alga-psa/billing/actions/recurringBillingRunActions'));
    ({ skipRecurringServicePeriod, restoreRecurringServicePeriod } = await import('@alga-psa/billing/actions/recurringServicePeriodActions'));
    ({ syncRecurringServicePeriodsForContractLine } = await import('@alga-psa/billing/actions/recurringServicePeriodSync'));
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    denyManageFuture = false;
  });

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('T001: due-work listing flags ended hourly window without time, does not flag sibling window with approved time, and never flags fixed-fee windows', async () => {
    const hourlyClient = await seedClient('hourly');
    const fixedClient = await seedClient('fixed');

    // Leave Dec 2024 empty; log approved time in Jan 2025.
    await logApprovedHours(hourlyClient, '2025-01-15T10:00:00Z', 60);

    const decHourly = await findDueCandidateForPeriod(hourlyClient.clientName, '2024-12-01');
    const janHourly = await findDueCandidateForPeriod(hourlyClient.clientName, '2025-01-01');
    const decFixed = await findDueCandidateForPeriod(fixedClient.clientName, '2024-12-01');

    expect(decHourly).toBeDefined();
    expect(decHourly.noBillableActivity).toBe(true);
    expect(decHourly.members[0].noBillableActivity).toBe(true);

    expect(janHourly).toBeDefined();
    expect(janHourly.noBillableActivity).not.toBe(true);
    expect(janHourly.members[0].noBillableActivity).not.toBe(true);

    expect(decFixed).toBeDefined();
    expect(decFixed.noBillableActivity).not.toBe(true);
    expect(decFixed.members[0].noBillableActivity).not.toBe(true);
  }, HOOK_TIMEOUT);

  it('T002: preview and generate return NO_BILLABLE_ACTIVITY (no arrears copy); generate under suppress_zero_dollar_invoices returns NO_BILLABLE_ACTIVITY, not null, and batch run counts nothingToBillCount', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decCandidate).toBeDefined();
    const selectorInput = decCandidate.members[0].selectorInput;

    // 1. Preview returns coded NO_BILLABLE_ACTIVITY with dates and no arrears wording
    const preview = await previewInvoiceForSelectionInput(selectorInput);
    expect(preview.success).toBe(false);
    if (preview.success) throw new Error('expected preview failure');
    expect(preview.code).toBe('NO_BILLABLE_ACTIVITY');
    expect(preview.params).toEqual({ periodStart: '2024-12-01', periodEnd: '2024-12-31' });
    expect(preview.error).toContain('2024-12-01 to 2024-12-31');
    expect(preview.error.toLowerCase()).not.toContain('arrears');

    // 2. Generate (default suppression off) returns NO_BILLABLE_ACTIVITY action error
    const genDefault = (await generateInvoiceForSelectionInputs([selectorInput])) as any;
    expect(genDefault).not.toBeNull();
    expect(genDefault.messageKey).toBe(NO_BILLABLE_ACTIVITY_MESSAGE_KEY);
    expect(genDefault.actionError).toContain('2024-12-01 to 2024-12-31');
    expect(genDefault.actionError.toLowerCase()).not.toContain('arrears');

    // 3. Enable suppress_zero_dollar_invoices -> still returns NO_BILLABLE_ACTIVITY, NOT null
    await tenantTable(db, tenantId, 'client_billing_settings')
      .insert({
        tenant: tenantId,
        client_id: fixture.clientId,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: true,
      })
      .onConflict(['tenant', 'client_id'])
      .merge({ suppress_zero_dollar_invoices: true });

    const genSuppressed = (await generateInvoiceForSelectionInputs([selectorInput])) as any;
    expect(genSuppressed).not.toBeNull();
    expect(genSuppressed.messageKey).toBe(NO_BILLABLE_ACTIVITY_MESSAGE_KEY);

    // 4. Recurring batch run counts it as nothingToBillCount rather than invoicesCreated
    const runResult = (await generateGroupedInvoicesAsRecurringBillingRun({
      groupedTargets: [
        {
          groupKey: decCandidate.candidateKey,
          selectorInputs: [selectorInput],
          billingCycleId: fixture.cycleIds.january,
        },
      ],
    })) as any;
    expect(runResult).toMatchObject({
      invoicesCreated: 0,
      nothingToBillCount: 1,
      failedCount: 1,
      failures: [
        expect.objectContaining({
          code: 'NO_BILLABLE_ACTIVITY',
          params: { periodStart: '2024-12-01', periodEnd: '2024-12-31' },
        }),
      ],
    });
    expect(await tenantTable(db, tenantId, 'invoices').where({ client_id: fixture.clientId })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T003: skipRecurringServicePeriod persists superseded + skipped revisions with skip provenance and removes window from due list; restore brings it back to due', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decCandidate).toBeDefined();
    const originalRecordId = decCandidate.members[0].recordId as string;

    const skipResult = (await skipRecurringServicePeriod(originalRecordId, 'No T&M work in Dec')) as any;
    expect(skipResult.actionError).toBeUndefined();
    expect(skipResult.permissionError).toBeUndefined();
    expect(skipResult.supersededRecord.lifecycleState).toBe('superseded');
    expect(skipResult.skippedRecord.lifecycleState).toBe('skipped');
    expect(skipResult.skippedRecord.provenance).toMatchObject({
      kind: 'user_edited',
      reasonCode: 'skip',
      supersedesRecordId: originalRecordId,
    });
    expect(skipResult.skippedRecord.timingMetadata).toMatchObject({
      skipNote: 'No T&M work in Dec',
    });

    // Verify DB state & zero invoices created
    const originalRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: originalRecordId })
      .first()) as any;
    const skippedRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: skipResult.skippedRecord.recordId })
      .first()) as any;
    expect(originalRow.lifecycle_state).toBe('superseded');
    expect(skippedRow.lifecycle_state).toBe('skipped');
    expect(skippedRow.reason_code).toBe('skip');
    expect(skippedRow.supersedes_record_id).toBe(originalRecordId);
    expect(await tenantTable(db, tenantId, 'invoices').where({ client_id: fixture.clientId })).toHaveLength(0);

    // Skipped window leaves due listing
    expect(await findDueCandidateForPeriod(fixture.clientName, '2024-12-01')).toBeUndefined();

    // Restore brings it back as an edited revision and returns it to due listing
    const restoreResult = (await restoreRecurringServicePeriod(skipResult.skippedRecord.recordId)) as any;
    expect(restoreResult.actionError).toBeUndefined();
    expect(restoreResult.permissionError).toBeUndefined();
    expect(restoreResult.supersededRecord.lifecycleState).toBe('superseded');
    expect(restoreResult.restoredRecord.lifecycleState).toBe('edited');
    expect(restoreResult.restoredRecord.provenance).toMatchObject({
      kind: 'user_edited',
      reasonCode: 'restore',
      supersedesRecordId: skipResult.skippedRecord.recordId,
    });

    const restoredDue = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(restoredDue).toBeDefined();
    expect(restoredDue.members[0].recordId).toBe(restoreResult.restoredRecord.recordId);
  }, HOOK_TIMEOUT);

  it('T004: skip is refused when approved time exists at skip time, refused on a billed period, and refused without manage_future permission', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    const recordId = decCandidate.members[0].recordId as string;

    // 1. Permission guard without manage_future
    denyManageFuture = true;
    const deniedSkip = (await skipRecurringServicePeriod(recordId)) as any;
    expect(deniedSkip.permissionError).toContain('Permission denied');
    const deniedRestore = (await restoreRecurringServicePeriod(recordId)) as any;
    expect(deniedRestore.permissionError).toContain('Permission denied');
    denyManageFuture = false;

    // 2. Approved time arrives -> in-transaction probe refuses skip
    await logApprovedHours(fixture, '2024-12-12T10:00:00Z', 60);
    const refusedWithActivity = (await skipRecurringServicePeriod(recordId)) as any;
    expect(refusedWithActivity.actionError).toMatch(/approved billable activity/i);
    const stillGenerated = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: recordId })
      .first()) as any;
    expect(stillGenerated.lifecycle_state).toBe('generated');

    // 3. Bill the period -> domain guard refuses skip on a billed row
    const invoice = (await generateInvoiceForCycle(fixture.cycleIds.january)) as any;
    expect(invoice?.actionError).toBeUndefined();
    const billedRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ obligation_id: fixture.contractLineId, service_period_start: '2024-12-01' })
      .whereNotIn('lifecycle_state', ['superseded', 'archived'])
      .first()) as any;
    expect(billedRow.lifecycle_state).toBe('billed');

    const refusedBilled = (await skipRecurringServicePeriod(billedRow.record_id)) as any;
    expect(refusedBilled.actionError).toContain('Locked or billed service periods cannot be');
  }, HOOK_TIMEOUT);

  it('T005: late approved time dated inside a skipped window appears in getLateApprovedHourlyTime, rides the next invoice marked late, marks invoiced=true, and is not billed twice', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    const decRecordId = decCandidate.members[0].recordId as string;

    // Skip empty December window
    const skipped = (await skipRecurringServicePeriod(decRecordId)) as any;
    expect(skipped.skippedRecord.lifecycleState).toBe('skipped');

    // Later, approve time dated inside the skipped December window
    const lateEntry = await logApprovedHours(fixture, '2024-12-20T10:00:00Z', 60);

    // Late-time listing includes it
    const notices = (await getLateApprovedHourlyTime({ clientId: fixture.clientId })) as any[];
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      entryId: lateEntry.entry_id,
      disposition: 'next_invoice',
      closedPeriodStart: '2024-12-01',
      closedPeriodEnd: '2024-12-31',
      closedByInvoiceNumber: null,
      closedByInvoiceStatus: null,
      billableMinutes: 60,
    });

    // January's window (billed in February cycle) should NOT be flagged empty because carried late time rides it
    const janDue = await findDueCandidateForPeriod(fixture.clientName, '2025-01-01');
    expect(janDue).toBeDefined();
    expect(janDue.noBillableActivity).not.toBe(true);

    // Generate next invoice (February billing cycle covering Jan 2025 + carried Dec late time)
    const february = (await generateInvoiceForCycle(fixture.cycleIds.february)) as any;
    expect(february?.actionError).toBeUndefined();
    expect(Number(february.subtotal)).toBe(HOURLY_RATE_CENTS);

    const links = await tenantTable(db, tenantId, 'invoice_time_entries')
      .where({ invoice_id: february.invoice_id })
      .select('entry_id', 'item_id');
    expect(links.map((l: any) => l.entry_id)).toEqual([lateEntry.entry_id]);

    const charge = (await tenantTable(db, tenantId, 'invoice_charges')
      .where({ item_id: (links[0] as any).item_id })
      .first()) as any;
    expect(String(charge.description)).toMatch(/\(late time, service period 2024-12-01–2024-12-31\)/);

    const entryRow = (await tenantTable(db, tenantId, 'time_entries')
      .where({ entry_id: lateEntry.entry_id })
      .first()) as any;
    expect(entryRow.invoiced).toBe(true);

    // Late-time listing is now empty, and a second generation does not bill it again
    expect(await getLateApprovedHourlyTime({ clientId: fixture.clientId })).toEqual([]);
    await generateInvoiceForCycle(fixture.cycleIds.february).catch(() => undefined);
    const allLinks = await tenantTable(db, tenantId, 'invoice_time_entries')
      .where({ entry_id: lateEntry.entry_id })
      .select('invoice_id');
    expect(allLinks).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('T008: standalone period_total unreported usage window is not flagged noBillableActivity, previews USAGE_RECORDS_MISSING, and cannot be skipped while unreported', async () => {
    const fixture = await seedUsageClient({ measurementMode: 'period_total' });
    const decUsage = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decUsage).toBeDefined();
    expect(decUsage.noBillableActivity).not.toBe(true);
    expect(decUsage.members[0].noBillableActivity).not.toBe(true);

    const preview = await previewInvoiceForSelectionInput(decUsage.members[0].selectorInput);
    expect(preview.success).toBe(false);
    if (preview.success) throw new Error('expected preview failure');
    expect(preview.code).toBe('USAGE_RECORDS_MISSING');

    const recordId = decUsage.members[0].recordId as string;
    const skipResult = (await skipRecurringServicePeriod(recordId)) as any;
    expect(skipResult.actionError).toBeDefined();
    expect(skipResult.messageKey).toBe('msp/invoicing:automaticInvoices.skip.errors.usageRecordsMissing');

    const persistedRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: recordId })
      .first()) as any;
    expect(persistedRow.lifecycle_state).toBe('generated');
  }, HOOK_TIMEOUT);

  it('T009: standalone additive missing usage window is not flagged noBillableActivity, previews USAGE_RECORDS_MISSING, and cannot be skipped while missing usage', async () => {
    const fixture = await seedUsageClient({ measurementMode: 'additive' });
    const decUsage = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decUsage).toBeDefined();
    expect(decUsage.noBillableActivity).not.toBe(true);
    expect(decUsage.members[0].noBillableActivity).not.toBe(true);

    const preview = await previewInvoiceForSelectionInput(decUsage.members[0].selectorInput);
    expect(preview.success).toBe(false);
    if (preview.success) throw new Error('expected preview failure');
    expect(preview.code).toBe('USAGE_RECORDS_MISSING');

    const recordId = decUsage.members[0].recordId as string;
    const skipResult = (await skipRecurringServicePeriod(recordId)) as any;
    expect(skipResult.actionError).toBeDefined();
    expect(skipResult.messageKey).toBe('msp/invoicing:automaticInvoices.skip.errors.usageRecordsMissing');

    const persistedRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: recordId })
      .first()) as any;
    expect(persistedRow.lifecycle_state).toBe('generated');
  }, HOOK_TIMEOUT);

  it('T010: additive usage with ambiguous unassigned usage_tracking (attribution_excluded) is not flagged noBillableActivity and cannot be skipped', async () => {
    const fixture = await seedUsageClient({
      measurementMode: 'additive',
      withSecondSharedUsageLine: true,
    });

    await tenantTable(db, tenantId, 'usage_tracking').insert({
      tenant: tenantId,
      usage_id: uuidv4(),
      client_id: fixture.clientId,
      service_id: fixture.usageServiceId,
      contract_line_id: null,
      contract_line_source: 'unresolved',
      contract_line_unresolved_reason: 'ambiguous',
      usage_date: '2024-12-15T12:00:00Z',
      quantity: 5,
      invoiced: false,
      tax_region: 'US-NY',
    });

    const dueWork = (await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 50,
      dateRange: { from: '2024-12-01', to: '2025-03-01' },
      clientName: fixture.clientName,
    })) as any;
    expect(dueWork?.permissionError).toBeUndefined();
    const matchesLine = (member: any, lineId: string | undefined) =>
      Boolean(lineId) &&
      (member.contractLineId === lineId || String(member.scheduleKey ?? '').includes(lineId!));

    const decCandidate = (dueWork.invoiceCandidates ?? []).find(
      (c: any) =>
        c.windowStart === '2025-01-01' &&
        c.members.some((m: any) => matchesLine(m, fixture.usageLineId)),
    );
    expect(decCandidate).toBeDefined();
    expect(decCandidate.noBillableActivity).not.toBe(true);

    const usageMember = decCandidate.members.find(
      (m: any) => matchesLine(m, fixture.usageLineId),
    );
    expect(usageMember).toBeDefined();
    expect(usageMember.noBillableActivity).not.toBe(true);

    const skipResult = (await skipRecurringServicePeriod(usageMember.recordId)) as any;
    expect(skipResult.actionError).toBeDefined();
    expect(skipResult.messageKey).toBe('msp/invoicing:automaticInvoices.skip.errors.usageAttributionExcluded');

    const persistedRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: usageMember.recordId })
      .first()) as any;
    expect(persistedRow.lifecycle_state).toBe('generated');
  }, HOOK_TIMEOUT);

  it('T011: mixed Fixed + unreported Usage candidate leaves Usage unflagged, requires USAGE_RECORDS_MISSING_ACK_REQUIRED on generation, and succeeds when acknowledged', async () => {
    const fixture = await seedUsageClient({
      measurementMode: 'period_total',
      withFixedLine: true,
    });

    const dueWork = (await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 50,
      dateRange: { from: '2024-12-01', to: '2025-03-01' },
      clientName: fixture.clientName,
    })) as any;
    expect(dueWork?.permissionError).toBeUndefined();

    const matchesLine = (member: any, lineId: string | undefined) =>
      Boolean(lineId) &&
      (member.contractLineId === lineId || String(member.scheduleKey ?? '').includes(lineId!));

    // Invoice window 2025-01-01..2025-02-01 holds both Jan Fixed (advance) and Dec Usage (arrears)
    const mixedCandidate = (dueWork.invoiceCandidates ?? []).find(
      (c: any) =>
        c.windowStart === '2025-01-01' &&
        c.members.some((m: any) => matchesLine(m, fixture.fixedLineId)) &&
        c.members.some((m: any) => matchesLine(m, fixture.usageLineId)),
    );
    expect(mixedCandidate).toBeDefined();
    expect(mixedCandidate.noBillableActivity).not.toBe(true);

    const fixedMember = mixedCandidate.members.find((m: any) => matchesLine(m, fixture.fixedLineId));
    const usageMember = mixedCandidate.members.find((m: any) => matchesLine(m, fixture.usageLineId));
    expect(fixedMember.noBillableActivity).not.toBe(true);
    expect(usageMember.noBillableActivity).not.toBe(true);

    const selectorInputs = [fixedMember.selectorInput, usageMember.selectorInput];

    // 1. Direct generation without acknowledgement fails with USAGE_RECORDS_MISSING_ACK_REQUIRED
    const unackedGen = (await generateInvoiceForSelectionInputs(selectorInputs)) as any;
    expect(unackedGen?.actionError).toBeDefined();
    expect(unackedGen?.messageKey).toBe(USAGE_RECORDS_MISSING_ACK_REQUIRED_MESSAGE_KEY);
    expect(await tenantTable(db, tenantId, 'invoices').where({ client_id: fixture.clientId })).toHaveLength(0);

    // 2. Grouped recurring run without acknowledgement reports the ack-required failure and creates 0 invoices
    const unackedRun = (await generateGroupedInvoicesAsRecurringBillingRun({
      groupedTargets: [
        {
          groupKey: mixedCandidate.candidateKey,
          selectorInputs,
          billingCycleId: fixture.cycleIds.january,
        },
      ],
    })) as any;
    expect(unackedRun).toMatchObject({
      invoicesCreated: 0,
      failedCount: 1,
      failures: [
        expect.objectContaining({
          code: 'USAGE_RECORDS_MISSING',
          params: expect.objectContaining({
            acknowledgeRequired: 'true',
          }),
        }),
      ],
    });
    expect(await tenantTable(db, tenantId, 'invoices').where({ client_id: fixture.clientId })).toHaveLength(0);

    // 3. Retrying with acknowledgeUnreportedUsage: true succeeds and creates the Fixed invoice
    const ackedRun = (await generateGroupedInvoicesAsRecurringBillingRun({
      groupedTargets: [
        {
          groupKey: mixedCandidate.candidateKey,
          selectorInputs,
          billingCycleId: fixture.cycleIds.january,
        },
      ],
      acknowledgeUnreportedUsage: true,
    })) as any;
    expect(ackedRun).toMatchObject({
      invoicesCreated: 1,
      failedCount: 0,
      failures: [],
    });

    const createdInvoices = await tenantTable(db, tenantId, 'invoices').where({
      client_id: fixture.clientId,
    });
    expect(createdInvoices).toHaveLength(1);
    expect(Number((createdInvoices[0] as any).subtotal)).toBe(FIXED_RATE_CENTS);
  }, HOOK_TIMEOUT);

  it('parity 1 (inactive sibling line): probe and BillingEngine both treat unassigned work on the sole active line as uniquely assignable billable activity', async () => {
    const fixture = await seedClient('hourly');

    // Create a second hourly contract sharing the exact same service, then deactivate its contract line.
    const secondWizard = await createClientContractFromWizard({
      contract_name: 'Deactivated Sibling T&M Contract',
      description: 'Inactive sibling contract line sharing the hourly service',
      client_id: fixture.clientId,
      start_date: '2024-12-01',
      end_date: null,
      billing_frequency: 'monthly',
      enable_proration: false,
      fixed_services: [],
      hourly_services: [{ service_id: fixture.serviceId, hourly_rate: HOURLY_RATE_CENTS }],
      usage_services: [],
      po_required: false,
    });
    expect(secondWizard.contract_line_id).toBeDefined();
    await tenantTable(db, tenantId, 'contract_lines')
      .where({ contract_line_id: secondWizard.contract_line_id })
      .update({ is_active: false });

    // Log approved UNASSIGNED time (contract_line_id = null) in Dec 2024.
    const unassignedStart = new Date('2024-12-14T10:00:00Z');
    await createTestTimeEntry(db, tenantId, {
      work_item_id: fixture.ticketId,
      work_item_type: 'ticket',
      service_id: fixture.serviceId,
      user_id: fixture.techId,
      start_time: unassignedStart,
      end_time: new Date(unassignedStart.getTime() + 60 * 60_000),
      billable_duration: 60,
      approval_status: 'APPROVED',
      contract_line_id: null,
      tax_region: 'US-NY',
    });

    // Due-work probe must NOT flag Dec 2024 as noBillableActivity.
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decCandidate).toBeDefined();
    expect(decCandidate.noBillableActivity).not.toBe(true);
    expect(decCandidate.members[0].noBillableActivity).not.toBe(true);

    // BillingEngine preview agrees and bills the unassigned entry.
    const preview = await previewInvoiceForSelectionInput(decCandidate.members[0].selectorInput);
    expect(preview.success).toBe(true);
    if (!preview.success) throw new Error('expected preview success');
    expect(Number(preview.data.subtotal)).toBe(HOURLY_RATE_CENTS);

    // Skip guard agrees and refuses with hasBillableActivity.
    const skipResult = (await skipRecurringServicePeriod(decCandidate.members[0].recordId)) as any;
    expect(skipResult.actionError).toBeDefined();
    expect(skipResult.messageKey).toBe('msp/invoicing:automaticInvoices.skip.errors.hasBillableActivity');
  }, HOOK_TIMEOUT);

  it('parity 2 (contributed work via timeEntryWorkContext): unapproved contributed time blocks skip and approved contributed time counts as billable activity in both probe and BillingEngine', async () => {
    const fixture = await seedClient('hourly');
    const decCandidateBefore = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decCandidateBefore).toBeDefined();
    const decRecordId = decCandidateBefore.members[0].recordId as string;

    const syntheticWorkItemId = uuidv4();
    const contributedStart = new Date('2024-12-16T10:00:00Z');
    const contributedEntry = await createTestTimeEntry(db, tenantId, {
      work_item_id: syntheticWorkItemId,
      work_item_type: 'co_managed',
      service_id: fixture.serviceId,
      user_id: fixture.techId,
      start_time: contributedStart,
      end_time: new Date(contributedStart.getTime() + 60 * 60_000),
      billable_duration: 60,
      approval_status: 'SUBMITTED',
      contract_line_id: fixture.contractLineId,
      tax_region: 'US-NY',
    });

    try {
      registerTimeEntryWorkContributor({
        kind: 'test-contributed-work',
        workItemTypes: ['co_managed'],
        serves: async (t) => t === tenantId,
        fragment: (t) => ({
          sql: `
            SELECT
              ?::uuid AS tenant,
              ?::uuid AS entry_id,
              'co_managed'::text AS work_item_type,
              ?::uuid AS client_id,
              NULL::uuid AS billing_profile_id,
              'CM-101'::text AS ticket_number,
              'Contributed Support Ticket'::text AS ticket_title,
              NULL::text AS project_task_name,
              'Contributed Support Ticket'::text AS work_item_name,
              NULL::uuid AS source_tenant,
              'ticket'::text AS source_kind,
              ?::uuid AS source_id,
              NULL::uuid AS relationship_id
          `,
          bindings: [t, contributedEntry.entry_id, fixture.clientId, syntheticWorkItemId],
        }),
      });

      // Unapproved contributed time must block skip with hasUnapprovedBillableTime.
      const refusedUnapproved = (await skipRecurringServicePeriod(decRecordId)) as any;
      expect(refusedUnapproved.actionError).toBeDefined();
      expect(refusedUnapproved.messageKey).toBe(
        'msp/invoicing:automaticInvoices.skip.errors.hasUnapprovedBillableTime',
      );

      // Approve the contributed time entry.
      await tenantTable(db, tenantId, 'time_entries')
        .where({ entry_id: contributedEntry.entry_id })
        .update({ approval_status: 'APPROVED' });

      // Probe & due-work list treat approved contributed time as billable activity.
      const decCandidateAfter = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
      expect(decCandidateAfter).toBeDefined();
      expect(decCandidateAfter.noBillableActivity).not.toBe(true);
      expect(decCandidateAfter.members[0].noBillableActivity).not.toBe(true);

      // Skip guard refuses with hasBillableActivity.
      const refusedApproved = (await skipRecurringServicePeriod(decRecordId)) as any;
      expect(refusedApproved.actionError).toBeDefined();
      expect(refusedApproved.messageKey).toBe(
        'msp/invoicing:automaticInvoices.skip.errors.hasBillableActivity',
      );

      // BillingEngine preview agrees and bills the contributed time entry.
      const preview = await previewInvoiceForSelectionInput(
        decCandidateAfter.members[0].selectorInput,
      );
      expect(preview.success).toBe(true);
      if (!preview.success) throw new Error('expected preview success');
      expect(Number(preview.data.subtotal)).toBe(HOURLY_RATE_CENTS);
    } finally {
      resetTimeEntryWorkContributorsForTests();
    }
  }, HOOK_TIMEOUT);

  it('parity 3 (hourly line with configured Usage service): probe and BillingEngine both report usage_records_missing rather than empty when probing both hourly and usage', async () => {
    const fixture = await seedClient('hourly');

    // Attach an explicit Usage-configured service to the existing Hourly contract line.
    const serviceTypeId = uuidv4();
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: `MixedUsage Type ${serviceTypeId.slice(0, 8)}`,
      order_number: Math.floor(Math.random() * 1000000),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const usageServiceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: usageServiceId,
      service_name: 'Mixed Line Metered Storage',
      description: 'Usage service configured on an Hourly line',
      default_rate: USAGE_RATE_CENTS,
      unit_of_measure: 'unit',
      billing_method: 'per_unit',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null,
    });
    await tenantTable(db, tenantId, 'service_prices').insert({
      tenant: tenantId,
      service_id: usageServiceId,
      currency_code: 'USD',
      rate: USAGE_RATE_CENTS,
    });
    await assignServiceTaxRate({ db, tenantId, clientId: fixture.clientId } as any, '*', 'US-NY', {
      onlyUnset: true,
    });
    await tenantTable(db, tenantId, 'contract_line_services').insert({
      tenant: tenantId,
      contract_line_id: fixture.contractLineId,
      service_id: usageServiceId,
    });
    const usageConfigId = uuidv4();
    await tenantTable(db, tenantId, 'contract_line_service_configuration').insert({
      tenant: tenantId,
      config_id: usageConfigId,
      contract_line_id: fixture.contractLineId,
      service_id: usageServiceId,
      configuration_type: 'Usage',
      custom_rate: USAGE_RATE_CENTS,
    });
    await tenantTable(db, tenantId, 'contract_line_service_usage_config').insert({
      tenant: tenantId,
      config_id: usageConfigId,
      unit_of_measure: 'unit',
      enable_tiered_pricing: false,
      minimum_usage: 0,
      measurement_mode: 'period_total',
    });

    // Due-work list probes BOTH hourly and usage, so it must NOT flag Dec 2024 as noBillableActivity.
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(decCandidate).toBeDefined();
    expect(decCandidate.noBillableActivity).not.toBe(true);
    expect(decCandidate.members[0].noBillableActivity).not.toBe(true);

    // BillingEngine preview agrees: USAGE_RECORDS_MISSING (not NO_BILLABLE_ACTIVITY).
    const preview = await previewInvoiceForSelectionInput(decCandidate.members[0].selectorInput);
    expect(preview.success).toBe(false);
    if (preview.success) throw new Error('expected preview failure');
    expect(preview.code).toBe('USAGE_RECORDS_MISSING');

    // Skip guard agrees and refuses with usageRecordsMissing.
    const skipResult = (await skipRecurringServicePeriod(decCandidate.members[0].recordId)) as any;
    expect(skipResult.actionError).toBeDefined();
    expect(skipResult.messageKey).toBe(
      'msp/invoicing:automaticInvoices.skip.errors.usageRecordsMissing',
    );
  }, HOOK_TIMEOUT);

  it('parity 4 (late assigned vs unassigned approved time after skip): only assigned time carries forward onto the next invoice, matching dialog copy and probe', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    const decRecordId = decCandidate.members[0].recordId as string;

    const skipped = (await skipRecurringServicePeriod(decRecordId)) as any;
    expect(skipped.skippedRecord.lifecycleState).toBe('skipped');

    // First, insert ONLY late unassigned approved time dated inside skipped Dec 2024.
    const unassignedStart = new Date('2024-12-18T10:00:00Z');
    const lateUnassigned = await createTestTimeEntry(db, tenantId, {
      work_item_id: fixture.ticketId,
      work_item_type: 'ticket',
      service_id: fixture.serviceId,
      user_id: fixture.techId,
      start_time: unassignedStart,
      end_time: new Date(unassignedStart.getTime() + 60 * 60_000),
      billable_duration: 60,
      approval_status: 'APPROVED',
      contract_line_id: null,
      tax_region: 'US-NY',
    });

    // Neither getLateApprovedHourlyTime nor the probe treats unassigned time in a skipped window as carried.
    expect(await getLateApprovedHourlyTime({ clientId: fixture.clientId })).toEqual([]);
    const probeBeforeAssigned = await probeRecurringBillableActivity(db, tenantId, [
      {
        targetKey: 'jan-check',
        clientId: fixture.clientId,
        contractLineId: fixture.contractLineId,
        probeHourly: true,
        probeUsage: true,
        servicePeriodStart: '2025-01-01',
        servicePeriodEndExclusive: '2025-02-01',
      },
    ]);
    expect(probeBeforeAssigned.get('jan-check')).toBe('no_billable_activity');

    // Now also add late ASSIGNED approved time dated inside skipped Dec 2024.
    const lateAssigned = await logApprovedHours(fixture, '2024-12-19T10:00:00Z', 60);

    const notices = (await getLateApprovedHourlyTime({ clientId: fixture.clientId })) as any[];
    expect(notices.map((n) => n.entryId)).toEqual([lateAssigned.entry_id]);

    // Generating the next cycle bills ONLY the assigned entry; the unassigned entry stays uninvoiced.
    const february = (await generateInvoiceForCycle(fixture.cycleIds.february)) as any;
    expect(february?.actionError).toBeUndefined();
    expect(Number(february.subtotal)).toBe(HOURLY_RATE_CENTS);

    const links = await tenantTable(db, tenantId, 'invoice_time_entries')
      .where({ invoice_id: february.invoice_id })
      .select('entry_id');
    expect(links.map((l: any) => l.entry_id)).toEqual([lateAssigned.entry_id]);

    const assignedRow = (await tenantTable(db, tenantId, 'time_entries')
      .where({ entry_id: lateAssigned.entry_id })
      .first('invoiced')) as any;
    const unassignedRow = (await tenantTable(db, tenantId, 'time_entries')
      .where({ entry_id: lateUnassigned.entry_id })
      .first('invoiced')) as any;
    expect(assignedRow.invoiced).toBe(true);
    expect(unassignedRow.invoiced).toBe(false);
  }, HOOK_TIMEOUT);

  it('server refusals 4a–4d on skipRecurringServicePeriod return coded translated errors and leave the period unchanged', async () => {
    // 4a: Fixed-fee period refused with unsupportedChargeFamily
    const fixedFixture = await seedClient('fixed');
    const fixedDec = await findDueCandidateForPeriod(fixedFixture.clientName, '2024-12-01');
    const fixedRecordId = fixedDec.members[0].recordId as string;

    const refusedFixed = (await skipRecurringServicePeriod(fixedRecordId)) as any;
    expect(refusedFixed.actionError).toBeDefined();
    expect(refusedFixed.messageKey).toBe(
      'msp/invoicing:automaticInvoices.skip.errors.unsupportedChargeFamily',
    );
    expect(
      ((await tenantTable(db, tenantId, 'recurring_service_periods')
        .where({ record_id: fixedRecordId })
        .first('lifecycle_state')) as any).lifecycle_state,
    ).toBe('generated');

    // 4b: Un-ended hourly period (activity_window_end > tenantToday) refused with periodNotEnded
    const hourlyFixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(hourlyFixture.clientName, '2024-12-01');
    const decRecordId = decCandidate.members[0].recordId as string;
    const decRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: decRecordId })
      .first()) as any;
    const futureRecordId = uuidv4();
    await tenantTable(db, tenantId, 'recurring_service_periods').insert({
      ...decRow,
      record_id: futureRecordId,
      period_key: 'period:2099-01-01:2099-02-01',
      service_period_start: '2099-01-01',
      service_period_end: '2099-02-01',
      invoice_window_start: '2099-02-01',
      invoice_window_end: '2099-03-01',
      activity_window_start: '2099-01-01',
      activity_window_end: '2099-02-01',
    });

    const refusedFuture = (await skipRecurringServicePeriod(futureRecordId)) as any;
    expect(refusedFuture.actionError).toBeDefined();
    expect(refusedFuture.messageKey).toBe(
      'msp/invoicing:automaticInvoices.skip.errors.periodNotEnded',
    );
    expect(
      ((await tenantTable(db, tenantId, 'recurring_service_periods')
        .where({ record_id: futureRecordId })
        .first('lifecycle_state')) as any).lifecycle_state,
    ).toBe('generated');

    // 4c: Unapproved billable time in window refused with hasUnapprovedBillableTime
    const unapprovedStart = new Date('2024-12-15T10:00:00Z');
    await createTestTimeEntry(db, tenantId, {
      work_item_id: hourlyFixture.ticketId,
      work_item_type: 'ticket',
      service_id: hourlyFixture.serviceId,
      user_id: hourlyFixture.techId,
      start_time: unapprovedStart,
      end_time: new Date(unapprovedStart.getTime() + 60 * 60_000),
      billable_duration: 60,
      approval_status: 'SUBMITTED',
      contract_line_id: hourlyFixture.contractLineId,
      tax_region: 'US-NY',
    });

    const refusedUnapproved = (await skipRecurringServicePeriod(decRecordId)) as any;
    expect(refusedUnapproved.actionError).toBeDefined();
    expect(refusedUnapproved.messageKey).toBe(
      'msp/invoicing:automaticInvoices.skip.errors.hasUnapprovedBillableTime',
    );
    expect(
      ((await tenantTable(db, tenantId, 'recurring_service_periods')
        .where({ record_id: decRecordId })
        .first('lifecycle_state')) as any).lifecycle_state,
    ).toBe('generated');

    // 4d: Unresolved client (orphaned obligation_id) refused with clientUnresolved
    const orphanRecordId = uuidv4();
    const orphanObligationId = uuidv4();
    await tenantTable(db, tenantId, 'recurring_service_periods').insert({
      ...decRow,
      record_id: orphanRecordId,
      schedule_key: `schedule:${tenantId}:${orphanObligationId}:client:arrears`,
      obligation_id: orphanObligationId,
      period_key: 'period:2024-12-01:2025-01-01',
    });

    const refusedOrphan = (await skipRecurringServicePeriod(orphanRecordId)) as any;
    expect(refusedOrphan.actionError).toBeDefined();
    expect(refusedOrphan.messageKey).toBe(
      'msp/invoicing:automaticInvoices.skip.errors.clientUnresolved',
    );
    expect(
      ((await tenantTable(db, tenantId, 'recurring_service_periods')
        .where({ record_id: orphanRecordId })
        .first('lifecycle_state')) as any).lifecycle_state,
    ).toBe('generated');
  }, HOOK_TIMEOUT);

  it('skip -> restore -> invoice round-trip bills late work inside the restored period exactly once with no duplicate billing', async () => {
    const fixture = await seedClient('hourly');
    const decCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    const decRecordId = decCandidate.members[0].recordId as string;

    // 1. Skip the ended empty December period
    const skipResult = (await skipRecurringServicePeriod(decRecordId)) as any;
    expect(skipResult.skippedRecord.lifecycleState).toBe('skipped');

    // 2. Restore it back to due
    const restoreResult = (await restoreRecurringServicePeriod(
      skipResult.skippedRecord.recordId,
    )) as any;
    expect(restoreResult.restoredRecord.lifecycleState).toBe('edited');

    // 3. Record and approve billable work in December
    const entry = await logApprovedHours(fixture, '2024-12-22T14:00:00Z', 90);

    // 4. Generate the invoice for the restored December window (January billing cycle)
    const restoredCandidate = await findDueCandidateForPeriod(fixture.clientName, '2024-12-01');
    expect(restoredCandidate).toBeDefined();
    expect(restoredCandidate.noBillableActivity).not.toBe(true);

    const invoice = (await generateInvoiceForSelectionInputs([
      restoredCandidate.members[0].selectorInput,
    ])) as any;
    expect(invoice?.actionError).toBeUndefined();
    expect(invoice?.invoice_id).toBeDefined();
    expect(Number(invoice.subtotal)).toBe(Math.round(HOURLY_RATE_CENTS * 1.5));

    const restoredPeriodRow = (await tenantTable(db, tenantId, 'recurring_service_periods')
      .where({ record_id: restoreResult.restoredRecord.recordId })
      .first()) as any;
    expect(restoredPeriodRow.lifecycle_state).toBe('billed');

    const entryRow = (await tenantTable(db, tenantId, 'time_entries')
      .where({ entry_id: entry.entry_id })
      .first('invoiced')) as any;
    expect(entryRow.invoiced).toBe(true);

    // 5. Subsequent generation runs (same cycle or next cycle) must never bill this entry again
    await generateInvoiceForSelectionInputs([restoredCandidate.members[0].selectorInput]).catch(
      () => undefined,
    );
    await generateInvoiceForCycle(fixture.cycleIds.february).catch(() => undefined);

    const allLinks = await tenantTable(db, tenantId, 'invoice_time_entries')
      .where({ entry_id: entry.entry_id })
      .select('invoice_id');
    expect(allLinks).toHaveLength(1);
    expect((allLinks[0] as any).invoice_id).toBe(invoice.invoice_id);
  }, HOOK_TIMEOUT);

  it('ended contract: the final hourly period is empty only when no approved time falls in its covered days', async () => {
    const worked = await seedClient('hourly');
    const idle = await seedClient('hourly');
    const afterEnd = await seedClient('hourly');
    for (const fixture of [worked, idle, afterEnd]) {
      await endContracts(fixture.clientId, fixture.contractLineId, '2025-01-15');
    }
    await logApprovedHours(worked, '2025-01-10T10:00:00Z', 60);
    await logApprovedHours(afterEnd, '2025-01-20T10:00:00Z', 60);

    const finalWorked = await findDueCandidateForPeriod(worked.clientName, '2025-01-01');
    expect(finalWorked).toBeDefined();
    expect(finalWorked.canGenerate).toBe(true);
    expect(finalWorked.noBillableActivity).not.toBe(true);
    const refusedSkip = (await skipRecurringServicePeriod(finalWorked.members[0].recordId)) as any;
    expect(refusedSkip.actionError).toMatch(/approved billable activity/i);
    const billed = (await generateInvoiceForSelectionInputs([finalWorked.members[0].selectorInput])) as any;
    expect(billed?.actionError).toBeUndefined();
    const charges = await tenantTable(db, tenantId, 'invoices').where({ client_id: worked.clientId });
    expect(charges).toHaveLength(1);
    expect(Number((charges[0] as any).subtotal)).toBe(HOURLY_RATE_CENTS);

    const finalIdle = await findDueCandidateForPeriod(idle.clientName, '2025-01-01');
    expect(finalIdle.noBillableActivity).toBe(true);
    const idlePreview = await previewInvoiceForSelectionInput(finalIdle.members[0].selectorInput);
    expect(idlePreview).toMatchObject({ success: false, code: 'NO_BILLABLE_ACTIVITY' });

    // Work logged after the contract ended is not the ended contract's to bill.
    const finalAfterEnd = await findDueCandidateForPeriod(afterEnd.clientName, '2025-01-01');
    const afterEndPreview = await previewInvoiceForSelectionInput(finalAfterEnd.members[0].selectorInput);
    expect(afterEndPreview).toMatchObject({ success: false, code: 'NO_BILLABLE_ACTIVITY' });
    expect(finalAfterEnd.noBillableActivity).toBe(true);
    const skipped = (await skipRecurringServicePeriod(finalAfterEnd.members[0].recordId)) as any;
    expect(skipped.actionError).toBeUndefined();
  }, HOOK_TIMEOUT);

  it('ended contract: the final usage period shows its recorded usage, and missing usage is not empty', async () => {
    const used = await seedUsageClient({ measurementMode: 'additive' });
    const missing = await seedUsageClient({ measurementMode: 'additive' });
    for (const fixture of [used, missing]) {
      await endContracts(fixture.clientId, fixture.usageLineId, '2025-01-15');
    }
    await tenantTable(db, tenantId, 'usage_tracking').insert({
      tenant: tenantId,
      usage_id: uuidv4(),
      client_id: used.clientId,
      service_id: used.usageServiceId,
      contract_line_id: used.usageLineId,
      usage_date: '2025-01-10T00:00:00Z',
      quantity: 3,
      invoiced: false,
    });

    const finalUsed = await findDueCandidateForPeriod(used.clientName, '2025-01-01');
    expect(finalUsed.canGenerate).toBe(true);
    expect(finalUsed.noBillableActivity).not.toBe(true);
    const billed = (await generateInvoiceForSelectionInputs([finalUsed.members[0].selectorInput])) as any;
    expect(billed?.actionError).toBeUndefined();
    const invoices = await tenantTable(db, tenantId, 'invoices').where({ client_id: used.clientId });
    expect(Number((invoices[0] as any).subtotal)).toBe(3 * USAGE_RATE_CENTS);

    const finalMissing = await findDueCandidateForPeriod(missing.clientName, '2025-01-01');
    expect(finalMissing.noBillableActivity).not.toBe(true);
  }, HOOK_TIMEOUT);

});

/** Ends the client's assignments, as an operator setting an end date would, and rebuilds the schedule. */
async function endContracts(clientId: string, contractLineId: string, endDate: string) {
  await tenantTable(db, tenantId, 'client_contracts').where({ client_id: clientId }).update({ end_date: endDate });
  await db.transaction((trx) =>
    syncRecurringServicePeriodsForContractLine(trx, {
      tenant: tenantId,
      contractLineId,
      sourceRunPrefix: 'empty-window-ended',
    }));
}

async function ensureTenant(connection: Knex): Promise<string> {
  const existing = await tenantRows(connection).first<{ tenant: string }>('tenant');
  if (existing?.tenant) {
    return existing.tenant;
  }
  const newTenantId = uuidv4();
  await tenantRows(connection).insert({
    tenant: newTenantId,
    client_name: 'Empty Window Integration Tenant',
    email: 'empty-window@test.co',
    created_at: connection.fn.now(),
    updated_at: connection.fn.now(),
  });
  return newTenantId;
}
