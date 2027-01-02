/**
 * Data for `../portal-refunds-credit.playwright.test.ts` (T033): one client with
 * two billing profiles and two currencies, a restricted and a full portal
 * contact, refunds and credit posted through the billing domain functions, and
 * invoice documents on disk. Run by that test, never on its own.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knexLib, { type Knex } from 'knex';
import { it, vi } from 'vitest';
import { algapayAdjustmentTables, runWithTenant, tenantDb } from '@alga-psa/db';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/services/creditApplicationService';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { reverseExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { postConsumedRefundCorrection } from '@alga-psa/billing/services/algapay/consumedRefundCorrection';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import type { SeedResult } from './portalRefundsCredit.types';

const context = vi.hoisted(() => ({ db: null as unknown as Knex, tenant: '' }));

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

const DATE = '2026-01-01T12:00:00Z';
type Profile = 'head' | 'branch';

const table = (name: string) => tenantDb(context.db, context.tenant).table(name);

let invoiceSequence = 0;

async function insertInvoice(
  clientId: string,
  profileId: string,
  currency: string,
  total: number,
  extra: Record<string, unknown> = {},
) {
  invoiceSequence += 1;
  const number = `T33-${1000 + invoiceSequence}`;
  const [invoice] = await table('invoices').insert({
    tenant: context.tenant, client_id: clientId, billing_profile_id: profileId,
    invoice_number: number, invoice_date: DATE, due_date: DATE,
    finalized_at: DATE, status: 'sent', subtotal: total, total_amount: total, tax: 0, credit_applied: 0,
    currency_code: currency, is_manual: true, tax_source: 'internal', ...extra,
  }).returning('invoice_id');
  const [charge] = await table('invoice_charges').insert({
    tenant: context.tenant, invoice_id: invoice.invoice_id, description: 'Service', is_manual: true,
    quantity: 1, unit_price: total, net_amount: total, total_price: total, tax_amount: 0,
  }).returning('item_id');
  return { invoiceId: invoice.invoice_id as string, itemId: charge.item_id as string, number };
}

async function createPortalUser(clientId: string, name: string, roleId: string) {
  const contactId = randomUUID();
  const userId = randomUUID();
  const email = `${name.toLowerCase()}-${userId.slice(0, 8)}@example.test`;
  await table('contacts').insert({
    tenant: context.tenant, contact_name_id: contactId, client_id: clientId, full_name: `${name} Portal`, email,
  });
  await table('users').insert({
    tenant: context.tenant, user_id: userId, username: email, email, first_name: name, last_name: 'Portal',
    hashed_password: 'synthetic-disabled-account', user_type: 'client', contact_id: contactId,
  });
  await table('user_roles').insert({ tenant: context.tenant, user_id: userId, role_id: roleId });
  return { userId, email };
}

interface Base {
  clientId: string;
  actor: string;
  profiles: Record<Profile, string>;
  connectionId: string;
  mappingId: string;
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

/** A paid AlgaPay invoice with one adjustment against it, posted as the sync engine would. */
async function createRefund(base: Base, input: RefundInput) {
  const tenant = context.tenant;
  const cash = input.cash ?? 0;
  const credit = input.credit ?? 0;
  const profileId = base.profiles[input.profile];
  const source = await insertInvoice(base.clientId, profileId, input.currency, 10000, { status: 'paid' });
  const { invoiceId, itemId } = source;
  const [payment] = await table('invoice_payments').insert({
    tenant, invoice_id: invoiceId, amount: 10000, payment_method: 'algapay', status: 'completed',
    metadata: { algapay_method: input.method ?? 'card' },
  }).returning('payment_id');
  const [delegation] = await table('algapay_invoice_delegations').insert({
    tenant, connection_id: base.connectionId, mapping_id: base.mappingId, invoice_id: invoiceId,
    merchant_ref: 't033-merchant', provider: 'stripe',
  }).returning('delegation_id');
  const transactionRef = `t033-transaction-${randomUUID()}`;
  const allocationRef = `t033-allocation-${randomUUID()}`;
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
    mode: input.mode, reason: 'Staff reason', actor_user_id: base.actor, ...amounts(cash + credit),
    cash_minor: cash, credit_minor: credit,
    quote_version: 'v1', submission_key: randomUUID(), payload_fingerprint: 't033',
  });
  const adjustmentId = adjustment.adjustment_id as string;
  const components = repayment ? [] : await ledger.components().insert({
    adjustment_id: adjustmentId, source_invoice_id: invoiceId, source_item_id: itemId, quantity: '1',
    ...amounts(cash + credit), tax_components: [], accounting_dimensions: {},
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
      // Local credit issuance has no processor reference; a cash refund does.
      ...(kind === 'cash' ? { remote_ref: `t033-remote-${randomUUID()}` } : {}),
    }]);
    if (!repayment) {
      await ledger.componentAllocations().insert({
        adjustment_id: adjustmentId, component_id: components[0].component_id, leg_id: leg.leg_id,
        ...amounts(value), tax_components: [], accounting_dimensions: {},
      });
    }
    legs[kind] = { legId: leg.leg_id, attemptId: attempt.attempt_id };
  }

  if (legs.credit) await issueRefundCredit(context.db, { tenant, adjustmentId, ...legs.credit });
  if (legs.cash) {
    const state = input.cashState ?? 'succeeded';
    if (state === 'succeeded') {
      const now = new Date();
      await runWithTenant(tenant, () => context.db.transaction((trx) => reverseExternalPayment(trx, tenant, {
        invoiceId, collectionEnabled: true, amount: cash, provider: 'algapay',
        referenceNumber: `refund:t033-${randomUUID()}`, paymentDate: now,
        skipAlgaPayDelegationGuard: true, allowMultiplePartialReversals: true,
        settleFullyCredited: !repayment,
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
  return { ...source, paymentId: payment.payment_id as string };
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
    invoice_id: invoiceId,
  }).returning('transaction_id');
  await table('credit_tracking').insert({
    ...identity, ...transaction, remaining_amount: amount, billing_profile_id: profileId, is_expired: false,
    expiration_date: '2030-06-30T00:00:00Z',
  });
}

/** A client-visible PDF filed against an invoice, with real bytes in local storage. */
async function addInvoiceDocument(clientId: string, actor: string, invoiceId: string, storageRoot: string) {
  const documentId = randomUUID();
  const fileId = randomUUID();
  const storagePath = `t033/${fileId}.pdf`;
  const body = `%PDF-1.4\n% T033 ${fileId}\n%%EOF\n`;
  fs.mkdirSync(path.join(storageRoot, 't033'), { recursive: true });
  fs.writeFileSync(path.join(storageRoot, storagePath), body);
  const file = { mime_type: 'application/pdf', file_size: Buffer.byteLength(body) };
  await table('external_files').insert({
    tenant: context.tenant, file_id: fileId, file_name: `${fileId}.pdf`, original_name: 'invoice.pdf',
    storage_path: storagePath, uploaded_by_id: actor, ...file,
  });
  await table('documents').insert({
    tenant: context.tenant, document_id: documentId, document_name: `invoice-${documentId}.pdf`, file_id: fileId,
    user_id: actor, created_by: actor, is_client_visible: true, folder_path: '/Invoices', ...file,
  });
  for (const [entityType, entityId] of [['client', clientId], ['invoice', invoiceId]]) {
    await table('document_associations').insert({
      tenant: context.tenant, document_id: documentId, entity_type: entityType, entity_id: entityId,
    });
  }
  return { documentId, fileId, body };
}

it('seeds the T033 portal refunds and credit data', async () => {
  const tenant = process.env.T033_SEED_TENANT!;
  const outFile = process.env.T033_SEED_OUT!;
  const storageRoot = process.env.STORAGE_LOCAL_BASE_PATH!;
  context.tenant = tenant;
  context.db = knexLib({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: process.env.DB_NAME_SERVER,
      user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN,
    },
    pool: { min: 0, max: 5 },
  });

  try {
    const actor = randomUUID();
    await table('users').insert({
      tenant, user_id: actor, email: `${actor}@example.test`, username: actor,
      hashed_password: 'synthetic-disabled-account', user_type: 'internal',
    });
    await table('default_billing_settings').insert({
      tenant, enable_credit_expiration: true, credit_expiration_days: 3650,
    });
    const [client] = await table('clients').insert({
      tenant, client_name: 'T033 two profile client', billing_cycle: 'monthly', default_currency_code: 'CAD',
    }).returning('client_id');
    const clientId = client.client_id as string;
    await table('client_billing_settings').insert({
      tenant, client_id: clientId, enable_credit_expiration: true, credit_expiration_days: 3650,
      zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false, credit_auto_apply_enabled: true,
    });
    const [head, branch] = await table('client_billing_profiles').insert([
      { tenant, client_id: clientId, name: 'Head office', is_default: true },
      { tenant, client_id: clientId, name: 'Branch', is_default: false },
    ]).returning('billing_profile_id');
    const profiles = { head: head.billing_profile_id as string, branch: branch.billing_profile_id as string };

    // Both contacts hold every billing grant a portal role can have, so a
    // refused write is not merely a read-only role.
    const roleId = randomUUID();
    await table('roles').insert({ tenant, role_id: roleId, role_name: 'Portal billing admin', msp: false, client: true });
    for (const [resource, action] of [['billing', 'create'], ['billing', 'read'], ['billing', 'update'], ['document', 'read']]) {
      const permissionId = randomUUID();
      await table('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: false, client: true });
      await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    const restricted = await createPortalUser(clientId, 'Restricted', roleId);
    const full = await createPortalUser(clientId, 'Full', roleId);
    await table('client_portal_user_billing_profiles').insert({
      tenant, user_id: restricted.userId, billing_profile_id: profiles.head,
    });

    const connectionId = randomUUID();
    await table('algapay_connections').insert({
      tenant, connection_id: connectionId, installation_ref: `t033-install-${tenant}`, tenant_ref: `t033-tenant-${tenant}`,
    });
    const [mapping] = await table('algapay_merchant_mappings').insert({
      tenant, connection_id: connectionId, merchant_ref: 't033-merchant', provider: 'stripe',
    }).returning('mapping_id');
    const base: Base = { clientId, actor, profiles, connectionId, mappingId: mapping.mapping_id as string };

    const split = await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'split', credit: 5000, cash: 3000 });
    // No profile: belongs to the default one. The applications below draw it first.
    await addOrdinaryCredit(clientId, null, 'CAD', 700, 'Goodwill credit');

    const apply = async (amount: number) => {
      // Finalized after the refund credit was issued, so it may draw on it.
      const later = new Date(Date.now() + 60_000).toISOString();
      const consumer = await insertInvoice(clientId, profiles.head, 'CAD', amount, { finalized_at: later });
      await runWithTenant(tenant, () => applyCreditToInvoiceInternal(
        tenant, { user_id: actor } as any, clientId, consumer.invoiceId, amount,
        { systemPolicy: true, refundCreditFinalizedAt: later },
      ));
      return consumer;
    };
    const restored = await apply(2000);
    await context.db.transaction(async (trx) => {
      await tenantDb(trx, tenant).table('invoices').where({ invoice_id: restored.invoiceId }).forUpdate().first();
      await reverseCreditApplicationsForInvoice(trx, tenant, restored.invoiceId, actor, 'Reversed');
    });
    const used = await apply(1500);

    const repayment = await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'repayment', cash: 4000 });
    const failed = await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'refund', cash: 1100, cashState: 'failed' });
    const pending = await createRefund(base, { profile: 'head', currency: 'CAD', mode: 'refund', cash: 1200, cashState: 'unknown' });
    const cashOnly = await createRefund(base, { profile: 'branch', currency: 'USD', mode: 'refund', cash: 2500, method: 'ach_debit' });
    const branchCredit = await createRefund(base, { profile: 'branch', currency: 'CAD', mode: 'credit', credit: 2000 });

    await addOrdinaryCredit(clientId, profiles.head, 'CAD', 2510, 'Outage service credit');
    await addOrdinaryCredit(clientId, profiles.head, 'CAD', 310, 'Delayed visit credit');
    await addOrdinaryCredit(clientId, profiles.head, 'CAD', 320, 'Training credit');
    await addOrdinaryCredit(clientId, profiles.head, 'USD', 1130, 'US travel desk credit');
    const branchSource = await insertInvoice(clientId, profiles.branch, 'USD', 900);
    await addOrdinaryCredit(clientId, profiles.branch, 'USD', 900, 'Branch goodwill', branchSource.invoiceId);
    // Still owing: the target of the staff write the portal contact attempts.
    const open = await insertInvoice(clientId, profiles.head, 'CAD', 1000);

    const documents = {
      head: await addInvoiceDocument(clientId, actor, split.invoiceId, storageRoot),
      branch: await addInvoiceDocument(clientId, actor, cashOnly.invoiceId, storageRoot),
    };

    const result: SeedResult = {
      clientId,
      profiles,
      restricted,
      full,
      invoices: { split, restored, used, repayment, failed, pending, cashOnly, branchCredit, branchSource, open },
      documents,
    };
    fs.writeFileSync(outFile, JSON.stringify(result));
  } finally {
    await context.db.destroy();
  }
}, 600_000);
