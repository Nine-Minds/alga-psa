import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test-utils/nextApiMock';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant } from '../../../test-utils/testDataFactory';
import { algapayAdjustmentTables, runWithTenant, tenantDb } from '@alga-psa/db';
import { manuallyExpireCredit, transferCredit } from '@alga-psa/billing/actions/creditActions';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/services/creditApplicationService';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { postNegativeInvoiceCredit } from '@alga-psa/billing/lib/negativeInvoiceCredit';
import { expiredCreditsHandler } from '@alga-psa/jobs/handlers/expiredCreditsHandler';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { reverseExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { postConsumedRefundCorrection } from '@alga-psa/billing/services/algapay/consumedRefundCorrection';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { getInvoiceForRendering, getInvoiceLineItems } from '@alga-psa/billing/actions/invoiceQueries';
import {
  getClientCreditHistory,
  getClientCreditSummary,
  getClientInvoiceById,
  getClientInvoiceLicenceBreakdown,
  getClientInvoiceLineItems,
  getClientInvoicePreview,
  getClientInvoices,
  downloadClientInvoicePdf,
  sendClientInvoiceEmail,
} from '@alga-psa/client-portal/actions/client-portal-actions/client-billing';
import {
  getClientInvoiceCreditHistory,
  getClientRefundCreditHistory,
  getClientRefundCreditOverview,
} from '@alga-psa/client-portal/actions/client-portal-actions/clientCreditActions';
import { getClientDocumentFolders, getClientDocuments } from '@alga-psa/client-portal/actions/client-portal-actions/client-documents';
import { getDashboardMetrics, getRecentActivity } from '@alga-psa/client-portal/actions/client-portal-actions/dashboard';
import { getInvoices } from '@alga-psa/client-portal/actions/account';
import { resolveClientPortalDocument } from '@alga-psa/client-portal/lib/clientDocumentAccess';
import { downloadDocument, getAuthorizedDocumentByFileId, getAuthorizedDocumentById } from '@alga-psa/documents/actions/documentActions';

/**
 * S29 — what a portal billing contact reads about refunds and credit with
 * `alga-pay` on, narrowed to the billing profiles they may see (F092, F093,
 * F094, F097).
 *
 * Every private column is seeded with a `PRIVATE-` marker so one assertion on
 * the serialized results covers the whole allowlist.
 */

const context = vi.hoisted(() => ({
  db: null as unknown as Knex,
  tenant: '',
  user: null as any,
  flag: true,
}));

vi.mock('@alga-psa/core/server', async (importOriginal) => ({
  ...await importOriginal<object>(),
  featureFlags: { isEnabled: async (key: string) => key === 'alga-pay' && context.flag },
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<object>(),
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getConnection: async () => context.db,
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const { runWithTenant: inTenant } = await import('@alga-psa/db');
  return {
    ...await importOriginal<object>(),
    getSession: async () => ({ user: { id: context.user.user_id, tenant: context.tenant } }),
    getCurrentUser: async () => context.user,
    withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
      inTenant(context.tenant, async () => action(context.user, { tenant: context.tenant }, ...args)),
  };
});

vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getCurrentUser: async () => context.user,
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getConnection: async () => context.db,
}));
vi.mock('server/src/lib/db', async (importOriginal) => ({
  ...await importOriginal<object>(),
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: async () => null }));

const DATE = '2026-01-01T12:00:00Z';
const SAFE_TEXT = 'Note written for the client';
const SHARED_FILE_SIZE = 8;

type Profile = 'head' | 'branch';

interface World {
  tenant: string;
  clientId: string;
  actor: string;
  profiles: Record<Profile, string>;
  restricted: any;
  unrestricted: any;
  refunds: Record<string, { invoiceId: string; adjustmentId: string }>;
  connectionId: string;
  mappingId: string;
  roleId: string;
  consumer: string;
  ordinaryCreditInvoice: string;
  documents: Record<'head' | 'branch' | 'branchCopy' | 'unrelated', { documentId: string; fileId: string }>;
}

let world: World;

const table = (name: string) => tenantDb(context.db, context.tenant).table(name);

async function insertInvoice(
  clientId: string,
  profileId: string | null,
  currency: string,
  total: number,
  extra: Record<string, unknown> = {},
) {
  const [invoice] = await table('invoices').insert({
    tenant: context.tenant, client_id: clientId, billing_profile_id: profileId,
    invoice_number: `INV-${randomUUID().slice(0, 8)}`, invoice_date: DATE, due_date: DATE,
    finalized_at: DATE, status: 'sent', subtotal: total, total_amount: total, tax: 0, credit_applied: 0,
    currency_code: currency, is_manual: true, tax_source: 'internal', ...extra,
  }).returning(['invoice_id', 'invoice_number']);
  const [charge] = await table('invoice_charges').insert({
    tenant: context.tenant, invoice_id: invoice.invoice_id, description: 'Service', is_manual: true,
    quantity: 1, unit_price: total, net_amount: total, total_price: total, tax_amount: 0,
  }).returning('item_id');
  return { invoiceId: invoice.invoice_id as string, itemId: charge.item_id as string };
}

async function createPortalUser(clientId: string, name: string, roleId: string) {
  const contactId = randomUUID();
  await table('contacts').insert({
    tenant: context.tenant, contact_name_id: contactId, client_id: clientId,
    full_name: name, email: `${contactId}@example.test`,
  });
  const userId = randomUUID();
  await table('users').insert({
    tenant: context.tenant, user_id: userId, username: userId, email: `${contactId}@example.test`,
    hashed_password: 'synthetic-disabled-account', user_type: 'client', contact_id: contactId,
  });
  await table('user_roles').insert({ tenant: context.tenant, user_id: userId, role_id: roleId });
  return {
    user_id: userId, tenant: context.tenant, user_type: 'client', contact_id: contactId,
    clientId, email: `${contactId}@example.test`, roles: [],
  };
}

interface RefundInput {
  profile: Profile;
  currency: string;
  mode: 'refund' | 'credit' | 'split' | 'repayment';
  cash?: number;
  credit?: number;
  method?: 'card' | 'ach_debit';
  cashState?: 'succeeded' | 'failed' | 'unknown';
}

async function createRefund(
  base: { clientId: string; actor: string; profiles: Record<Profile, string>; connectionId: string; mappingId: string },
  input: RefundInput,
) {
  const tenant = context.tenant;
  const cash = input.cash ?? 0;
  const credit = input.credit ?? 0;
  const gross = cash + credit;
  const profileId = base.profiles[input.profile];
  const { invoiceId, itemId } = await insertInvoice(base.clientId, profileId, input.currency, 10000, { status: 'paid' });
  const [payment] = await table('invoice_payments').insert({
    tenant, invoice_id: invoiceId, amount: 10000, payment_method: 'algapay', status: 'completed',
    notes: 'PRIVATE-payment-note',
    metadata: { algapay_method: input.method ?? 'card', provider_reason: 'PRIVATE-provider-reason' },
  }).returning('payment_id');
  const [delegation] = await table('algapay_invoice_delegations').insert({
    tenant, connection_id: base.connectionId, mapping_id: base.mappingId, invoice_id: invoiceId,
    merchant_ref: 'PRIVATE-merchant', provider: 'stripe',
  }).returning('delegation_id');
  const transactionRef = `PRIVATE-transaction-${randomUUID()}`;
  const allocationRef = `PRIVATE-allocation-${randomUUID()}`;
  const link = { tenant, connection_id: base.connectionId };
  await table('algapay_transaction_identities').insert({
    ...link, ...delegation, transaction_id: transactionRef, transaction_kind: 'payment',
    amount_minor: 10000, currency_code: input.currency, applied_at: DATE,
  });
  await table('algapay_allocation_identities').insert({
    ...link, allocation_id: allocationRef, transaction_id: transactionRef, invoice_id: invoiceId,
    alga_payment_id: payment.payment_id, amount_minor: 10000, currency_code: input.currency, applied_at: DATE,
  });

  const ledger = algapayAdjustmentTables(context.db, tenant);
  const repayment = input.mode === 'repayment';
  const amounts = (value: number) => ({
    gross_minor: value, discounted_base_minor: repayment ? 0 : value, discount_minor: 0, tax_minor: 0,
  });
  const [adjustment] = await ledger.adjustments().insert({
    connection_id: base.connectionId, source_invoice_id: invoiceId, source_payment_id: payment.payment_id,
    source_transaction_id: transactionRef, source_allocation_id: allocationRef,
    client_id: base.clientId, billing_profile_id: profileId, currency_code: input.currency,
    mode: input.mode, reason: 'PRIVATE-staff-reason', staff_notes: 'PRIVATE-staff-notes',
    client_safe_text: SAFE_TEXT, actor_user_id: base.actor, ...amounts(gross), cash_minor: cash, credit_minor: credit,
    quote_version: 'v1', submission_key: randomUUID(), payload_fingerprint: 'PRIVATE-fingerprint',
  });
  const adjustmentId = adjustment.adjustment_id as string;
  const components = repayment ? [] : await ledger.components().insert({
    adjustment_id: adjustmentId, source_invoice_id: invoiceId, source_item_id: itemId, quantity: '1',
    ...amounts(gross), tax_components: [], accounting_dimensions: {},
  });

  const legs: Record<string, { legId: string; attemptId: string }> = {};
  for (const [kind, value] of [['cash', cash], ['credit', credit]] as const) {
    if (!value) continue;
    const [leg] = await ledger.legs().insert({
      adjustment_id: adjustmentId, connection_id: base.connectionId, billing_profile_id: profileId,
      kind, reserved_minor: value,
    });
    const [attempt] = await ledger.attempts().insert([{
      adjustment_id: adjustmentId, connection_id: base.connectionId, leg_id: leg.leg_id, attempt_number: 1,
      failure_code: 'PRIVATE-failure-code', outcome_evidence: { detail: 'PRIVATE-evidence' },
      // Local credit issuance has no processor reference; a cash refund does.
      ...(kind === 'cash' ? { remote_ref: 'PRIVATE-remote-ref' } : {}),
    }]);
    if (!repayment) {
      await ledger.componentAllocations().insert({
        adjustment_id: adjustmentId, component_id: components[0].component_id, leg_id: leg.leg_id,
        ...amounts(value), tax_components: [], accounting_dimensions: {},
      });
    }
    legs[kind] = { legId: leg.leg_id, attemptId: attempt.attempt_id };
  }

  if (legs.credit) {
    await issueRefundCredit(context.db, { tenant, adjustmentId, ...legs.credit });
  }
  if (legs.cash) {
    const state = input.cashState ?? 'succeeded';
    if (state === 'succeeded') {
      const now = new Date();
      await runWithTenant(tenant, () => context.db.transaction(trx => reverseExternalPayment(trx, tenant, {
        invoiceId, collectionEnabled: true, amount: cash, provider: 'algapay',
        referenceNumber: `refund:PRIVATE-${randomUUID()}`, paymentDate: now.toISOString(),
        notes: 'PRIVATE-reversal-note', skipAlgaPayDelegationGuard: true, allowMultiplePartialReversals: true,
        settleFullyCredited: !repayment,
        paymentMetadata: { provider_reason: 'PRIVATE-reversal-reason' },
        transactionDescription: 'PRIVATE-reversal-description',
        transactionMetadata: { remote: 'PRIVATE-reversal-remote' },
        postReversalEffects: async (effectTrx, { paymentId, transactionId }) => {
          await algapayAdjustmentTables(effectTrx, tenant).effects().insert({
            adjustment_id: adjustmentId, leg_id: legs.cash.legId, attempt_id: legs.cash.attemptId,
            effect_kind: 'cash_reversal', source_effect_key: legs.cash.legId,
            transaction_id: transactionId, reversal_payment_id: paymentId, amount_minor: cash, posted_at: now,
          });
          if (!repayment) {
            const current = await algapayAdjustmentTables(effectTrx, tenant).adjustments()
              .findOne({ adjustment_id: adjustmentId });
            await postConsumedRefundCorrection(effectTrx, tenant, {
              adjustment: current, attempt: { leg_id: legs.cash.legId, attempt_id: legs.cash.attemptId },
            } as Parameters<typeof postConsumedRefundCorrection>[2], cash, now);
          }
        },
      })));
    }
    await ledger.legs().update({ leg_id: legs.cash.legId }, { state, updated_at: new Date() });
  }
  return { invoiceId, adjustmentId };
}

async function addOrdinaryCredit(
  clientId: string,
  profileId: string | null,
  currency: string,
  amount: number,
  description: string,
  invoiceId: string | null = null,
) {
  const identity = { tenant: context.tenant, client_id: clientId, currency_code: currency, amount };
  const [transaction] = await table('transactions').insert({
    ...identity, type: 'credit_issuance', status: 'completed', description, billing_profile_id: profileId,
    invoice_id: invoiceId, metadata: { internal: 'PRIVATE-transaction-metadata' },
  }).returning('transaction_id');
  await table('credit_tracking').insert({
    ...identity, ...transaction, remaining_amount: amount, billing_profile_id: profileId, is_expired: false,
    expiration_date: '2030-06-30T00:00:00Z',
  });
}

async function addDocument(clientId: string, actor: string, invoiceId: string | null, fileId: string | null = null) {
  const documentId = randomUUID();
  const file = fileId ?? randomUUID();
  if (!fileId) {
    await table('external_files').insert({
      tenant: context.tenant, file_id: file, file_name: 'invoice.pdf', original_name: 'invoice.pdf',
      mime_type: 'application/pdf', file_size: SHARED_FILE_SIZE, storage_path: `portal/${file}`, uploaded_by_id: actor,
    });
  }
  await table('documents').insert({
    tenant: context.tenant, document_id: documentId, document_name: `doc-${documentId}.pdf`, file_id: file,
    mime_type: 'application/pdf', file_size: SHARED_FILE_SIZE, user_id: actor, created_by: actor,
    is_client_visible: true, folder_path: invoiceId ? `/Invoices/${documentId}` : '/Shared',
  });
  await table('document_associations').insert({
    tenant: context.tenant, document_id: documentId, entity_type: 'client', entity_id: clientId,
  });
  if (invoiceId) {
    await table('document_associations').insert({
      tenant: context.tenant, document_id: documentId, entity_type: 'invoice', entity_id: invoiceId,
    });
  }
  return { documentId, fileId: file };
}

async function buildWorld(): Promise<World> {
  const tenant = await createTenant(context.db, 'Portal refund credit');
  context.tenant = tenant;
  const [client] = await table('clients').insert({
    tenant, client_name: 'Two profile client', billing_cycle: 'monthly', default_currency_code: 'CAD',
  }).returning('client_id');
  const clientId = client.client_id as string;
  const [head, branch] = await table('client_billing_profiles').insert([
    { tenant, client_id: clientId, name: 'Head office', is_default: true },
    { tenant, client_id: clientId, name: 'Branch', is_default: false },
  ]).returning('billing_profile_id');
  const profiles = { head: head.billing_profile_id as string, branch: branch.billing_profile_id as string };
  const actor = randomUUID();
  await table('users').insert({
    tenant, user_id: actor, email: `${actor}@example.test`, username: actor,
    hashed_password: 'synthetic-disabled-account', user_type: 'internal',
  });
  await table('default_billing_settings').insert({
    tenant, enable_credit_expiration: true, credit_expiration_days: 3650, credit_expiration_notification_days: [7],
  });
  await table('client_billing_settings').insert({
    tenant, client_id: clientId, enable_credit_expiration: true, credit_expiration_days: 3650,
    zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false,
  });

  const roleId = randomUUID();
  await table('roles').insert({ tenant, role_id: roleId, role_name: 'Portal finance', msp: false, client: true });
  for (const resource of ['billing', 'document']) {
    const permissionId = randomUUID();
    await table('permissions').insert({
      tenant, permission_id: permissionId, resource, action: 'read', msp: false, client: true,
    });
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }
  const restricted = await createPortalUser(clientId, 'Restricted contact', roleId);
  const unrestricted = await createPortalUser(clientId, 'Unrestricted contact', roleId);
  await table('client_portal_user_billing_profiles').insert({
    tenant, user_id: restricted.user_id, billing_profile_id: profiles.head,
  });

  const connectionId = randomUUID();
  await table('algapay_connections').insert({
    tenant, connection_id: connectionId, installation_ref: `PRIVATE-install-${tenant}`, tenant_ref: `PRIVATE-tenant-${tenant}`,
  });
  const [mapping] = await table('algapay_merchant_mappings').insert({
    tenant, connection_id: connectionId, merchant_ref: 'PRIVATE-merchant', provider: 'stripe',
  }).returning('mapping_id');
  const base = { clientId, actor, profiles, connectionId, mappingId: mapping.mapping_id as string };

  const refunds = {
    split: await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'split', credit: 5000, cash: 3000 }),
    cashOnly: await createRefund(base, { profile: 'branch', currency: 'USD', mode: 'refund', cash: 2500, method: 'ach_debit' }),
    repayment: await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'repayment', cash: 4000 }),
    failed: await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'refund', cash: 1100, cashState: 'failed' }),
    pending: await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'refund', cash: 1200, cashState: 'unknown' }),
    branchCredit: await createRefund(base, { profile: 'branch', currency: 'CAD', mode: 'credit', credit: 2000 }),
  };

  // Ordinary credit: one legacy (no profile, so the default's) and one of the branch.
  await addOrdinaryCredit(clientId, null, 'CAD', 700, 'Goodwill credit');
  const ordinaryCreditInvoice = (await insertInvoice(clientId, profiles.branch, 'USD', 900)).invoiceId;
  await addOrdinaryCredit(clientId, profiles.branch, 'USD', 900, 'Branch goodwill', ordinaryCreditInvoice);

  // Use 2000 of the head office's credit, then restore it.
  // Finalized after the refund credit was issued, so it may draw on it.
  const consumer = (await insertInvoice(clientId, profiles.head, 'CAD', 2000, {
    finalized_at: new Date(Date.now() + 60_000).toISOString(),
  })).invoiceId;
  await runWithTenant(tenant, async () => {
    await applyCreditToInvoiceInternal(tenant, { user_id: actor } as any, clientId, consumer, 2000, {
      systemPolicy: true, refundCreditFinalizedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await context.db.transaction(async trx => {
      await tenantDb(trx, tenant).table('invoices').where({ invoice_id: consumer }).forUpdate().first();
      await reverseCreditApplicationsForInvoice(trx, tenant, consumer, actor, 'PRIVATE-reversal-reason' as any);
    });
  });

  const headDoc = await addDocument(clientId, actor, refunds.split.invoiceId);
  const branchDoc = await addDocument(clientId, actor, refunds.cashOnly.invoiceId);
  // A second row over the branch PDF with no invoice link of its own.
  const branchCopy = await addDocument(clientId, actor, null, branchDoc.fileId);
  const unrelated = await addDocument(clientId, actor, null);

  return {
    tenant, clientId, actor, profiles, restricted, unrestricted, refunds, consumer, ordinaryCreditInvoice,
    connectionId, mappingId: base.mappingId, roleId,
    documents: { head: headDoc, branch: branchDoc, branchCopy, unrelated },
  };
}

/**
 * A further client with no refund records on its default profile: ordinary
 * credit issued against one invoice there and applied to another.
 */
async function createOrdinaryCreditClient() {
  const [client] = await table('clients').insert({
    tenant: context.tenant, client_name: `Ordinary credit ${randomUUID().slice(0, 8)}`,
    billing_cycle: 'monthly', default_currency_code: 'CAD',
  }).returning('client_id');
  const clientId = client.client_id as string;
  const [head, branch] = await table('client_billing_profiles').insert([
    { tenant: context.tenant, client_id: clientId, name: 'Head office', is_default: true },
    { tenant: context.tenant, client_id: clientId, name: 'Branch', is_default: false },
  ]).returning('billing_profile_id');
  const profiles = { head: head.billing_profile_id as string, branch: branch.billing_profile_id as string };
  const restricted = await createPortalUser(clientId, 'Restricted contact', world.roleId);
  const unrestricted = await createPortalUser(clientId, 'Unrestricted contact', world.roleId);
  await table('client_portal_user_billing_profiles').insert({
    tenant: context.tenant, user_id: restricted.user_id, billing_profile_id: profiles.head,
  });

  const source = (await insertInvoice(clientId, profiles.head, 'CAD', 700)).invoiceId;
  await addOrdinaryCredit(clientId, profiles.head, 'CAD', 700, 'Goodwill credit', source);
  const consumer = (await insertInvoice(clientId, profiles.head, 'CAD', 700)).invoiceId;
  await runWithTenant(context.tenant, () => applyCreditToInvoiceInternal(
    context.tenant, { user_id: world.actor } as any, clientId, consumer, 700, { systemPolicy: true },
  ));
  return { clientId, profiles, restricted, unrestricted, invoices: [source, consumer] };
}

const as = (user: any) => { context.user = user; };

function ok<T>(value: T): Exclude<T, { actionError: string } | { permissionError: string }> {
  expect(value).not.toHaveProperty('actionError');
  expect(value).not.toHaveProperty('permissionError');
  return value as any;
}

async function allHistory(pageSize: number) {
  const first = ok(await getClientRefundCreditHistory({ page: 1, pageSize }));
  const events = [...first.events];
  for (let page = 2; page <= Math.ceil(first.total / pageSize); page += 1) {
    const next = ok(await getClientRefundCreditHistory({ page, pageSize }));
    expect(next.total).toBe(first.total);
    events.push(...next.events);
  }
  return { total: first.total, events };
}

const balanceKey = (balance: { billingProfileName: string | null; currencyCode: string }) =>
  `${balance.billingProfileName}:${balance.currencyCode}`;

const invoiceIdsOf = async () => ok(await getClientInvoices()).map((invoice: any) => invoice.invoice_id as string);

const branchInvoices = () => [
  world.refunds.cashOnly.invoiceId, world.refunds.branchCredit.invoiceId, world.ordinaryCreditInvoice,
];

describe('portal refunds and credit, scoped to permitted billing profiles', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    context.db = await createTestDbConnection({ runSeeds: false });
    context.flag = true;
    world = await buildWorld();
  }, 600_000);

  beforeEach(() => {
    context.flag = true;
    context.tenant = world.tenant;
  });

  afterAll(async () => {
    await context.db?.destroy();
  });

  it('shows balances per profile and currency, never summed, with refund credit kept apart', async () => {
    as(world.unrestricted);
    const all = ok(await getClientRefundCreditOverview());
    expect(all.showProfileNames).toBe(true);
    expect(all.hasRefundRecords).toBe(true);
    expect(all.balances.map((balance) => [balanceKey(balance), balance.ordinaryAvailableMinor, balance.refundAvailableMinor, balance.refundHeldMinor]))
      .toEqual([
        ['Head office:CAD', 700, 5000, 0],
        ['Branch:CAD', 0, 2000, 0],
        ['Branch:USD', 900, 0, 0],
      ]);
    const head = all.balances[0];
    expect(head.refundCredits[0]).toMatchObject({ expirationDate: null, description: null });
    expect(head.refundCredits[0].sourceInvoices.map((ref) => ref.invoiceId)).toEqual([world.refunds.split.invoiceId]);
    expect(head.refundCredits[0].creditNote?.href).toContain('/client-portal/billing?tab=invoices&invoiceId=');
    expect(head.ordinaryCredits[0]).toMatchObject({ description: 'Goodwill credit', expirationDate: '2030-06-30T00:00:00.000Z' });
    expect(all.repaymentsDue).toEqual([expect.objectContaining({
      amountDueMinor: 4000, currencyCode: 'CAD',
      invoice: expect.objectContaining({ invoiceId: world.refunds.repayment.invoiceId }),
    })]);

    as(world.restricted);
    const own = ok(await getClientRefundCreditOverview());
    expect(own.showProfileNames).toBe(false);
    expect(own.balances.map(balanceKey)).toEqual(['Head office:CAD']);
    expect(own.repaymentsDue).toHaveLength(1);
    expect(JSON.stringify(own)).not.toContain(world.profiles.branch);
  });

  it('itemises split, cash-only, repayment, failed and pending cash once each', async () => {
    as(world.unrestricted);
    const { events } = await allHistory(50);
    const of = (kind: string) => events.filter((event) => event.kind === kind);

    expect(of('cash_returned').map((event) => [event.amountMinor, event.currencyCode, event.method, event.billingProfileName]).sort())
      .toEqual([[2500, 'USD', 'bank_account', 'Branch'], [3000, 'CAD', 'card', 'Head office']]);
    expect(of('repayment')).toEqual([expect.objectContaining({ amountMinor: 4000, amountDueMinor: 4000 })]);
    expect(of('cash_not_completed')).toEqual([expect.objectContaining({ amountMinor: null, billingProfileName: 'Head office' })]);
    expect(of('cash_in_progress')).toEqual([expect.objectContaining({ amountMinor: null })]);

    const issued = of('credit_issued').filter((event) => event.nonExpiringMinor > 0);
    expect(issued.map((event) => event.amountMinor).sort()).toEqual([2000, 5000]);
    for (const event of issued) {
      expect(event.sourceInvoices).toHaveLength(1);
      expect(event.creditNote).not.toBeNull();
      expect(event.clientSafeText).toBe(SAFE_TEXT);
      expect(event.remainingMinor).toBe(event.amountMinor);
    }
    expect(of('credit_applied')).toEqual([expect.objectContaining({
      amountMinor: 2000, nonExpiringMinor: 1300, billingProfileName: 'Head office',
      invoice: expect.objectContaining({ invoiceId: world.consumer }),
    })]);
    expect(of('credit_restored')).toEqual([expect.objectContaining({
      amountMinor: 2000, nonExpiringMinor: 1300, billingProfileName: 'Head office', description: null,
      invoice: expect.objectContaining({ invoiceId: world.consumer }),
    })]);
    // The consumed correction of a cash refund is not spendable credit.
    expect(events).toHaveLength(11);
  });

  it('pages the scoped union with a stable order and a matching total', async () => {
    as(world.restricted);
    const restricted = await allHistory(3);
    expect(restricted.total).toBe(8);
    expect(new Set(restricted.events.map((event) => event.eventId)).size).toBe(8);
    expect(restricted.events.every((event) => event.billingProfileId === world.profiles.head)).toBe(true);
    expect(restricted.events).toEqual((await allHistory(50)).events);
    const times = restricted.events.map((event) => event.occurredAt);
    expect([...times].sort().reverse()).toEqual(times);

    as(world.unrestricted);
    const all = await allHistory(4);
    expect(all.total).toBe(11);
    expect(new Set(all.events.map((event) => event.eventId)).size).toBe(11);
    expect(ok(await getClientRefundCreditHistory({ billingProfileId: world.profiles.branch })).total).toBe(3);
  });

  it('refuses a profile the contact may not see, and malformed input', async () => {
    as(world.restricted);
    expect(await getClientRefundCreditHistory({ billingProfileId: world.profiles.branch })).toHaveProperty('permissionError');
    expect(await getClientRefundCreditHistory({ clientId: randomUUID() } as any)).toHaveProperty('actionError');
    expect(await getClientRefundCreditHistory({ pageSize: 10_000 })).toHaveProperty('actionError');
  });

  it('shows records on the source and consuming invoice, and answers alike for hidden and missing invoices', async () => {
    as(world.restricted);
    const source = ok(await getClientInvoiceCreditHistory({ invoiceId: world.refunds.split.invoiceId, pageSize: 50 }));
    expect(source.events.map((event) => event.kind).sort())
      .toEqual(['cash_returned', 'credit_applied', 'credit_issued', 'credit_restored']);
    const consumer = ok(await getClientInvoiceCreditHistory({ invoiceId: world.consumer }));
    expect(consumer.events.map((event) => event.kind).sort()).toEqual(['credit_applied', 'credit_restored']);

    const missing = await getClientInvoiceCreditHistory({ invoiceId: randomUUID() });
    expect(missing).toHaveProperty('actionError');
    for (const invoiceId of branchInvoices()) {
      expect(await getClientInvoiceCreditHistory({ invoiceId })).toEqual(missing);
    }
  });

  it('shows no invoice section for ordinary credit when no refund record is in scope', async () => {
    const other = await createOrdinaryCreditClient();
    for (const user of [other.restricted, other.unrestricted]) {
      as(user);
      // The ordinary credit events exist; only the refund gate hides them.
      expect((await allHistory(50)).events.map((event) => event.kind).sort())
        .toEqual(['credit_applied', 'credit_issued']);
      expect(ok(await getClientRefundCreditOverview()).hasRefundRecords).toBe(false);
      for (const invoiceId of other.invoices) {
        expect(ok(await getClientInvoiceCreditHistory({ invoiceId }))).toMatchObject({ events: [], total: 0 });
      }
    }
  });

  it('does not reveal a sibling profile’s refund records through the invoice section', async () => {
    const other = await createOrdinaryCreditClient();
    await createRefund(
      { ...world, clientId: other.clientId, profiles: other.profiles },
      { profile: 'branch', currency: 'CAD', mode: 'refund', cash: 500 },
    );

    as(other.restricted);
    expect(ok(await getClientRefundCreditOverview()).hasRefundRecords).toBe(false);
    for (const invoiceId of other.invoices) {
      expect(ok(await getClientInvoiceCreditHistory({ invoiceId }))).toMatchObject({ events: [], total: 0 });
    }

    // A contact who may see the refund gets the section, ordinary events included.
    as(other.unrestricted);
    const [, consumer] = other.invoices;
    expect(ok(await getClientInvoiceCreditHistory({ invoiceId: consumer })).events.map((event) => event.kind))
      .toEqual(['credit_applied']);
  });

  it('scopes the existing invoice and credit actions for a restricted contact', async () => {
    as(world.unrestricted);
    const everything = await invoiceIdsOf();
    expect(everything).toEqual(expect.arrayContaining(branchInvoices()));

    as(world.restricted);
    const visible = await invoiceIdsOf();
    for (const invoiceId of branchInvoices()) expect(visible).not.toContain(invoiceId);
    expect(visible).toEqual(expect.arrayContaining([world.consumer, world.refunds.split.invoiceId]));

    const own = (await table('invoices').where({ client_id: world.clientId, billing_profile_id: world.profiles.head })
      .pluck('invoice_id')) as string[];
    expect(visible.sort()).toEqual(own.sort());

    const account = ok(await getInvoices()) as any[];
    expect(account.map((invoice) => invoice.id).sort()).toEqual(own.sort());
    const activity = JSON.stringify(ok(await getRecentActivity()));
    const branchNumbers = (await table('invoices').where({ billing_profile_id: world.profiles.branch })
      .pluck('invoice_number')) as string[];
    for (const number of branchNumbers) expect(activity).not.toContain(number);

    const summary = ok(await getClientCreditSummary());
    expect(summary.available_credit).toBe(700);
    expect(summary.credits.map((credit) => credit.amount).sort()).toEqual([5000, 700]);
    const history = ok(await getClientCreditHistory());
    expect(history).toHaveLength(4);
    expect(history.every((entry) => entry.balance_after === null)).toBe(true);
    expect(history.map((entry) => Math.abs(entry.amount)).sort()).toEqual([2000, 2000, 5000, 700]);
  });

  it('counts only permitted pending invoices on the dashboard while alga-pay is on', async () => {
    // A client of its own: the world's invoice sets are asserted exactly elsewhere.
    const other = await createOrdinaryCreditClient();
    const branchOnly = await createPortalUser(other.clientId, 'Branch contact', world.roleId);
    await table('client_portal_user_billing_profiles').insert({
      tenant: context.tenant, user_id: branchOnly.user_id, billing_profile_id: other.profiles.branch,
    });
    const pending = { finalized_at: null, status: 'draft' };
    // Different numbers per profile, so no wrong subset can give the right count.
    for (const [profileId, howMany] of [[other.profiles.head, 1], [null, 2], [other.profiles.branch, 4]] as const) {
      for (let index = 0; index < howMany; index += 1) {
        await insertInvoice(other.clientId, profileId, 'CAD', 100, pending);
      }
    }
    const count = async (user: any) => {
      as(user);
      return ok(await getDashboardMetrics()).pendingInvoices;
    };

    expect(await count(other.restricted)).toBe(3);
    expect(await count(branchOnly)).toBe(4);
    expect(await count(other.unrestricted)).toBe(7);

    context.flag = false;
    for (const user of [other.restricted, branchOnly, other.unrestricted]) {
      expect(await count(user)).toBe(7);
    }
  });

  it('keeps an invoice still waiting for its accounting number out of every portal view', async () => {
    // A client of its own, with a refund record so the per-invoice section is open.
    const other = await createOrdinaryCreditClient();
    await createRefund(
      { ...world, clientId: other.clientId, profiles: other.profiles },
      { profile: 'head', currency: 'CAD', mode: 'refund', cash: 500 },
    );
    const provisional = `PROV-${randomUUID().slice(0, 8)}`;
    const pending = { invoice_number: provisional, invoice_number_source: 'pending_external' };
    const source = (await insertInvoice(other.clientId, other.profiles.head, 'CAD', 900, pending)).invoiceId;
    // The description quotes the number, as project-deposit and negative-invoice credit do.
    await addOrdinaryCredit(other.clientId, other.profiles.head, 'CAD', 900, `Credit from invoice ${provisional}`, source);
    const consumer = (await insertInvoice(other.clientId, other.profiles.head, 'CAD', 300, {
      ...pending, invoice_number: `${provisional}-USED`,
    })).invoiceId;
    await runWithTenant(context.tenant, () => applyCreditToInvoiceInternal(
      context.tenant, { user_id: world.actor } as any, other.clientId, consumer, 300, { systemPolicy: true },
    ));

    for (const user of [other.restricted, other.unrestricted]) {
      as(user);
      const overview = ok(await getClientRefundCreditOverview());
      const { events } = await allHistory(50);
      // The events and the remaining credit stay; only the invoice is withheld.
      expect(events.filter((event) => event.kind === 'credit_applied' && event.amountMinor === 300))
        .toEqual([expect.objectContaining({ invoice: null })]);
      expect(events.filter((event) => event.kind === 'credit_issued' && event.amountMinor === 900))
        .toEqual([expect.objectContaining({ sourceInvoices: [], description: null })]);
      const shown = JSON.stringify([
        overview, events, await getClientCreditSummary(), await getClientCreditHistory(), await getRecentActivity(),
      ]);
      for (const hidden of [provisional, source, consumer]) expect(shown).not.toContain(hidden);

      const missing = await getClientInvoiceCreditHistory({ invoiceId: randomUUID() });
      expect(missing).toHaveProperty('actionError');
      for (const invoiceId of [source, consumer]) {
        expect(await getClientInvoiceCreditHistory({ invoiceId })).toEqual(missing);
      }
    }

    for (const flag of [true, false]) {
      context.flag = flag;
      for (const user of [other.restricted, other.unrestricted]) {
        as(user);
        const listed = [
          ...await invoiceIdsOf(),
          ...(ok(await getInvoices()) as any[]).map((invoice) => invoice.id as string),
        ];
        expect(listed).toContain(other.invoices[0]);
        expect(listed).not.toContain(source);
        expect(listed).not.toContain(consumer);
        const history = ok(await getClientCreditHistory());
        expect(history.map((entry) => entry.invoice_number)).not.toContain(`${provisional}-USED`);
        expect(history.map((entry) => entry.invoice_number)).not.toContain(provisional);
      }
    }
  });

  it('resolves profile and currency of credit history rows', async () => {
    const other = await createOrdinaryCreditClient();
    const { clientId, profiles } = other;
    const branchOnly = await createPortalUser(clientId, 'Branch contact', world.roleId);
    await table('client_portal_user_billing_profiles').insert({
      tenant: context.tenant, user_id: branchOnly.user_id, billing_profile_id: profiles.branch,
    });
    as(other.restricted);
    const headBefore = await allHistory(50);

    // Opens the per-invoice section for the owning profile.
    await createRefund(
      { ...world, clientId, profiles },
      { profile: 'branch', currency: 'CAD', mode: 'refund', cash: 500 },
    );
    const [target] = await table('clients').insert({
      tenant: context.tenant, client_name: `Transfer target ${randomUUID().slice(0, 8)}`,
      billing_cycle: 'monthly', default_currency_code: 'CAD',
    }).returning('client_id');
    await table('client_billing_profiles').insert({
      tenant: context.tenant, client_id: target.client_id, name: 'Target default', is_default: true,
    });

    // Staff with the permissions the real writers ask for.
    const staffRole = randomUUID();
    await table('roles').insert({
      tenant: context.tenant, role_id: staffRole, role_name: 'Credit staff', msp: true, client: false,
    });
    for (const [resource, action] of [['credit', 'update'], ['credit', 'transfer'], ['invoice', 'void']]) {
      const permissionId = randomUUID();
      await table('permissions').insert({
        tenant: context.tenant, permission_id: permissionId, resource, action, msp: true, client: false,
      });
      await table('role_permissions').insert({ tenant: context.tenant, role_id: staffRole, permission_id: permissionId });
    }
    await table('user_roles').insert({ tenant: context.tenant, user_id: world.actor, role_id: staffRole });
    const staff = { user_id: world.actor, tenant: context.tenant, user_type: 'internal', roles: [] };

    const branchCredit = async (description: string) => {
      await addOrdinaryCredit(clientId, profiles.branch, 'CAD', 400, description);
      const transaction = await table('transactions').where({ client_id: clientId, description }).first();
      const credit = await table('credit_tracking').where({ transaction_id: transaction.transaction_id }).first();
      return { creditId: credit.credit_id as string, transactionId: transaction.transaction_id as string };
    };
    const lapsed = await branchCredit('Lapsed credit');
    const expired = await branchCredit('Expired by staff');
    const moved = await branchCredit('Moved credit');
    await table('credit_tracking').where({ credit_id: lapsed.creditId })
      .update({ expiration_date: '2020-01-01T00:00:00Z' });
    const creditNote = (await insertInvoice(clientId, profiles.branch, 'CAD', -250)).invoiceId;
    const note = await table('invoices').where({ invoice_id: creditNote }).first();
    await context.db.transaction(trx => postNegativeInvoiceCredit(
      trx, context.tenant, note, async () => '2030-06-30T00:00:00Z',
    ));

    const idsBefore = await table('transactions').where({ client_id: clientId }).pluck('transaction_id');
    await expiredCreditsHandler({ tenantId: context.tenant, clientId });
    as(staff);
    ok(await manuallyExpireCredit(expired.creditId, world.actor));
    ok(await transferCredit(moved.creditId, target.client_id, 100, world.actor));
    expect(await voidInvoice(creditNote, 'Issued in error')).toMatchObject({ success: true });

    // A row carrying both links follows the reversal link.
    const headIssue = await table('transactions')
      .where({ client_id: clientId, type: 'credit_issuance', billing_profile_id: profiles.head }).first();
    await table('transactions').insert({
      tenant: context.tenant, client_id: clientId, type: 'credit_adjustment', status: 'completed', amount: -1,
      related_transaction_id: headIssue.transaction_id, metadata: { reversal_of: expired.transactionId },
    });

    const written: any[] = await table('transactions')
      .where({ client_id: clientId }).whereNotIn('transaction_id', idsBefore)
      // The void also posts the cancellation itself, which is not a credit row.
      .whereNot('type', 'invoice_cancelled');
    const ids = written.map(row => row.transaction_id as string).sort();
    expect(written.map(row => row.type).sort()).toEqual(
      ['credit_adjustment', 'credit_adjustment', 'credit_expiration', 'credit_expiration', 'credit_transfer']);
    expect(written.map(row => row.billing_profile_id)).toEqual(written.map(() => null));
    const newest = (rows: Array<{ id: string; profile?: string | null; currency: string | null }>) =>
      rows.filter(row => ids.includes(row.id)).sort((a, b) => a.id.localeCompare(b.id));
    const eventRows = (events: any[]) => newest(events.map(event => ({
      id: event.eventId, profile: event.billingProfileName, currency: event.currencyCode,
    })));

    as(other.restricted);
    const head = await allHistory(50);
    expect(head.total).toBe(headBefore.total);
    expect(eventRows(head.events)).toEqual([]);
    expect(newest(ok(await getClientCreditHistory()).map(row => (
      { id: row.transaction_id, currency: row.currency_code })))).toEqual([]);

    for (const user of [branchOnly, other.unrestricted]) {
      as(user);
      expect(eventRows((await allHistory(50)).events))
        .toEqual(ids.map(id => ({ id, profile: 'Branch', currency: 'CAD' })));
      expect(newest(ok(await getClientCreditHistory()).map(row => (
        { id: row.transaction_id, currency: row.currency_code }))))
        .toEqual(ids.map(id => ({ id, currency: 'CAD' })));
      const invoiceHistory: any = ok(await getClientInvoiceCreditHistory({ invoiceId: creditNote }));
      const clawback = written.find(row => row.invoice_id === creditNote).transaction_id;
      expect(invoiceHistory.events.filter((event: any) => event.eventId === clawback)).toEqual([
        // The void took the credit back, so it must not read as given back.
        expect.objectContaining({
          currencyCode: 'CAD', billingProfileName: 'Branch', kind: 'credit_adjusted', amountMinor: -250,
          creditNote: expect.objectContaining({ invoiceId: creditNote }),
        }),
      ]);
    }

    // With the flag off the older history reports the rows as stored.
    context.flag = false;
    as(other.restricted);
    expect(newest(ok(await getClientCreditHistory()).map(row => (
      { id: row.transaction_id, currency: row.currency_code }))))
      .toEqual(ids.map(id => ({ id, currency: written.find(row => row.transaction_id === id).currency_code })));
  });

  it('denies every invoice action for a sibling profile exactly like a missing invoice', async () => {
    as(world.restricted);
    const actions: Array<(id: string) => Promise<unknown>> = [
      getClientInvoiceById,
      getClientInvoiceLicenceBreakdown,
      getClientInvoiceLineItems,
      getClientInvoicePreview,
      downloadClientInvoicePdf,
      sendClientInvoiceEmail,
      (id) => getInvoiceForRendering(id),
      (id) => getInvoiceLineItems(id),
    ];
    const settle = (action: (id: string) => Promise<unknown>, id: string) =>
      action(id).then((value) => ({ value }), (error: Error) => ({ error: error.message }));
    for (const action of actions) {
      const missing = await settle(action, randomUUID());
      expect(await settle(action, world.refunds.cashOnly.invoiceId)).toEqual(missing);
    }
    ok(await getClientInvoiceById(world.refunds.split.invoiceId));
  });

  it('denies sibling invoice documents by id and file id, in the portal and in shared authorization', async () => {
    const { documents } = world;
    const read = (user: any, document: { documentId: string; fileId: string }) =>
      runWithTenant(world.tenant, () => context.db.transaction(async (trx) => ({
        byId: Boolean(await getAuthorizedDocumentById(trx, world.tenant, user, document.documentId)),
        byFile: Boolean(await getAuthorizedDocumentByFileId(trx, world.tenant, user, document.fileId)),
        portal: Boolean(await resolveClientPortalDocument(trx, world.tenant, user, document.documentId)),
      })));
    const open = { byId: true, byFile: true, portal: true };
    const denied = { byId: false, byFile: false, portal: false };

    as(world.restricted);
    expect(await read(world.restricted, documents.branch)).toEqual(denied);
    expect(await read(world.restricted, documents.branchCopy)).toEqual(denied);
    expect(await read(world.restricted, documents.head)).toEqual(open);
    expect(await read(world.restricted, documents.unrelated)).toEqual(open);
    const listed = ok(await getClientDocuments(1, 50)) as any;
    expect(listed.total).toBe(2);
    expect(listed.documents.map((document: any) => document.document_id).sort())
      .toEqual([documents.head.documentId, documents.unrelated.documentId].sort());
    expect(JSON.stringify(ok(await getClientDocumentFolders()))).not.toContain(documents.branch.documentId);

    as(world.unrestricted);
    expect(await read(world.unrestricted, documents.branch)).toEqual(open);
    expect((ok(await getClientDocuments(1, 50)) as any).total).toBe(4);

    const staff = { user_id: world.actor, tenant: world.tenant, user_type: 'internal', roles: [] };
    const staffRead = await runWithTenant(world.tenant, () => context.db.transaction(async (trx) =>
      Boolean(await getAuthorizedDocumentById(trx, world.tenant, staff as any, documents.branch.documentId))));
    expect(staffRead).toBe(true);
  });

  it('answers hidden invoice files like missing ones on the view, download and action paths', async () => {
    const { documents } = world;
    const { GET: view } = await import('@/app/api/documents/view/[fileId]/route');
    const { GET: download } = await import('@/app/api/documents/download/[fileId]/route');
    const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
    const call = async (route: typeof view, id: string) => answer(await route(
      new NextRequest(`http://app.test/api/documents/${id}`), { params: Promise.resolve({ fileId: id }) }));

    as(world.restricted);
    for (const route of [view, download]) {
      const missing = await call(route, randomUUID());
      expect(missing.status).toBe(404);
      for (const id of [documents.branch.fileId, documents.branch.documentId, documents.branchCopy.documentId]) {
        expect(await call(route, id)).toEqual(missing);
      }
    }
    const missingAction = await answer(await downloadDocument(randomUUID()) as Response);
    expect(missingAction.status).toBe(404);
    for (const id of [documents.branch.fileId, documents.branch.documentId]) {
      expect(await answer(await downloadDocument(id) as Response)).toEqual(missingAction);
    }
  });

  it('returns no private text from any field, on either path', async () => {
    // Guard against a vacuous pass: the markers really are in the data.
    expect(JSON.stringify(await table('transactions'))).toContain('PRIVATE-reversal-reason');
    for (const user of [world.restricted, world.unrestricted]) {
      as(user);
      const results: unknown[] = [
        await getClientRefundCreditOverview(),
        await allHistory(50),
        await getClientCreditSummary(),
        await getClientCreditHistory(),
        await getClientInvoices(),
        await getInvoices(),
        await getRecentActivity(),
        await getClientInvoiceCreditHistory({ invoiceId: world.consumer }),
      ];
      for (const invoiceId of [world.refunds.split.invoiceId, world.refunds.repayment.invoiceId]) {
        results.push(
          await getClientInvoiceById(invoiceId),
          await getClientInvoiceLineItems(invoiceId),
          await getClientInvoiceCreditHistory({ invoiceId, pageSize: 50 }),
        );
        const preview = ok(await getClientInvoicePreview(invoiceId));
        // A refusal would hold no private text either.
        expect(preview.invoice.invoice_id).toBe(invoiceId);
        results.push(preview);
      }
      expect(JSON.stringify(results)).not.toContain('PRIVATE-');
    }
  });

  it('keeps an archived profile’s refund credit visible as held', async () => {
    await table('client_billing_profiles').where({ billing_profile_id: world.profiles.branch }).update({ is_active: false });
    try {
      as(world.unrestricted);
      const overview = ok(await getClientRefundCreditOverview());
      expect(overview.balances.find((balance) => balanceKey(balance) === 'Branch:CAD'))
        .toMatchObject({ refundAvailableMinor: 0, refundHeldMinor: 2000 });
      const { events } = await allHistory(50);
      expect(events.find((event) => event.kind === 'credit_issued' && event.amountMinor === 2000))
        .toMatchObject({ held: true, remainingMinor: 2000 });
    } finally {
      await table('client_billing_profiles').where({ billing_profile_id: world.profiles.branch }).update({ is_active: true });
    }
  });

  it('states the credit drawdown policy from client override, then tenant default', async () => {
    as(world.restricted);
    expect(ok(await getClientRefundCreditOverview()).autoApplyEnabled).toBe(true);
    await table('client_billing_settings').where({ client_id: world.clientId }).update({ credit_auto_apply_enabled: false });
    try {
      expect(ok(await getClientRefundCreditOverview()).autoApplyEnabled).toBe(false);
    } finally {
      await table('client_billing_settings').where({ client_id: world.clientId }).update({ credit_auto_apply_enabled: null });
    }
  });

  it('with alga-pay off, behaves as before for the same data', async () => {
    context.flag = false;
    const snapshot = async (user: any) => {
      as(user);
      return {
        invoices: (await invoiceIdsOf()).sort(),
        summary: ok(await getClientCreditSummary()),
        history: ok(await getClientCreditHistory()),
        account: (ok(await getInvoices()) as any[]).map((invoice) => invoice.id).sort(),
        documents: (ok(await getClientDocuments(1, 50)) as any).total,
      };
    };
    const restricted = await snapshot(world.restricted);
    expect(restricted).toEqual(await snapshot(world.unrestricted));
    expect(restricted.invoices).toEqual(expect.arrayContaining(branchInvoices()));
    expect(restricted.documents).toBe(4);
    // Today's history shows the reversal description as stored.
    expect(JSON.stringify(restricted.history)).toContain('PRIVATE-reversal-reason');

    as(world.restricted);
    ok(await getClientInvoiceById(world.refunds.cashOnly.invoiceId));
    expect(await getClientRefundCreditOverview()).toHaveProperty('permissionError');
    expect(await getClientRefundCreditHistory()).toHaveProperty('permissionError');
    expect(await getClientInvoiceCreditHistory({ invoiceId: world.consumer })).toHaveProperty('permissionError');
  });
});
