import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import {
  addServiceToFixedPlan,
  createFixedPlanAssignment,
  createTestService,
  setupClientTaxConfiguration,
  type BillingFixtureContext,
} from '../../../../test-utils/billingTestHelpers';

/**
 * A provider draft's tax is on it when the saving action returns, and a draft
 * can be moved to a provider. Commits for real: the calculation refuses to run
 * inside a transaction.
 */

const state = vi.hoisted(() => ({
  db: null as any, tenant: '', userId: '', flagOn: true, permitted: true, userType: 'internal',
  /** Read narrowing applied to a quote once it is converted. */
  convertedQuoteRead: null as null | { selectedClientIds?: string[]; redactedFields?: string[] },
  failAudit: false,
}));

vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: state.userId, user_type: state.userType, roles: [] }, { tenant: state.tenant }, ...args),
  getSession: async () => ({ user: { id: state.userId, tenant: state.tenant } }),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: state.userId, user_type: state.userType, roles: [] }, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: async () => state.permitted,
}));
vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>();
  return {
    ...actual,
    resolveBundleNarrowingRulesForEvaluation: async (
      ...args: Parameters<typeof actual.resolveBundleNarrowingRulesForEvaluation>
    ) => {
      const { resource, record } = args[1];
      const rule = state.convertedQuoteRead;
      if (!rule || resource.action !== 'read' || record?.status !== 'converted') {
        return actual.resolveBundleNarrowingRulesForEvaluation(...args);
      }
      return [{
        id: 'converted-quote', resource: resource.type, action: resource.action, templateKey: 'selected_clients',
        selectedClientIds: [record.clientId as string], ...rule,
      }] as Awaited<ReturnType<typeof actual.resolveBundleNarrowingRulesForEvaluation>>;
    },
  };
});
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
  // The last write of a finalize or unfinalize: failing it rolls the whole transaction back.
  writeInvoiceAudit: async (...args: any[]) => {
    const actual = await importOriginal<typeof import('@alga-psa/db')>();
    if (state.failAudit && (args[2] === 'invoice_finalized' || args[2] === 'invoice_unfinalized')) {
      throw new Error('audit unavailable');
    }
    return (actual.writeInvoiceAudit as any)(...args);
  },
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => state.flagOn,
}));

import { listInvoiceAuditHistory, withTransaction } from '@alga-psa/db';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { markInvoiceTaxPending } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { finalizeInvoiceWithKnex, unfinalizeInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { registerTaxProviderCommitHandler } from '@alga-psa/billing/lib/tax-provider/registerCommitHandler';
import { registerTaxProviderReopenHandler } from '@alga-psa/billing/lib/tax-provider/registerReopenHandler';
import {
  checkTaxProviderReopenBeforeUnfinalize,
  queueTaxProviderReopen,
} from '@alga-psa/billing/lib/tax-provider/queueReopen';
import { TaxProviderError } from '@alga-psa/billing/lib/tax-provider/errors';
import { registerTaxProviderRefundHandler } from '@alga-psa/billing/lib/tax-provider/registerRefundHandler';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { postConsumedRefundCorrection } from '@alga-psa/billing/services/algapay/consumedRefundCorrection';
import { registerWorkflowInvoiceTaxCalculator } from '@alga-psa/shared/workflow/runtime/registries/workflowInvoiceTaxRegistry';
import { convertQuoteToDraftInvoice as convertInWorkflow } from '@alga-psa/shared/workflow/runtime/actions/businessOperations/crmWorkerDal';
import { buildContractCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import { materializeContractCadenceServicePeriodsForContract } from '@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization';
import { generateInvoiceForNormalizedSelectionInputs } from '@alga-psa/billing/actions/invoiceGeneration';
import Invoice from '@alga-psa/billing/models/invoice';
import { generateManualInvoice, updateManualInvoice } from '@alga-psa/billing/actions/manualInvoiceActions';
import { addManualItemsToInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { convertQuoteToBoth, convertQuoteToInvoice } from '@alga-psa/billing/actions/quoteActions';
import { validateInvoiceFinalizationInternal } from '@alga-psa/billing/actions/taxSourceActions';
import {
  moveDraftInvoiceToTaxProvider,
  recalculateDraftInvoiceProviderTax,
} from '@alga-psa/billing/actions/taxProviderInvoiceActions';
import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import { calculateTaxAfterCommit } from '@alga-psa/billing/lib/tax-provider/calculateAfterCommit';
import { runTaxProviderOperations } from '@alga-psa/billing/lib/tax-provider/operationWorker';
import { registerTaxProviderCalculateHandler } from '@alga-psa/billing/lib/tax-provider/registerCalculateHandler';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import type {
  TaxProvider,
  TaxProviderDocumentInput,
  TaxProviderRefundInput,
} from '@alga-psa/billing/lib/tax-provider/types';

let db: Knex;
const tenant = uuidv4();
const userId = uuidv4();
let taxRateId: string;
let ratedService: string;
let unratedService: string;

/** The fake at 10% (or a test-selected date schedule), recording each call, with a way to hold or break one. */
let rateByDate: ((date: string) => number) | null = null;
const fake = createFakeTaxProvider({
  rateForDate: (date) => (rateByDate ? rateByDate(date) : 10),
});
let calls: TaxProviderDocumentInput[] = [];
let hold: Promise<void> | null = null;
let holdCommit: Promise<void> | null = null;
let explode = false;
let explodeCheckReopen: unknown = null;
let explodeReopen: unknown = null;
let beforeReopen: (() => void) | null = null;
let commits: string[] = [];
let checkReopens: string[] = [];
let reopens: string[] = [];
let refunds: TaxProviderRefundInput[] = [];
const unregister = registerTaxProvider({
  id: 'fake',
  async forTenant(forTenant): Promise<TaxProvider> {
    const provider = await fake.definition.forTenant(forTenant);
    return {
      ...provider,
      async commit(ref) {
        commits.push(ref.documentCode);
        const held = holdCommit;
        holdCommit = null;
        await held;
        return provider.commit(ref);
      },
      async checkReopen(ref) {
        checkReopens.push(ref.documentCode);
        if (explodeCheckReopen) {
          const error = explodeCheckReopen;
          explodeCheckReopen = null;
          throw error;
        }
        return provider.checkReopen(ref);
      },
      async reopen(ref) {
        reopens.push(ref.documentCode);
        const hook = beforeReopen;
        beforeReopen = null;
        hook?.();
        if (explodeReopen) {
          const error = explodeReopen;
          explodeReopen = null;
          throw error;
        }
        return provider.reopen(ref);
      },
      async refund(input) {
        refunds.push(input);
        return provider.refund(input);
      },
      async calculate(input) {
        calls.push(input);
        if (explode) throw new TypeError('unexpected');
        const held = hold;
        hold = null;
        await held;
        return provider.calculate(input);
      },
    };
  },
});

const fixtures = (clientId: string) => ({
  db, tenantId: tenant, clientId,
  createEntity: async () => { throw new Error('not used'); },
}) as unknown as BillingFixtureContext;

async function insertClient() {
  const clientId = uuidv4();
  const profileId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `C ${clientId.slice(0, 8)}` });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true,
  });
  await setupClientTaxConfiguration(fixtures(clientId), { clientId });
  // The helper rates every unrated service; this one has to stay without a rate.
  await db('service_catalog').where({ tenant, service_id: unratedService ?? null }).update({ tax_rate_id: null });
  const location = async (city: string, billing: boolean) => {
    const locationId = uuidv4();
    await db('client_locations').insert({
      tenant, location_id: locationId, client_id: clientId, address_line1: '1 Main St', city, country_code: 'US',
      country_name: 'United States', is_billing_address: billing, is_default: billing,
      email: 'billing@example.invalid',
    });
    return locationId;
  };
  return { clientId, profileId, albany: await location('Albany', true), buffalo: await location('Buffalo', false) };
}
type Client = Awaited<ReturnType<typeof insertClient>>;

async function service(name: string, rate: number, rated = true) {
  const serviceId = await createTestService(fixtures(''), {
    service_name: `${name} ${uuidv4().slice(0, 6)}`, billing_method: 'fixed', default_rate: rate,
    tax_rate_id: rated ? taxRateId : null,
  });
  return serviceId;
}

/**
 * A January contract: a two-service bundle at Albany, a line at Buffalo and 10%
 * off the contract.
 */
async function recurringWorld() {
  const client = await insertClient();
  const contractId = uuidv4();
  const clientContractId = uuidv4();
  const common = {
    contractId, clientContractId, clientId: client.clientId, startDate: '2026-01-01', endDate: null,
    billingFrequency: 'monthly' as const, cadenceOwner: 'contract' as const, billingTiming: 'advance' as const,
    enableProration: false,
  };
  const context = fixtures(client.clientId);
  const bundle = await createFixedPlanAssignment(context, await service('Monitoring', 6000), {
    ...common, planName: 'Bundle', baseRateCents: 10000,
  });
  await addServiceToFixedPlan(context, bundle.contractLineId, await service('Backup', 4000));
  const branch = await createFixedPlanAssignment(context, await service('Branch support', 20000), {
    ...common, planName: 'Branch', baseRateCents: 20000,
  });
  for (const [lineId, locationId] of [
    [bundle.contractLineId, client.albany], [branch.contractLineId, client.buffalo],
  ]) {
    await db('contract_lines').where({ tenant, contract_line_id: lineId }).update({ location_id: locationId });
  }
  const discountId = uuidv4();
  await db('discounts').insert({
    tenant, discount_id: discountId, discount_name: 'Loyalty', discount_type: 'percentage', value: 0.1,
    start_date: '2025-01-01', is_active: true,
  });
  await db('contract_line_discounts').insert({
    tenant, discount_id: discountId, contract_line_id: bundle.contractLineId, client_contract_id: clientContractId,
  });
  await db.transaction((trx) => materializeContractCadenceServicePeriodsForContract(trx, {
    tenant, contractId, sourceRunPrefix: 'tax-after-commit',
  }));

  const generate = () => generateInvoiceForNormalizedSelectionInputs({
    user: { user_id: userId, user_type: 'internal', tenant } as never,
    tenant,
    knex: db,
    normalizedSelectorInputs: [bundle, branch].map((line) => buildContractCadenceDueSelectionInput({
      clientId: client.clientId, contractId, contractLineId: line.contractLineId,
      windowStart: '2026-01-01T00:00:00Z', windowEnd: '2026-02-01T00:00:00Z',
    })),
  });
  return { ...client, generate };
}

async function saved(invoiceId: string) {
  const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
  const charges = await db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('net_amount', 'desc');
  const document = await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).first();
  const operations = await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId });
  const ledger = await db('transactions').where({ tenant, invoice_id: invoiceId });
  return {
    invoice,
    charges,
    document,
    operations,
    queued: operations.map((op) => [op.operation, op.status]),
    header: [Number(invoice.tax), Number(invoice.total_amount)],
    ledger: ledger.reduce((sum, row) => sum + Number(row.amount), 0),
  };
}

async function manualInvoice(clientId: string, items: Array<Record<string, unknown>>) {
  const result = await generateManualInvoice({
    clientId,
    items: items.map((item) => ({ quantity: 1, description: 'Line', ...item })) as any,
  });
  if (!result.success) throw new Error((result as { message: string }).message);
  return result.invoice;
}
const oneLine = () => [{ service_id: ratedService, rate: 10000 }];

/** A draft saved while no provider was chosen. */
async function internalDraft(items: Array<Record<string, unknown>> = oneLine(), client?: Client) {
  const owner = client ?? await insertClient();
  await db('tenant_settings').where({ tenant }).update({ default_tax_provider: null });
  try {
    return { ...owner, invoiceId: (await manualInvoice(owner.clientId, items)).invoice_id };
  } finally {
    await db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });
  }
}

/** The records that make an invoice the source of an AlgaPay refund correction. */
async function recordAlgaPayAdjustment(invoiceId: string) {
  const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
  const amount = Number(invoice.total_amount);
  const currency = invoice.currency_code;
  const connection_id = uuidv4();
  const provider = { merchant_ref: 'merchant', provider: 'stripe' };
  await db('algapay_connections').insert({ tenant, connection_id, installation_ref: tenant, tenant_ref: tenant });
  const [mapping] = await db('algapay_merchant_mappings')
    .insert({ tenant, connection_id, ...provider }).returning('mapping_id');
  await db('algapay_invoice_delegations').insert({
    tenant, connection_id, ...mapping, ...provider, invoice_id: invoiceId,
  });
  const [payment] = await db('invoice_payments').insert({
    tenant, invoice_id: invoiceId, amount, payment_method: 'algapay', status: 'completed',
  }).returning('payment_id');
  const applied = { amount_minor: amount, currency_code: currency, applied_at: db.fn.now() };
  await db('algapay_transaction_identities').insert({
    tenant, connection_id, transaction_id: 'refunded-transaction', transaction_kind: 'payment', ...applied,
  });
  await db('algapay_allocation_identities').insert({
    tenant, connection_id, allocation_id: 'refunded-allocation', transaction_id: 'refunded-transaction',
    invoice_id: invoiceId, alga_payment_id: payment.payment_id, ...applied,
  });
  const profile = await db('client_billing_profiles')
    .where({ tenant, client_id: invoice.client_id, is_default: true }).first('billing_profile_id');
  await db('algapay_adjustments').insert({
    tenant, connection_id, source_invoice_id: invoiceId, source_payment_id: payment.payment_id,
    source_transaction_id: 'refunded-transaction', source_allocation_id: 'refunded-allocation',
    client_id: invoice.client_id, billing_profile_id: profile.billing_profile_id, currency_code: currency,
    mode: 'refund', reason: 'Service correction', actor_user_id: userId,
    gross_minor: amount, cash_minor: amount, credit_minor: 0,
    discounted_base_minor: amount, discount_minor: 0, tax_minor: 0,
    quote_version: 'v1', submission_key: invoiceId, payload_fingerprint: 'fixture',
  });
}

const gate = (invoiceId: string) => validateInvoiceFinalizationInternal(db, tenant, invoiceId);
const NOT_CURRENT = { canFinalize: false, code: 'tax_provider_not_current' };

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  Object.assign(state, { db, tenant, userId });
  await db('tenants').insert({
    tenant, client_name: 'Tax after commit', email: `tac-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `tac-${userId.slice(0, 8)}`,
    email: `tac-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
  await db('next_number').insert({ tenant, entity_type: 'INVOICE', prefix: 'TAC-' });
  await db('tenant_settings').insert({ tenant, default_tax_provider: 'fake' }).onConflict('tenant').merge();
  taxRateId = await setupClientTaxConfiguration(fixtures((await (async () => {
    const clientId = uuidv4();
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Seed' });
    return clientId;
  })())), { taxPercentage: 8 });
  ratedService = await service('Rated', 10000);
  unratedService = await service('Unrated', 5000, false);
}, 600_000);

beforeEach(async () => {
  calls = [];
  commits = [];
  checkReopens = [];
  reopens = [];
  refunds = [];
  rateByDate = null;
  state.failAudit = false;
  hold = null;
  holdCommit = null;
  explode = false;
  explodeCheckReopen = null;
  explodeReopen = null;
  beforeReopen = null;
  Object.assign(state, { flagOn: true, permitted: true, userType: 'internal', convertedQuoteRead: null });
  fake.setFault(null);
});

afterAll(async () => {
  unregister();
  registerWorkflowInvoiceTaxCalculator(undefined);
  await db?.destroy();
});

describe('recurring generation, which owns the outer transaction', () => {
  it('taxes each line of a bundle, a discount, a credit and two locations', async () => {
    const world = await recurringWorld();

    const generated = (await world.generate())!;

    // The returned view is the invoice as it stands after the calculation.
    expect([Number(generated.tax), Number(generated.total_amount)])
      .toEqual((await saved(generated.invoice_id)).header);
    expect(Number(generated.tax)).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);

    // A contract line cannot be negative, so the credit is added to the draft.
    await addManualItemsToInvoice(generated.invoice_id, [
      { service_id: ratedService, quantity: 1, rate: -3000, description: 'Service credit' } as any,
    ]);
    const invoice = generated;
    const after = await saved(invoice.invoice_id);
    expect(after.document.status).toBe('calculated');
    expect(calls).toHaveLength(2);
    const { lines } = calls[1];
    // The bundle is sent as its two services, never as the parent. The discount
    // and the credit are not lines: they come off the amounts that are taxed.
    expect(lines.map((line) => [line.amount, line.address?.city]).sort()).toEqual([
      [16000, 'Buffalo'], [3200, 'Albany'], [4800, 'Albany'],
    ].sort());
    expect(after.charges.filter((charge) => charge.is_discount).map((charge) => Number(charge.net_amount)))
      .toEqual([-3000, -3000]);
    for (const charge of after.charges) {
      const expected = lines
        .filter((line) => line.itemId === charge.item_id && !line.isExempt)
        .reduce((sum, line) => sum + Math.round(line.amount / 10), 0);
      expect(Number(charge.tax_amount), charge.description).toBe(expected);
    }
    const details = await db('invoice_charge_fixed_details as f')
      .whereIn('f.item_detail_id', lines.map((line) => line.lineId))
      .andWhere('f.tenant', tenant);
    for (const detail of details) {
      const line = lines.find((entry) => entry.lineId === detail.item_detail_id)!;
      expect(Number(detail.tax_amount)).toBe(line.isExempt ? 0 : Math.round(line.amount / 10));
    }
    const lineTax = after.charges.reduce((sum, charge) => sum + Number(charge.tax_amount), 0);
    expect(lineTax).toBe(2400);
    expect(after.header).toEqual([2400, 26400]);
    expect(after.ledger).toBe(after.header[1]);
    expect(await gate(invoice.invoice_id)).toEqual({ canFinalize: true });
  }, 120_000);

  it('saves a pending, unfinalizable draft with its queued operation while the provider is down', async () => {
    const world = await recurringWorld();
    fake.setFault('down');

    const invoice = (await world.generate())!;

    const after = await saved(invoice.invoice_id);
    expect([after.document.status, after.header[0], Number(invoice.tax)]).toEqual(['pending', 0, 0]);
    expect(after.queued).toEqual([['calculate', 'pending']]);
    expect(await gate(invoice.invoice_id)).toMatchObject(NOT_CURRENT);
  }, 120_000);

  it('returns the view already in hand when the re-read after commit fails', async () => {
    const world = await recurringWorld();
    const read = Invoice.getFullInvoiceById;
    const reads = vi.spyOn(Invoice, 'getFullInvoiceById')
      .mockImplementationOnce((...args) => read.apply(Invoice, args))
      .mockRejectedValueOnce(new Error('connection lost'));
    try {
      const generated = (await world.generate())!;

      expect(reads).toHaveBeenCalledTimes(2);
      // Read inside the transaction, before the provider answered.
      expect(Number(generated.tax)).toBe(0);
      expect((await saved(generated.invoice_id)).header[0]).toBeGreaterThan(0);
    } finally {
      reads.mockRestore();
    }
  }, 120_000);

  /** A free contract line whose client finalizes zero-dollar invoices. */
  async function zeroDollarWorld() {
    const client = await insertClient();
    const contractId = uuidv4();
    const line = await createFixedPlanAssignment(fixtures(client.clientId), await service('Free', 0), {
      contractId, clientId: client.clientId, startDate: '2026-01-01', endDate: null, baseRateCents: 0,
      cadenceOwner: 'contract', billingTiming: 'advance', enableProration: false,
    });
    await db('client_billing_settings').insert({
      tenant, client_id: client.clientId, zero_dollar_invoice_handling: 'finalized',
      suppress_zero_dollar_invoices: false,
    });
    await db.transaction((trx) => materializeContractCadenceServicePeriodsForContract(trx, {
      tenant, contractId, sourceRunPrefix: 'tax-zero',
    }));
    const generate = () => generateInvoiceForNormalizedSelectionInputs({
      user: { user_id: userId, user_type: 'internal', tenant } as never,
      tenant,
      knex: db,
      normalizedSelectorInputs: [buildContractCadenceDueSelectionInput({
        clientId: client.clientId, contractId, contractLineId: line.contractLineId,
        windowStart: '2026-01-01T00:00:00Z', windowEnd: '2026-02-01T00:00:00Z',
      })],
    });
    return { ...client, generate };
  }

  it('finalizes a zero-dollar provider invoice after its tax, and queues the commit', async () => {
    const world = await zeroDollarWorld();

    const generated = (await world.generate())!;

    const after = await saved(generated.invoice_id);
    expect(after.invoice.finalized_at).not.toBeNull();
    expect(generated.status).toBe(after.invoice.status);
    expect(after.queued).toEqual(expect.arrayContaining([['commit', 'pending']]));
    expect(after.queued.filter(([operation]) => operation === 'commit')).toHaveLength(1);
    expect(commits).toEqual([]);
  }, 120_000);

  it('keeps a zero-dollar provider draft, with the reason, while the provider is down', async () => {
    const world = await zeroDollarWorld();
    fake.setFault('down');

    const generated = (await world.generate())!;

    const after = await saved(generated.invoice_id);
    expect([after.invoice.status, after.invoice.finalized_at]).toEqual(['draft', null]);
    expect(after.queued).toEqual([['calculate', 'pending']]);
    const reason = 'Cannot finalize: tax has not been calculated for this invoice yet.';
    const history = () => listInvoiceAuditHistory(db, tenant, generated.invoice_id);
    expect(await history()).toEqual([
      expect.objectContaining({ operation: 'invoice_auto_finalize_refused', reason }),
    ]);

    // The reason outlives the calculation that later succeeds.
    fake.setFault(null);
    await calculateTaxAfterCommit(db, tenant, generated.invoice_id);
    expect((await saved(generated.invoice_id)).document.status).toBe('calculated');
    expect((await history())[0].reason).toBe(reason);
  }, 120_000);

  // On main too: the finalize inside the generating transaction validates on
  // another connection, which cannot see the invoice yet. Left as it was.
  it('rolls back a zero-dollar auto-finalize without a provider', async () => {
    const world = await zeroDollarWorld();
    await db('tenant_settings').where({ tenant }).update({ default_tax_provider: null });
    try {
      await expect(world.generate()).rejects.toThrow('Invoice not found');
    } finally {
      await db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });
    }

    expect(await db('invoices').where({ tenant, client_id: world.clientId })).toEqual([]);
    expect(calls).toHaveLength(0);
  }, 120_000);
});

describe('finalizing a provider invoice', () => {
  let removeCommitHandler: () => void;
  let removeCalculateHandler: () => void;
  let removeRefundHandler: () => void;
  beforeAll(() => {
    removeCalculateHandler = registerTaxProviderCalculateHandler();
    removeCommitHandler = registerTaxProviderCommitHandler();
    removeRefundHandler = registerTaxProviderRefundHandler();
  });
  afterAll(() => {
    removeCalculateHandler();
    removeCommitHandler();
    removeRefundHandler();
  });

  const draft = async (items: Array<Record<string, unknown>> = oneLine()) => {
    const { clientId } = await insertClient();
    return (await manualInvoice(clientId, items)).invoice_id as string;
  };
  const finalize = (invoiceId: string, extraOptions: { originalInvoiceId?: string | null } = {}) =>
    finalizeInvoiceWithKnex(invoiceId, db, tenant, userId, {
      internalValidation: true,
      skipAutoApply: true,
      ...extraOptions,
    });
  const commitOperations = async (invoiceId: string) => (await db('tax_provider_operations')
    .where({ tenant, invoice_id: invoiceId, operation: 'commit' }));
  const refundOperations = async (invoiceId: string) => (await db('tax_provider_operations')
    .where({ tenant, invoice_id: invoiceId, operation: 'refund' }));
  const runWorker = async () => {
    await db('tax_provider_operations').where({ tenant, status: 'pending' }).update({ next_attempt_at: db.fn.now() });
    return runTaxProviderOperations(db, tenant);
  };
  const markStale = (trx: Knex.Transaction, invoiceId: string) =>
    markInvoiceTaxPending(trx, tenant, { invoiceId, provider: 'fake' });
  const expectUnfinalized = async (invoiceId: string) => {
    const after = await saved(invoiceId);
    expect([after.invoice.status, after.invoice.finalized_at]).toEqual(['draft', null]);
    expect(await commitOperations(invoiceId)).toEqual([]);
  };

  it.each(['pending', 'failed', 'stale'])('is refused while the tax is %s', async (state_) => {
    if (state_ === 'pending') fake.setFault('down');
    const invoiceId = await draft();
    if (state_ === 'failed') {
      await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId })
        .update({ status: 'failed', last_error: 'Bad address.' });
    }
    if (state_ === 'stale') await db.transaction((trx) => markStale(trx, invoiceId));

    await expect(finalize(invoiceId)).rejects.toThrow('Cannot finalize: tax');
    await expectUnfinalized(invoiceId);
  }, 120_000);

  it('is refused under the lock when the draft goes stale after the first check', async () => {
    const invoiceId = await draft();
    expect(await gate(invoiceId)).toEqual({ canFinalize: true });
    let finalizing!: Promise<unknown>;

    // An edit holds the billing lock; the finalize passes its preflight on the
    // committed state and then waits behind it.
    await db.transaction(async (trx) => {
      await lockTenantBilling(trx, tenant);
      finalizing = finalize(invoiceId).catch((error: Error) => error);
      await vi.waitFor(async () => {
        const { rows } = await db.raw(
          "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        expect(rows[0].waiting).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 50 });
      await markStale(trx, invoiceId);
    });

    expect(await finalizing).toMatchObject({ message: expect.stringContaining('Cannot finalize: tax') });
    await expectUnfinalized(invoiceId);
  }, 120_000);

  it('queues one commit without calling the provider', async () => {
    const invoiceId = await draft();

    await finalize(invoiceId);

    expect(await commitOperations(invoiceId)).toEqual([
      expect.objectContaining({ status: 'pending', provider: 'fake', document_code: invoiceId }),
    ]);
    expect(commits).toEqual([]);
    await expect(finalize(invoiceId)).rejects.toThrow('already finalized');
    expect(await commitOperations(invoiceId)).toHaveLength(1);
  }, 120_000);

  it('leaves no commit when the finalize rolls back', async () => {
    const invoiceId = await draft();
    state.failAudit = true;

    await expect(finalize(invoiceId)).rejects.toThrow('audit unavailable');

    await expectUnfinalized(invoiceId);
  }, 120_000);

  it('ends with one committed document when the response to commit is lost', async () => {
    const invoiceId = await draft();
    await finalize(invoiceId);
    await runWorker(); // earlier tests' commits
    const second = await draft();
    await finalize(second);
    fake.setFault('lost_response', { times: 1 });

    await runWorker();
    expect((await commitOperations(second))[0].status).toBe('pending');
    expect((await saved(second)).document.status).toBe('calculated');
    await runWorker();

    expect((await commitOperations(second))[0].status).toBe('succeeded');
    expect(commits.filter((code) => code === second)).toHaveLength(2);
    expect(fake.documents(tenant).get(second)?.status).toBe('committed');
    const { document } = await saved(second);
    expect(document.status).toBe('committed');
    expect(document.committed_at).not.toBeNull();
  }, 120_000);

  it.each(['needs_attention', 'pending'])('runs the commit past an earlier calculation left %s', async (status) => {
    const invoiceId = await draft();
    // The immediate attempt wrote the tax; the queued one was refused, or is backing off.
    await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId })
      .update({ status, next_attempt_at: db.raw("now() + interval '1 hour'") });

    await finalize(invoiceId);
    await runTaxProviderOperations(db, tenant);

    expect((await saved(invoiceId)).queued.sort()).toEqual([['calculate', 'cancelled'], ['commit', 'succeeded']]);
    expect((await saved(invoiceId)).document.status).toBe('committed');
  }, 120_000);

  it('does not mark a newer input version committed when the commit runs late', async () => {
    const invoiceId = await draft();
    await finalize(invoiceId);
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId })
      .update({ input_version: db.raw('input_version + 1') });

    await runWorker();

    expect((await commitOperations(invoiceId))[0].status).toBe('succeeded');
    expect((await saved(invoiceId)).document.status).toBe('calculated');
  }, 120_000);

  it('commits although the invoice and its document row are gone by then', async () => {
    const invoiceId = await draft();
    await finalize(invoiceId);
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).del();

    await runWorker();

    expect((await commitOperations(invoiceId))[0].status).toBe('succeeded');
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it('queues a refund (not commit) for an unlinked negative manual invoice and commits the return at the credit note date', async () => {
    const invoiceId = await draft([{ service_id: ratedService, rate: -5000 }]);
    await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ invoice_date: '2026-10-20' });
    // Leave the earlier draft calculate pending to prove finalize cancels it.
    await db('tax_provider_operations').where({ tenant, invoice_id: invoiceId, operation: 'calculate' })
      .update({ status: 'pending', next_attempt_at: db.raw("now() + interval '1 hour'") });

    await finalize(invoiceId);

    const afterFinalize = await saved(invoiceId);
    expect(afterFinalize.invoice.invoice_type).toBe('credit_note');
    expect(await commitOperations(invoiceId)).toEqual([]);
    expect(await refundOperations(invoiceId)).toEqual([
      expect.objectContaining({ status: 'pending', provider: 'fake', document_code: `${invoiceId}:refund` }),
    ]);
    expect(afterFinalize.queued.sort()).toEqual([['calculate', 'cancelled'], ['refund', 'pending']]);
    expect(refunds).toEqual([]);
    const headerBeforeWorker = afterFinalize.header;
    const creditsBeforeWorker = await db('credit_tracking').where({ tenant, client_id: afterFinalize.invoice.client_id });

    await runWorker();

    expect(await refundOperations(invoiceId)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(refunds.filter((input) => input.documentCode === `${invoiceId}:refund`)).toEqual([
      expect.objectContaining({
        documentCode: `${invoiceId}:refund`,
        documentDate: '2026-10-20',
        taxDate: '2026-10-20',
        taxDateSource: 'credit_note',
        originalDocumentCode: null,
        lines: [expect.objectContaining({ amount: 5000, isExempt: false })],
      }),
    ]);
    // Distinct refund code does not collide with the earlier draft SalesInvoice under invoiceId.
    expect(fake.documents(tenant).get(invoiceId)?.kind).toBe('invoice');
    expect(fake.documents(tenant).get(`${invoiceId}:refund`)).toMatchObject({
      kind: 'refund',
      status: 'committed',
      calculation: expect.objectContaining({ totalAmount: -5000, taxableAmount: -5000, taxAmount: -500 }),
    });
    const afterWorker = await saved(invoiceId);
    expect(afterWorker.document).toMatchObject({
      status: 'committed',
      document_code: `${invoiceId}:refund`,
      total_amount: '-5000',
      taxable_amount: '-5000',
      tax_amount: '-500',
      tax_date: '2026-10-20',
      tax_date_source: 'credit_note',
      original_document_code: null,
    });
    expect(afterWorker.document.committed_at).not.toBeNull();
    expect(await db('tax_provider_line_results').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
    // Finalized invoice header and credit_tracking are untouched by the async worker.
    expect(afterWorker.header).toEqual(headerBeforeWorker);
    expect(await db('credit_tracking').where({ tenant, client_id: afterFinalize.invoice.client_id }))
      .toEqual(creditsBeforeWorker);
  }, 120_000);

  it('uses the original invoice tax date (and earlier rate) when finalizing a linked credit note', async () => {
    rateByDate = (date) => (date >= '2026-10-01' ? 10 : 6);
    const { clientId } = await insertClient();
    const orig = await manualInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    await db('invoices').where({ tenant, invoice_id: orig.invoice_id }).update({ invoice_date: '2026-06-15' });
    await recalculateDraftInvoiceProviderTax(orig.invoice_id);
    await finalize(orig.invoice_id);
    await runWorker();
    expect(fake.documents(tenant).get(orig.invoice_id)).toMatchObject({
      kind: 'invoice',
      status: 'committed',
      calculation: expect.objectContaining({ taxAmount: 600 }),
    });

    const creditNote = await manualInvoice(clientId, [{ service_id: ratedService, rate: -10000 }]);
    await db('invoices').where({ tenant, invoice_id: creditNote.invoice_id }).update({ invoice_date: '2026-10-20' });
    await finalize(creditNote.invoice_id, { originalInvoiceId: orig.invoice_id });
    await runWorker();

    const refundCode = `${creditNote.invoice_id}:refund`;
    expect(refundCode).not.toBe(orig.invoice_id);
    expect(fake.documents(tenant).get(refundCode)).toMatchObject({
      kind: 'refund',
      status: 'committed',
      // Taxed at June's 6% (-600), NOT October's 10% (-1000).
      calculation: expect.objectContaining({ totalAmount: -10000, taxableAmount: -10000, taxAmount: -600 }),
    });
    expect((await saved(creditNote.invoice_id)).document).toMatchObject({
      status: 'committed',
      document_code: refundCode,
      total_amount: '-10000',
      taxable_amount: '-10000',
      tax_amount: '-600',
      tax_date: '2026-06-15',
      tax_date_source: 'original_invoice',
      original_document_code: orig.invoice_id,
    });
  }, 120_000);

  it('queues and drains linked refunds for AlgaPay credit issuance and consumed refund corrections (and nothing without a provider)', async () => {
    rateByDate = (date) => (date >= '2026-10-01' ? 10 : 6);
    const seedAdjustmentFor = async (sourceInvoiceId: string, mode: 'credit' | 'refund') => {
      const invoice = await db('invoices').where({ tenant, invoice_id: sourceInvoiceId }).first();
      const charge = await db('invoice_charges').where({ tenant, invoice_id: sourceInvoiceId }).first();
      const gross = Number(invoice.total_amount);
      const base = Number(invoice.subtotal);
      const tax = Number(invoice.tax);
      const connectionId = uuidv4();
      const txRef = `tx-${connectionId}`;
      const allocRef = `alloc-${connectionId}`;
      const provider = { merchant_ref: 'merchant', provider: 'stripe' };
      await db('algapay_connections').insert({ tenant, connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenant });
      const [mapping] = await db('algapay_merchant_mappings').insert({ tenant, connection_id: connectionId, ...provider }).returning('mapping_id');
      const [delegation] = await db('algapay_invoice_delegations').insert({
        tenant, connection_id: connectionId, ...mapping, ...provider, invoice_id: sourceInvoiceId,
      }).returning('delegation_id');
      const [payment] = await db('invoice_payments').insert({
        tenant, invoice_id: sourceInvoiceId, amount: gross, payment_method: 'algapay', status: 'completed',
      }).returning('payment_id');
      const applied = { amount_minor: gross, currency_code: invoice.currency_code, applied_at: db.fn.now() };
      await db('algapay_transaction_identities').insert({
        tenant, connection_id: connectionId, ...delegation, transaction_id: txRef, transaction_kind: 'payment', ...applied,
      });
      await db('algapay_allocation_identities').insert({
        tenant, connection_id: connectionId, allocation_id: allocRef, transaction_id: txRef,
        invoice_id: sourceInvoiceId, alga_payment_id: payment.payment_id, ...applied,
      });
      const profile = await db('client_billing_profiles')
        .where({ tenant, client_id: invoice.client_id, is_default: true }).first('billing_profile_id');
      if (!invoice.billing_profile_id) {
        await db('invoices').where({ tenant, invoice_id: sourceInvoiceId })
          .update({ billing_profile_id: profile.billing_profile_id });
      }
      const [adjustment] = await db('algapay_adjustments').insert({
        tenant, connection_id: connectionId, source_invoice_id: sourceInvoiceId, source_payment_id: payment.payment_id,
        source_transaction_id: txRef, source_allocation_id: allocRef,
        client_id: invoice.client_id, billing_profile_id: profile.billing_profile_id, currency_code: invoice.currency_code,
        mode, reason: 'Adjustment', actor_user_id: userId,
        gross_minor: gross, cash_minor: mode === 'refund' ? gross : 0, credit_minor: mode === 'credit' ? gross : 0,
        discounted_base_minor: base, discount_minor: 0, tax_minor: tax,
        quote_version: 'v1', submission_key: `sub-${connectionId}`, payload_fingerprint: 'fp',
      }).returning('*');
      const [leg] = await db('algapay_adjustment_legs').insert({
        tenant, adjustment_id: adjustment.adjustment_id, connection_id: connectionId,
        billing_profile_id: profile.billing_profile_id, kind: mode === 'credit' ? 'credit' : 'cash', reserved_minor: gross,
      }).returning('*');
      const [attempt] = await db('algapay_adjustment_attempts').insert({
        tenant, adjustment_id: adjustment.adjustment_id, connection_id: connectionId, leg_id: leg.leg_id, attempt_number: 1,
      }).returning('*');
      const taxComponents = JSON.stringify(tax ? [{ code: 'tax', amount: tax }] : []);
      const [component] = await db('algapay_adjustment_components').insert({
        tenant, adjustment_id: adjustment.adjustment_id, source_invoice_id: sourceInvoiceId, source_item_id: charge.item_id,
        quantity: '1', gross_minor: gross, discounted_base_minor: base, discount_minor: 0, tax_minor: tax,
        tax_components: taxComponents, accounting_dimensions: JSON.stringify({}),
      }).returning('*');
      await db('algapay_adjustment_component_allocations').insert({
        tenant, adjustment_id: adjustment.adjustment_id, component_id: component.component_id, leg_id: leg.leg_id,
        gross_minor: gross, discounted_base_minor: base, discount_minor: 0, tax_minor: tax,
        tax_components: taxComponents, accounting_dimensions: JSON.stringify({}),
      });
      return { adjustment, leg, attempt, gross };
    };

    // 1. Provider source invoice -> issueRefundCredit queues linked refund using June 6% rate.
    const { clientId } = await insertClient();
    const creditSource = await manualInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    await db('invoices').where({ tenant, invoice_id: creditSource.invoice_id }).update({ invoice_date: '2026-06-15' });
    await recalculateDraftInvoiceProviderTax(creditSource.invoice_id);
    await finalize(creditSource.invoice_id);
    await runWorker();
    const creditAdj = await seedAdjustmentFor(creditSource.invoice_id, 'credit');
    const issued = await issueRefundCredit(db, {
      tenant, adjustmentId: creditAdj.adjustment.adjustment_id, legId: creditAdj.leg.leg_id, attemptId: creditAdj.attempt.attempt_id,
    });
    expect((await saved(issued.creditNoteInvoiceId)).invoice).toMatchObject({
      tax_provider: 'fake', tax_source: 'internal', invoice_type: 'credit_note',
    });
    await runWorker();
    expect((await saved(issued.creditNoteInvoiceId)).document).toMatchObject({
      status: 'committed',
      document_code: `${issued.creditNoteInvoiceId}:refund`,
      total_amount: '-10000',
      taxable_amount: '-10000',
      tax_amount: '-600',
      tax_date: '2026-06-15',
      tax_date_source: 'original_invoice',
      original_document_code: creditSource.invoice_id,
    });

    // 2. Provider source invoice -> postConsumedRefundCorrection queues linked refund using June 6% rate.
    const cashSource = await manualInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    await db('invoices').where({ tenant, invoice_id: cashSource.invoice_id }).update({ invoice_date: '2026-06-15' });
    await recalculateDraftInvoiceProviderTax(cashSource.invoice_id);
    await finalize(cashSource.invoice_id);
    await runWorker();
    const cashAdj = await seedAdjustmentFor(cashSource.invoice_id, 'refund');
    const consumed = await db.transaction((trx) => postConsumedRefundCorrection(
      trx,
      tenant,
      { adjustment: cashAdj.adjustment, attempt: cashAdj.attempt } as any,
      cashAdj.gross,
      new Date('2026-10-20T12:00:00Z'),
    ));
    expect((await saved(consumed.noteInvoiceId)).invoice).toMatchObject({
      tax_provider: 'fake', tax_source: 'internal', invoice_type: 'credit_note',
    });
    await runWorker();
    expect((await saved(consumed.noteInvoiceId)).document).toMatchObject({
      status: 'committed',
      document_code: `${consumed.noteInvoiceId}:refund`,
      total_amount: '-10000',
      taxable_amount: '-10000',
      tax_amount: '-600',
      tax_date: '2026-06-15',
      tax_date_source: 'original_invoice',
      original_document_code: cashSource.invoice_id,
    });

    // 3. Non-provider source invoices -> AlgaPay refund credit notes queue nothing.
    const nonProviderCreditSource = await internalDraft();
    await finalize(nonProviderCreditSource.invoiceId);
    const npCreditAdj = await seedAdjustmentFor(nonProviderCreditSource.invoiceId, 'credit');
    const npIssued = await issueRefundCredit(db, {
      tenant, adjustmentId: npCreditAdj.adjustment.adjustment_id, legId: npCreditAdj.leg.leg_id, attemptId: npCreditAdj.attempt.attempt_id,
    });
    const npIssuedSaved = await saved(npIssued.creditNoteInvoiceId);
    expect([npIssuedSaved.invoice.tax_provider, npIssuedSaved.document, npIssuedSaved.operations])
      .toEqual([null, undefined, []]);

    const nonProviderCashSource = await internalDraft();
    await finalize(nonProviderCashSource.invoiceId);
    const npCashAdj = await seedAdjustmentFor(nonProviderCashSource.invoiceId, 'refund');
    const npConsumed = await db.transaction((trx) => postConsumedRefundCorrection(
      trx,
      tenant,
      { adjustment: npCashAdj.adjustment, attempt: npCashAdj.attempt } as any,
      npCashAdj.gross,
      new Date('2026-10-20T12:00:00Z'),
    ));
    const npConsumedSaved = await saved(npConsumed.noteInvoiceId);
    expect([npConsumedSaved.invoice.tax_provider, npConsumedSaved.document, npConsumedSaved.operations])
      .toEqual([null, undefined, []]);
  }, 120_000);

  it.each(['down', 'lost_response'] as const)('recovers a refund after %s and leaves one committed return', async (fault) => {
    // Drain any pending operations left by earlier tests so the single-shot fault hits this refund.
    await runWorker();
    const invoiceId = await draft([{ service_id: ratedService, rate: -5000 }]);
    await finalize(invoiceId);
    fake.setFault(fault, { times: 1 });

    await runWorker();
    expect((await refundOperations(invoiceId))[0].status).toBe('pending');
    expect((await saved(invoiceId)).document.status).not.toBe('committed');

    await runWorker();

    const refundCode = `${invoiceId}:refund`;
    expect((await refundOperations(invoiceId))[0].status).toBe('succeeded');
    expect(refunds.filter((input) => input.documentCode === refundCode)).toHaveLength(2);
    expect(fake.documents(tenant).get(refundCode)).toMatchObject({ kind: 'refund', status: 'committed' });
    expect((await saved(invoiceId)).document).toMatchObject({ status: 'committed', document_code: refundCode });
  }, 120_000);

  it('still refunds at the provider if the document row was deleted and does not overwrite a newer inputVersion', async () => {
    const deletedDocId = await draft([{ service_id: ratedService, rate: -5000 }]);
    await finalize(deletedDocId);
    await db('tax_provider_documents').where({ tenant, invoice_id: deletedDocId }).del();

    await runWorker();
    expect((await refundOperations(deletedDocId))[0].status).toBe('succeeded');
    expect(fake.documents(tenant).get(`${deletedDocId}:refund`)).toMatchObject({ kind: 'refund', status: 'committed' });

    const staleId = await draft([{ service_id: ratedService, rate: -5000 }]);
    await finalize(staleId);
    await db('tax_provider_documents').where({ tenant, invoice_id: staleId })
      .update({ input_version: db.raw('input_version + 1') });

    await runWorker();
    expect((await refundOperations(staleId))[0].status).toBe('succeeded');
    expect((await saved(staleId)).document.status).toBe('calculated');
  }, 120_000);

  it('leaves no refund operation or modified document when a negative finalize rolls back', async () => {
    const invoiceId = await draft([{ service_id: ratedService, rate: -5000 }]);
    const before = await saved(invoiceId);
    state.failAudit = true;

    await expect(finalize(invoiceId)).rejects.toThrow('audit unavailable');

    expect(await refundOperations(invoiceId)).toEqual([]);
    expect((await saved(invoiceId)).document).toEqual(before.document);
  }, 120_000);

  it('still queues commit for a prepayment provider invoice and queues nothing for a non-provider negative invoice', async () => {
    const prepaymentId = await draft();
    await db('invoices').where({ tenant, invoice_id: prepaymentId }).update({ is_prepayment: true });
    await finalize(prepaymentId);
    expect(await commitOperations(prepaymentId)).toHaveLength(1);
    expect(await refundOperations(prepaymentId)).toEqual([]);

    const nonProviderNegative = await internalDraft([{ service_id: ratedService, rate: -5000 }]);
    await finalize(nonProviderNegative.invoiceId);
    const afterNonProvider = await saved(nonProviderNegative.invoiceId);
    expect(afterNonProvider.invoice.invoice_type).toBe('credit_note');
    expect([afterNonProvider.document, afterNonProvider.operations]).toEqual([undefined, []]);
  }, 120_000);

  it('queues nothing without a provider', async () => {
    const { invoiceId } = await internalDraft();

    await finalize(invoiceId);

    const after = await saved(invoiceId);
    expect(after.invoice.finalized_at).not.toBeNull();
    expect([after.document, after.operations]).toEqual([undefined, []]);
  }, 120_000);
});

describe('unfinalizing a provider invoice', () => {
  let removeCalculateHandler: () => void;
  let removeCommitHandler: () => void;
  let removeReopenHandler: () => void;
  beforeAll(() => {
    removeCalculateHandler = registerTaxProviderCalculateHandler();
    removeCommitHandler = registerTaxProviderCommitHandler();
    removeReopenHandler = registerTaxProviderReopenHandler();
  });
  afterAll(() => {
    removeCalculateHandler();
    removeCommitHandler();
    removeReopenHandler();
  });

  const draft = async (items: Array<Record<string, unknown>> = oneLine()) => {
    const client = await insertClient();
    const invoice = await manualInvoice(client.clientId, items);
    return { ...client, invoiceId: invoice.invoice_id as string };
  };
  const finalize = (invoiceId: string) =>
    finalizeInvoiceWithKnex(invoiceId, db, tenant, userId, { internalValidation: true, skipAutoApply: true });
  const runWorker = async () => {
    await db('tax_provider_operations').where({ tenant, status: 'pending' }).update({ next_attempt_at: db.fn.now() });
    return runTaxProviderOperations(db, tenant);
  };
  const orderedOps = async (invoiceId: string) => (await db('tax_provider_operations')
    .where({ tenant, invoice_id: invoiceId })
    .orderBy('sequence_number', 'asc'));
  const reopenOperations = async (invoiceId: string) => (await db('tax_provider_operations')
    .where({ tenant, invoice_id: invoiceId, operation: 'reopen' })
    .orderBy('sequence_number', 'asc'));
  const committedInvoice = async (items: Array<Record<string, unknown>> = oneLine()) => {
    const created = await draft(items);
    await finalize(created.invoiceId);
    await runWorker();
    const after = await saved(created.invoiceId);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).not.toBeNull();
    expect(fake.documents(tenant).get(created.invoiceId)?.status).toBe('committed');
    return created;
  };
  const unfinalizeAuditRows = async (invoiceId: string) =>
    (await listInvoiceAuditHistory(db, tenant, invoiceId))
      .filter((entry) => entry.operation === 'invoice_unfinalized');

  const seedActiveAlgaPayDelegation = async (invoiceId: string) => {
    const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    const connectionId = uuidv4();
    const provider = { merchant_ref: `merchant-${invoiceId.slice(0, 8)}`, provider: 'stripe' };
    await db('algapay_connections').insert({
      tenant,
      connection_id: connectionId,
      installation_ref: tenant,
      tenant_ref: tenant,
      status: 'ready',
    });
    const [mapping] = await db('algapay_merchant_mappings')
      .insert({ tenant, connection_id: connectionId, ...provider, status: 'active' })
      .returning('mapping_id');
    const [delegation] = await db('algapay_invoice_delegations')
      .insert({
        tenant,
        connection_id: connectionId,
        ...mapping,
        ...provider,
        invoice_id: invoiceId,
        state: 'open',
        remote_request_id: `req-${invoiceId.slice(0, 8)}`,
        authority_expires_at: new Date(Date.now() + 86_400_000),
        effective_amount_minor: Number(invoice.total_amount),
      })
      .returning('delegation_id');
    return { connectionId, delegationId: delegation.delegation_id as string };
  };

  it('PRD §6 test 8: refuses to unfinalize a locked document and tells the user to issue a credit note', async () => {
    const { invoiceId } = await committedInvoice();
    const before = await saved(invoiceId);
    checkReopens = [];
    reopens = [];
    fake.setFault('locked');

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toMatchObject({
      actionError: expect.stringMatching(/locked.*credit note/i),
    });
    const after = await saved(invoiceId);
    expect(after.invoice.status).toBe(before.invoice.status);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).not.toBeNull();
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(await unfinalizeAuditRows(invoiceId)).toEqual([]);
    expect(checkReopens).toEqual([invoiceId]);
    expect(reopens).toEqual([]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it.each([
    ['provider down', () => fake.setFault('down'), /unavailable|could not verify/i],
    ['lost response', () => fake.setFault('lost_response'), /unavailable|could not verify/i],
    ['unexpected thrown error', () => { explodeCheckReopen = new TypeError('socket hang up'); }, /could not verify/i],
    ['bad credentials', () => {
      explodeCheckReopen = new TaxProviderError('Unauthorized', { reason: 'bad_credentials' });
    }, /credentials/i],
    ['provider refusal', () => {
      explodeCheckReopen = new TaxProviderError('Document cannot be reopened.', { reason: 'rejected' });
    }, /refused to reopen/i],
  ])('refuses rather than guesses when preflight checkReopen fails (%s)', async (_label, setupFault, expectedPattern) => {
    const { invoiceId } = await committedInvoice();
    const before = await saved(invoiceId);
    reopens = [];
    setupFault();

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toMatchObject({ actionError: expect.stringMatching(expectedPattern) });
    const after = await saved(invoiceId);
    expect(after.invoice.status).toBe(before.invoice.status);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).toEqual(before.document.committed_at);
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(await unfinalizeAuditRows(invoiceId)).toEqual([]);
    expect(reopens).toEqual([]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it('refuses when the stamped provider is unavailable in this build (CE safety)', async () => {
    const { invoiceId } = await committedInvoice();
    await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ tax_provider: 'missing_provider' });
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).update({ provider: 'missing_provider' });
    const before = await saved(invoiceId);

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toMatchObject({
      actionError: expect.stringMatching(/not available in this installation/i),
    });
    const after = await saved(invoiceId);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(await unfinalizeAuditRows(invoiceId)).toEqual([]);
  }, 120_000);

  it('fails closed when the document is missing, mismatched, or voided, and refuses preflight inside a transaction', async () => {
    const { invoiceId } = await committedInvoice();

    // Preflight helper must assert it is never invoked inside a DB transaction.
    await expect(
      db.transaction((trx) => checkTaxProviderReopenBeforeUnfinalize(trx as unknown as Knex, tenant, invoiceId, 'fake')),
    ).rejects.toThrow(/outside a database transaction/i);

    // Voided document -> refused without calling provider.
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).update({ status: 'voided' });
    checkReopens = [];
    reopens = [];
    expect(await unfinalizeInvoice(invoiceId)).toMatchObject({ actionError: expect.stringMatching(/voided/i) });
    expect(checkReopens).toEqual([]);
    expect(reopens).toEqual([]);
    expect((await saved(invoiceId)).invoice.finalized_at).not.toBeNull();

    // Missing document -> refused without calling provider.
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).del();
    expect(await unfinalizeInvoice(invoiceId)).toMatchObject({
      actionError: expect.stringMatching(/no matching tax provider document/i),
    });
    expect(checkReopens).toEqual([]);
    expect(reopens).toEqual([]);
    expect((await saved(invoiceId)).invoice.finalized_at).not.toBeNull();
  }, 120_000);

  it('reopens a committed provider invoice, clears committed_at, and drains reopen cleanly after commit', async () => {
    const { invoiceId } = await committedInvoice();
    const before = await saved(invoiceId);
    checkReopens = [];
    reopens = [];

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toEqual({ success: true });
    const after = await saved(invoiceId);
    expect([after.invoice.status, after.invoice.finalized_at]).toEqual(['draft', null]);
    expect(after.document.status).toBe('calculated');
    expect(after.document.committed_at).toBeNull();
    expect(after.document.input_version).toBe(before.document.input_version);
    expect(Number(after.document.tax_amount)).toBe(Number(before.document.tax_amount));
    expect(await reopenOperations(invoiceId)).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        provider: 'fake',
        document_code: invoiceId,
        payload: { inputVersion: before.document.input_version },
      }),
    ]);
    expect(await unfinalizeAuditRows(invoiceId)).toHaveLength(1);
    expect(checkReopens).toEqual([invoiceId]);
    expect(reopens).toEqual([invoiceId]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');
  }, 120_000);

  it.each(['down', 'lost_response'] as const)(
    'returns success and falls back to worker retry when post-commit reopen fails transiently (%s)',
    async (fault) => {
      const { invoiceId } = await committedInvoice();
      checkReopens = [];
      reopens = [];
      beforeReopen = () => fake.setFault(fault, { times: 1 });

      const result = await unfinalizeInvoice(invoiceId);

      expect(result).toEqual({ success: true });
      const mid = await saved(invoiceId);
      expect([mid.invoice.status, mid.invoice.finalized_at]).toEqual(['draft', null]);
      expect(mid.document.status).toBe('calculated');
      expect(mid.document.committed_at).toBeNull();
      expect(checkReopens).toEqual([invoiceId]);
      expect(reopens).toEqual([invoiceId]);
      expect(await reopenOperations(invoiceId)).toEqual([
        expect.objectContaining({
          status: 'pending',
          attempts: 1,
        }),
      ]);
      if (fault === 'down') {
        expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
      }

      await runWorker();

      expect((await reopenOperations(invoiceId))[0].status).toBe('succeeded');
      expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');
      expect((await saved(invoiceId)).document.status).toBe('calculated');
    },
    120_000,
  );

  it('retries a queued reopen after lost_response, tolerates a deleted document, respects inputVersion, and stops on locked', async () => {
    const leavePendingReopen = async () => {
      const created = await committedInvoice();
      // Transient outage during post-commit drain leaves the queued reopen pending for the worker.
      beforeReopen = () => fake.setFault('down', { times: 1 });
      expect(await unfinalizeInvoice(created.invoiceId)).toEqual({ success: true });
      expect((await reopenOperations(created.invoiceId))[0].status).toBe('pending');
      expect(fake.documents(tenant).get(created.invoiceId)?.status).toBe('committed');
      return created;
    };

    // 1. Retry after lost_response
    const { invoiceId: retryId } = await leavePendingReopen();
    fake.setFault('lost_response', { times: 1 });

    await runWorker();
    expect((await reopenOperations(retryId))[0].status).toBe('pending');
    await runWorker();
    expect((await reopenOperations(retryId))[0].status).toBe('succeeded');
    expect(fake.documents(tenant).get(retryId)?.status).toBe('calculated');

    // 2. Succeeds even if the document row is deleted before the worker runs
    const { invoiceId: deletedDocId } = await leavePendingReopen();
    await db('tax_provider_documents').where({ tenant, invoice_id: deletedDocId }).del();
    await runWorker();
    expect((await reopenOperations(deletedDocId))[0].status).toBe('succeeded');
    expect(fake.documents(tenant).get(deletedDocId)?.status).toBe('calculated');

    // 3. Does not alter a newer inputVersion or falsely promote pending/failed
    const { invoiceId: versionedId } = await leavePendingReopen();
    await db('tax_provider_documents').where({ tenant, invoice_id: versionedId })
      .update({ status: 'committed', input_version: db.raw('input_version + 1'), committed_at: db.fn.now() });
    await runWorker();
    expect((await reopenOperations(versionedId))[0].status).toBe('succeeded');
    expect((await saved(versionedId)).document.status).toBe('committed');

    // 4. Stops as needs_attention if the provider returns locked at worker time
    const { invoiceId: lockedWorkerId } = await leavePendingReopen();
    fake.setFault('locked', { times: 1 });
    await runWorker();
    expect((await reopenOperations(lockedWorkerId))[0]).toMatchObject({
      status: 'needs_attention',
      last_error: expect.stringMatching(/locked/i),
    });
  }, 120_000);

  it.each(['pending', 'needs_attention'] as const)(
    'cancels a %s commit when unfinalized before commit completes, and ends calculated',
    async (commitStatus) => {
      const { invoiceId } = await draft();
      await finalize(invoiceId);
      await db('tax_provider_operations')
        .where({ tenant, invoice_id: invoiceId, operation: 'commit' })
        .update({ status: commitStatus, next_attempt_at: db.raw("now() + interval '1 hour'") });
      expect((await saved(invoiceId)).document.status).toBe('calculated');

      expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });

      const opsAfterUnfinalize = await orderedOps(invoiceId);
      expect(opsAfterUnfinalize.filter((op) => op.operation === 'commit').map((op) => op.status))
        .toEqual(['cancelled']);
      expect(opsAfterUnfinalize.filter((op) => op.operation === 'reopen').map((op) => op.status))
        .toEqual(['succeeded']);
      expect((await saved(invoiceId)).document.status).toBe('calculated');
      expect((await saved(invoiceId)).document.committed_at).toBeNull();
      expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');
    },
    120_000,
  );

  it('queues reopen strictly after an in-flight running commit and brings provider + document back to calculated', async () => {
    // Drain any prior operations first so our commit is claimed immediately.
    await runWorker();
    const { invoiceId } = await draft();
    await finalize(invoiceId);

    let releaseCommit!: () => void;
    holdCommit = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const workerRun = runWorker();

    try {
      await vi.waitFor(async () => {
        const ops = await orderedOps(invoiceId);
        expect(ops.find((op) => op.operation === 'commit')?.status).toBe('running');
      }, { timeout: 10_000, interval: 50 });

      reopens = [];
      expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });

      const opsWhileRunning = await orderedOps(invoiceId);
      const commitOp = opsWhileRunning.find((op) => op.operation === 'commit')!;
      const reopenOp = opsWhileRunning.find((op) => op.operation === 'reopen')!;
      expect(commitOp.status).toBe('running');
      expect(reopenOp.status).toBe('pending');
      expect(reopenOp.sequence_number).toBeGreaterThan(commitOp.sequence_number);
      // Post-commit drain must not overtake the in-flight commit.
      expect(reopens).toEqual([]);
    } finally {
      releaseCommit();
    }

    await workerRun;
    // Run once more in case the first run hit its drain boundary right after commit.
    await runWorker();

    const finalOps = await orderedOps(invoiceId);
    expect(finalOps.filter((op) => op.operation === 'commit' || op.operation === 'reopen')
      .map((op) => [op.operation, op.status]))
      .toEqual([['commit', 'succeeded'], ['reopen', 'succeeded']]);
    expect((await saved(invoiceId)).document.status).toBe('calculated');
    expect((await saved(invoiceId)).document.committed_at).toBeNull();
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');
  }, 120_000);

  it('leaves provider committed with zero reopen calls when blocked by a used prepaid hour block', async () => {
    const { clientId, invoiceId } = await committedInvoice();
    await db('hour_blocks').insert({
      block_id: uuidv4(),
      tenant,
      client_id: clientId,
      service_id: ratedService,
      total_minutes: 600,
      remaining_minutes: 540,
      hourly_rate: 10000,
      purchase_amount: 100000,
      currency_code: 'USD',
      status: 'active',
      purchased_at: new Date().toISOString(),
      first_allocated_at: new Date().toISOString(),
      source_invoice_id: invoiceId,
      source_type: 'purchase',
    });
    const before = await saved(invoiceId);
    checkReopens = [];
    reopens = [];

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toMatchObject({
      actionError: expect.stringMatching(/hour block.*already been used/i),
    });
    const after = await saved(invoiceId);
    expect(after.invoice.status).toBe(before.invoice.status);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).toEqual(before.document.committed_at);
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(await unfinalizeAuditRows(invoiceId)).toEqual([]);
    expect(checkReopens).toEqual([invoiceId]);
    expect(reopens).toEqual([]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it('leaves provider committed with zero reopen calls when blocked by an active AlgaPay delegation', async () => {
    const { invoiceId } = await committedInvoice();
    const { connectionId, delegationId } = await seedActiveAlgaPayDelegation(invoiceId);
    const before = await saved(invoiceId);
    checkReopens = [];
    reopens = [];

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toMatchObject({
      actionError: expect.stringMatching(/AlgaPay collection withdrawal has been queued/i),
    });
    const after = await saved(invoiceId);
    expect(after.invoice.status).toBe(before.invoice.status);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).toEqual(before.document.committed_at);
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(await unfinalizeAuditRows(invoiceId)).toEqual([]);
    // Guard committed its queued withdrawal while leaving the invoice finalized and provider committed.
    const withdrawCmds = await db('algapay_command_outbox').where({
      tenant,
      connection_id: connectionId,
      delegation_id: delegationId,
      operation: 'payment_request.withdraw',
    });
    expect(withdrawCmds).toHaveLength(1);
    expect(checkReopens).toEqual([invoiceId]);
    expect(reopens).toEqual([]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it('rolls back document transition and reopen operation with zero reopen calls when the unfinalize transaction fails', async () => {
    const { invoiceId } = await committedInvoice();
    const before = await saved(invoiceId);
    checkReopens = [];
    reopens = [];
    state.failAudit = true;

    const result = await unfinalizeInvoice(invoiceId);

    expect(result).toHaveProperty('actionError');
    const after = await saved(invoiceId);
    expect(after.invoice.status).toBe(before.invoice.status);
    expect(after.invoice.finalized_at).toEqual(before.invoice.finalized_at);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).toEqual(before.document.committed_at);
    expect(await reopenOperations(invoiceId)).toEqual([]);
    expect(checkReopens).toEqual([invoiceId]);
    expect(reopens).toEqual([]);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
  }, 120_000);

  it('refuses and rolls back inside the transaction if pre-transaction provider verification did not match', async () => {
    const { invoiceId } = await committedInvoice();
    const before = await saved(invoiceId);

    await expect(
      db.transaction((trx) => queueTaxProviderReopen(trx, tenant, invoiceId, {
        invoiceProvider: 'fake',
        verified: null,
      })),
    ).rejects.toThrow(/tax state changed/i);

    const after = await saved(invoiceId);
    expect(after.document.status).toBe('committed');
    expect(after.document.committed_at).toEqual(before.document.committed_at);
    expect(await reopenOperations(invoiceId)).toEqual([]);
  }, 120_000);

  it('supports immediate unfinalize, edit/recalculate, and re-finalize in sequence order without an intermediate worker run', async () => {
    const { clientId, invoiceId } = await committedInvoice();

    expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });
    // Post-commit drain already moved the provider back to calculated so an immediate edit succeeds.
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('calculated');

    const edited = await updateManualInvoice(invoiceId, {
      clientId,
      items: [{ service_id: ratedService, rate: 25000, quantity: 1, description: 'Updated' }],
    } as any);
    expect(edited).toMatchObject({ success: true });
    expect((await saved(invoiceId)).header).toEqual([2500, 27500]);

    await finalize(invoiceId);
    await runWorker();

    const ops = await orderedOps(invoiceId);
    const lifecycleOps = ops
      .filter((op) => op.operation === 'commit' || op.operation === 'reopen')
      .map((op) => [op.operation, op.status]);
    expect(lifecycleOps).toEqual([
      ['commit', 'succeeded'],
      ['reopen', 'succeeded'],
      ['commit', 'succeeded'],
    ]);
    expect((await saved(invoiceId)).document.status).toBe('committed');
    expect(Number((await saved(invoiceId)).document.tax_amount)).toBe(2500);
    expect(fake.documents(tenant).get(invoiceId)?.status).toBe('committed');
    expect(fake.documents(tenant).get(invoiceId)?.calculation.taxAmount).toBe(2500);
  }, 120_000);

  it('leaves non-provider invoices and preflight refusals untouched with zero provider calls', async () => {
    // 1. Non-provider finalized invoice unfinalizes cleanly with zero provider calls.
    const { invoiceId: plainId } = await internalDraft();
    await finalize(plainId);
    checkReopens = [];
    reopens = [];

    expect(await unfinalizeInvoice(plainId)).toEqual({ success: true });
    const afterPlain = await saved(plainId);
    expect([afterPlain.invoice.status, afterPlain.invoice.finalized_at]).toEqual(['draft', null]);
    expect([afterPlain.document, afterPlain.operations]).toEqual([undefined, []]);
    expect(checkReopens).toEqual([]);
    expect(reopens).toEqual([]);

    // 2. Non-existent invoice, draft provider invoice, and linked AlgaPay refusal never call provider.
    expect(await unfinalizeInvoice(uuidv4())).toMatchObject({ actionError: 'Invoice not found' });
    const { invoiceId: draftId } = await draft();
    expect(await unfinalizeInvoice(draftId)).toMatchObject({ actionError: 'Invoice is not finalized' });

    const { invoiceId: linkedId } = await committedInvoice();
    await recordAlgaPayAdjustment(linkedId);
    expect(await unfinalizeInvoice(linkedId)).toMatchObject({
      actionError: expect.stringContaining('AlgaPay refund'),
    });
    expect(checkReopens).toEqual([]);
    expect(reopens).toEqual([]);
  }, 120_000);
});

describe('a manual invoice save', () => {
  const edit = (clientId: string, invoiceId: string) => updateManualInvoice(invoiceId, {
    clientId, items: [{ service_id: ratedService, rate: 20000, quantity: 1, description: 'Edited' }],
  } as any);

  it('returns the manual invoice with the provider tax, and asks again after an edit commits', async () => {
    const { clientId } = await insertClient();

    const invoice = await manualInvoice(clientId, oneLine());
    expect([Number(invoice.tax), Number(invoice.total_amount)]).toEqual([1000, 11000]);
    calls = [];
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });

    const updating = edit(clientId, invoice.invoice_id);
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(1), 3_000);
      // Another connection already sees the new charges: the edit has committed.
      expect((await saved(invoice.invoice_id)).charges.map((charge) => charge.description)).toEqual(['Edited']);
    } finally {
      release();
    }

    const updated = await updating;
    expect(updated).toMatchObject({ success: true });
    expect(Number((updated as any).invoice.tax)).toBe(2000);
    expect((await saved(invoice.invoice_id)).ledger).toBe(22000);
    expect(calls).toHaveLength(1);
  });

  it('refuses to edit an invoice with an AlgaPay refund on record, and never asks the provider', async () => {
    const { clientId } = await insertClient();
    const invoiceId = (await manualInvoice(clientId, oneLine())).invoice_id;
    await recordAlgaPayAdjustment(invoiceId);
    const before = await saved(invoiceId);
    calls = [];

    expect(await edit(clientId, invoiceId))
      .toMatchObject({ success: false, error: expect.stringContaining('AlgaPay refund') });

    // Charges, totals, ledger and the operation queue are all as they were.
    expect(await saved(invoiceId)).toEqual(before);
    expect(calls).toHaveLength(0);
  });

  it('saves an edit as a pending, unfinalizable draft while the provider is down', async () => {
    const { clientId } = await insertClient();
    const invoice = await manualInvoice(clientId, oneLine());
    calls = [];
    fake.setFault('down');

    const updated = await edit(clientId, invoice.invoice_id);

    expect(updated).toMatchObject({ success: true });
    expect(calls).toHaveLength(1);
    const after = await saved(invoice.invoice_id);
    expect(after.charges.map((charge) => [charge.description, Number(charge.net_amount)]))
      .toEqual([['Edited', 20000]]);
    expect(after.document.status).toBe('pending');
    expect(after.queued).toContainEqual(['calculate', 'pending']);
    expect(await gate(invoice.invoice_id)).toMatchObject(NOT_CURRENT);
  });

  it('saves when the provider is slow, and takes the late answer', async () => {
    const { clientId } = await insertClient();
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });

    const started = Date.now();
    const invoice = await manualInvoice(clientId, oneLine());

    expect(Date.now() - started).toBeLessThan(15_000);
    const pending = await saved(invoice.invoice_id);
    expect([Number(invoice.tax), pending.document.status]).toEqual([0, 'pending']);
    expect(pending.queued).toEqual([['calculate', 'pending']]);
    expect(await gate(invoice.invoice_id)).toMatchObject(NOT_CURRENT);

    release();
    await vi.waitFor(async () => expect((await saved(invoice.invoice_id)).header).toEqual([1000, 11000]), 10_000);
  }, 30_000);

  it('writes the tax once when the worker overlaps an attempt still waiting on the provider', async () => {
    const { clientId } = await insertClient();
    fake.setFault('down');
    const { invoice_id: invoiceId } = await manualInvoice(clientId, oneLine());
    fake.setFault(null);
    calls = [];
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });
    const immediate = calculateTaxAfterCommit(db, tenant, invoiceId);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const unregisterHandler = registerTaxProviderCalculateHandler();
    try {
      await runTaxProviderOperations(db, tenant);
    } finally {
      unregisterHandler();
    }
    const afterWorker = await saved(invoiceId);
    expect(afterWorker).toMatchObject({ queued: [['calculate', 'succeeded']], header: [1000, 11000], ledger: 11000 });

    release();
    expect(await immediate).toEqual({ status: 'current' });
    // Nothing is rewritten by the answer that came second.
    expect(await saved(invoiceId)).toEqual(afterWorker);
  });

  it('saves when the provider throws something unexpected', async () => {
    const { clientId } = await insertClient();
    explode = true;

    const invoice = await manualInvoice(clientId, oneLine());

    expect((await saved(invoice.invoice_id)).document.status).toBe('pending');
  });
});

describe('a save inside its caller\'s transaction', () => {
  async function calculatedDraft() {
    const { clientId } = await insertClient();
    const invoiceId = (await manualInvoice(clientId, oneLine())).invoice_id;
    calls = [];
    return invoiceId;
  }
  const recalculate = (trx: Knex.Transaction, invoiceId: string) =>
    new BillingEngine().recalculateInvoice(invoiceId, trx, tenant);

  it('calls the provider once, after the commit, however often it recalculated', async () => {
    const invoiceId = await calculatedDraft();

    await withTransaction(db, async (trx) => {
      await recalculate(trx, invoiceId);
      await trx.transaction((savepoint) => recalculate(savepoint, invoiceId));
      await recalculate(trx, invoiceId);
      expect(calls).toHaveLength(0);
    });

    expect(calls).toHaveLength(1);
    expect((await saved(invoiceId)).header).toEqual([1000, 11000]);
  });

  it('never calls the provider for a save that rolls back', async () => {
    const invoiceId = await calculatedDraft();

    await expect(withTransaction(db, async (trx) => {
      await recalculate(trx, invoiceId);
      throw new Error('abandon');
    })).rejects.toThrow('abandon');

    expect(calls).toHaveLength(0);
    expect((await saved(invoiceId)).document.status).toBe('calculated');
  });

  it('keeps a later attempt when the savepoint that first asked rolls back', async () => {
    const invoiceId = await calculatedDraft();

    await withTransaction(db, async (trx) => {
      await trx.transaction(async (savepoint) => {
        await recalculate(savepoint, invoiceId);
        throw new Error('undo the savepoint');
      }).catch(() => undefined);
      await recalculate(trx, invoiceId);
    });

    expect(calls).toHaveLength(1);
  });

  it('taxes lines added through the invoice editor action', async () => {
    const invoiceId = await calculatedDraft();

    await addManualItemsToInvoice(invoiceId, [
      { service_id: ratedService, quantity: 1, rate: 5000, description: 'More' } as any,
    ]);

    expect((await saved(invoiceId)).header).toEqual([1500, 16500]);
  });

  it('does nothing when asked inside a transaction that never commits its hooks', async () => {
    const invoiceId = await calculatedDraft();

    await db.transaction((trx) => calculateTaxAfterCommit(trx, tenant, invoiceId));

    expect(calls).toHaveLength(0);
  });
});

describe('quote conversion', () => {
  async function acceptedQuote(clientId: string) {
    const quoteId = uuidv4();
    await db('quotes').insert({
      tenant, quote_id: quoteId, client_id: clientId, title: 'Taxed quote', quote_date: '2026-03-01',
      valid_until: '2026-04-01', status: 'accepted', currency_code: 'USD', subtotal: 10000, tax: 800,
      total_amount: 10800,
    });
    await db('quote_items').insert({
      tenant, quote_item_id: uuidv4(), quote_id: quoteId, service_id: ratedService, description: 'Item',
      quantity: 1, unit_price: 10000, total_price: 10000, net_amount: 10000, tax_amount: 800, tax_rate: 8,
      tax_region: 'US-NY', billing_method: 'fixed',
    });
    return quoteId;
  }

  it('drops the quoted tax and returns the provider\'s, after commit', async () => {
    const { clientId } = await insertClient();

    const result = await convertQuoteToInvoice(await acceptedQuote(clientId)) as any;

    expect(Number(result.invoice.tax)).toBe(1000);
    expect(result.invoice.invoice_charges.map((charge: any) => Number(charge.tax_amount))).toEqual([1000]);
    expect(calls).toHaveLength(1);
  });

  /** The accepted quote plus a monthly item, which becomes the contract. */
  async function mixedQuote(clientId: string) {
    const quoteId = await acceptedQuote(clientId);
    await db('quote_items').insert({
      tenant, quote_item_id: uuidv4(), quote_id: quoteId, service_id: ratedService, description: 'Monthly',
      quantity: 1, unit_price: 20000, total_price: 20000, net_amount: 20000, tax_amount: 1600, tax_rate: 8,
      tax_region: 'US-NY', billing_method: 'fixed', is_recurring: true, billing_frequency: 'monthly',
    });
    return quoteId;
  }

  it('returns the provider\'s tax from a conversion to both a contract and an invoice', async () => {
    const { clientId } = await insertClient();

    const result = await convertQuoteToBoth(await mixedQuote(clientId)) as any;

    expect(result.contract.contract_id).toBeTruthy();
    expect(Number(result.invoice.tax)).toBe(1000);
    expect(result.invoice.invoice_charges.map((charge: any) => Number(charge.tax_amount))).toEqual([1000]);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['redacted', { redactedFields: ['quotes.description'] }],
    ['denied', { selectedClientIds: [uuidv4()] }],
  ])('returns no invoice data when the converted quote\'s read is %s, and still taxes it', async (_access, rule) => {
    for (const [convert, quote] of [[convertQuoteToInvoice, acceptedQuote], [convertQuoteToBoth, mixedQuote]] as const) {
      const { clientId } = await insertClient();
      const quoteId = await quote(clientId);
      state.convertedQuoteRead = rule;
      calls = [];

      expect(await convert(quoteId)).toEqual({ converted: true });

      expect(calls).toHaveLength(1);
      const { converted_invoice_id: invoiceId } = await db('quotes').where({ tenant, quote_id: quoteId }).first();
      const after = await saved(invoiceId);
      expect([after.header, after.document.status]).toEqual([[1000, 11000], 'calculated']);
    }
  });

  it('calculates a workflow conversion where a calculator is registered, and queues it elsewhere', async () => {
    const { clientId } = await insertClient();
    const convert = async () => {
      const quoteId = await acceptedQuote(clientId);
      const result = await withTransaction(db, (trx) => convertInWorkflow(trx, tenant, quoteId, userId));
      return result.invoice.invoice_id;
    };

    registerWorkflowInvoiceTaxCalculator(undefined);
    const queued = await saved(await convert());
    expect([queued.header[0], queued.document.status, calls.length]).toEqual([0, 'pending', 0]);

    registerWorkflowInvoiceTaxCalculator(async (knex, forTenant, invoiceId) => {
      await calculateTaxAfterCommit(knex, forTenant, invoiceId);
    });
    expect((await saved(await convert())).header).toEqual([1000, 11000]);
  });
});

describe('moving a draft to the provider', () => {
  it('stamps it, adjusts the ledger by the difference and calculates', async () => {
    const other = await internalDraft();
    const untouched = await saved(other.invoiceId);
    const { invoiceId } = await internalDraft();
    expect((await saved(invoiceId)).header).toEqual([800, 10800]);

    expect(await moveDraftInvoiceToTaxProvider(invoiceId)).toEqual({ success: true, tax: { status: 'calculated' } });

    const after = await saved(invoiceId);
    expect(after.invoice).toMatchObject({ tax_provider: 'fake', tax_source: 'internal' });
    expect([after.header, after.ledger]).toEqual([[1000, 11000], 11000]);
    expect(await saved(other.invoiceId)).toEqual(untouched);
  });

  it('taxes lines saved non-taxable only for want of a rate, and keeps deliberate choices', async () => {
    const { invoiceId } = await internalDraft([
      { service_id: unratedService, rate: 1000, description: 'Unrated' },
      { service_id: ratedService, rate: 2000, tax_rate_id: null, description: 'Do not tax' },
    ]);

    await moveDraftInvoiceToTaxProvider(invoiceId);

    const after = await saved(invoiceId);
    expect(after.charges.map((c) => [c.description, c.tax_treatment, Number(c.tax_amount)])).toEqual([
      ['Do not tax', 'non_taxable', 0],
      ['Unrated', 'taxable', 100],
    ]);
  });

  it('taxes the unrated components of a bundle without taxing the excluded ones', async () => {
    const { invoiceId } = await internalDraft();
    const bundle = uuidv4();
    await db('invoice_charges').where({ tenant, invoice_id: invoiceId }).del();
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, item_id: bundle, description: 'Bundle', quantity: 1, unit_price: 3000,
      net_amount: 3000, total_price: 3000, is_taxable: false, tax_treatment: 'non_taxable',
    });
    // Unrated; a rated service whose configuration excluded it; a legacy row inheriting the parent.
    for (const [serviceId, amount, taxable] of [
      [unratedService, 1000, false], [ratedService, 1500, false], [ratedService, 500, null],
    ] as const) {
      const detailId = uuidv4();
      await db('invoice_charge_details').insert({
        tenant, item_detail_id: detailId, item_id: bundle, service_id: serviceId, config_id: uuidv4(),
        quantity: 1, rate: amount,
      });
      await db('invoice_charge_fixed_details').insert({
        tenant, item_detail_id: detailId, allocated_amount: amount, is_taxable: taxable,
      });
    }

    await moveDraftInvoiceToTaxProvider(invoiceId);

    expect(calls[0].lines.map((line) => [line.amount, line.isExempt]).sort()).toEqual([
      [1000, false], [1500, true], [500, true],
    ].sort());
    expect((await saved(invoiceId)).header[0]).toBe(100);
  });

  it('reports a provider outage and leaves the moved draft pending', async () => {
    const { invoiceId } = await internalDraft();
    fake.setFault('down');

    const result = await moveDraftInvoiceToTaxProvider(invoiceId);

    expect(result).toMatchObject({ success: true, tax: { status: 'failed', message: 'The fake provider is down.' } });
    expect((await saved(invoiceId)).queued).toEqual([['calculate', 'pending']]);
    expect(await gate(invoiceId)).toMatchObject(NOT_CURRENT);
  });

  async function refused(invoiceId: string, message: RegExp) {
    const before = await saved(invoiceId);
    expect(await moveDraftInvoiceToTaxProvider(invoiceId)).toMatchObject({ actionError: expect.stringMatching(message) });
    expect(await saved(invoiceId)).toEqual(before);
    expect(calls).toHaveLength(0);
  }

  it.each([
    ['a finalized draft', { finalized_at: '2026-03-02' }, /unfinalized draft/],
    ['a sent invoice', { status: 'sent' }, /unfinalized draft/],
    ['tax handed to the accounting package', { tax_source: 'pending_external' }, /accounting package/],
    ['another provider', { tax_provider: 'other' }, /another tax provider/],
    ['the same provider', { tax_provider: 'fake' }, /already uses this tax provider/],
  ])('refuses %s', async (_label, change, message) => {
    const { invoiceId } = await internalDraft();
    await db('invoices').where({ tenant, invoice_id: invoiceId }).update(change);
    await refused(invoiceId, message);
  });

  it.each([
    ['being exported', 'xero', 'validating', 'pending', /being exported/],
    ['already exported', 'xero_csv', 'delivered', 'delivered', /already been exported/],
  ])('refuses an invoice %s', async (_label, adapter, batchStatus, lineStatus, message) => {
    const { invoiceId } = await internalDraft();
    const batchId = uuidv4();
    await db('accounting_export_batches').insert({
      tenant, batch_id: batchId, adapter_type: adapter, export_type: 'invoice', status: batchStatus,
    });
    await db('accounting_export_lines').insert({
      tenant, line_id: uuidv4(), batch_id: batchId, document_id: invoiceId, amount_cents: 10800,
      currency_code: 'USD', status: lineStatus,
    });
    await refused(invoiceId, message);
  });

  it('refuses when no provider is chosen, the flag is off, or the caller may not', async () => {
    const { invoiceId, clientId } = await internalDraft();

    await db('client_tax_settings').where({ tenant, client_id: clientId }).update({ tax_provider_override: 'none' });
    await refused(invoiceId, /No tax provider is chosen/);
    await db('client_tax_settings').where({ tenant, client_id: clientId }).update({ tax_provider_override: null });

    state.flagOn = false;
    await refused(invoiceId, /not enabled/);
    expect(await recalculateDraftInvoiceProviderTax(invoiceId)).toHaveProperty('actionError');
    state.flagOn = true;

    for (const change of [{ permitted: false }, { userType: 'client' }]) {
      Object.assign(state, { permitted: true, userType: 'internal' }, change);
      expect(await moveDraftInvoiceToTaxProvider(invoiceId)).toHaveProperty('permissionError');
      expect(await recalculateDraftInvoiceProviderTax(invoiceId)).toHaveProperty('permissionError');
    }
  });
});

describe('recalculating a provider draft', () => {
  it('asks again even when the tax is current', async () => {
    const { clientId } = await insertClient();
    const invoiceId = (await manualInvoice(clientId, oneLine())).invoice_id;
    await db('clients').where({ tenant, client_id: clientId }).update({ is_tax_exempt: true });
    calls = [];

    expect(await recalculateDraftInvoiceProviderTax(invoiceId))
      .toEqual({ success: true, tax: { status: 'calculated' } });

    expect(calls).toHaveLength(1);
    const after = await saved(invoiceId);
    expect([after.header, after.ledger]).toEqual([[0, 10000], 10000]);
  });

  it('returns why it failed', async () => {
    const { clientId } = await insertClient();
    const invoiceId = (await manualInvoice(clientId, oneLine())).invoice_id;
    fake.setFault('down');

    expect(await recalculateDraftInvoiceProviderTax(invoiceId))
      .toMatchObject({ success: true, tax: { status: 'failed', message: 'The fake provider is down.' } });
    expect(await gate(invoiceId)).toMatchObject(NOT_CURRENT);
  });

  it('refuses a draft without a provider, a finalized one and a missing one', async () => {
    const { invoiceId } = await internalDraft();
    expect(await recalculateDraftInvoiceProviderTax(invoiceId))
      .toMatchObject({ actionError: 'The invoice has no tax provider.' });
    await db('invoices').where({ tenant, invoice_id: invoiceId })
      .update({ tax_provider: 'fake', finalized_at: '2026-03-02' });
    expect(await recalculateDraftInvoiceProviderTax(invoiceId))
      .toMatchObject({ actionError: expect.stringMatching(/unfinalized draft/) });
    expect(await recalculateDraftInvoiceProviderTax(uuidv4())).toMatchObject({ actionError: 'Invoice not found.' });
    expect(calls).toHaveLength(0);
  });
});
