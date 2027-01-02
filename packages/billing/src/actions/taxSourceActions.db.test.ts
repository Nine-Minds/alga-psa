import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from './_dbTestUtils';

const enqueueInvoiceAutoExportMock = vi.hoisted(() => vi.fn(async () => undefined));
const dbState = vi.hoisted(() => ({ db: null as Knex | null }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: dbState.db!, tenant }),
}));
vi.mock('../services/accountingSync/syncProducers', () => ({
  enqueueInvoiceAutoExport: enqueueInvoiceAutoExportMock,
}));

import { changeInvoiceTaxSourceInternal, updateInvoiceTaxSource } from './taxSourceActions';

// Ticket alga-2026-0002886, second report: two finalized invoices carried
// internal tax after the tenant switched to accounting-system tax, and nothing
// could move them to delegation. A finalized invoice may now make exactly that
// move, as long as it has never been exported, and keeps its amounts for the
// tax import to replace.

const tenant = uuidv4();
const clientId = uuidv4();
let db: Knex;

async function seedInvoice(opts: {
  status: string;
  taxSource?: string;
  taxProvider?: string | null;
  finalized?: boolean;
  creditApplied?: number;
}): Promise<string> {
  const invoiceId = uuidv4();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    client_id: clientId,
    invoice_number: `TAXSRC-${invoiceId.slice(0, 8)}`,
    invoice_date: '2026-10-26',
    due_date: '2026-11-25',
    status: opts.status,
    tax_source: opts.taxSource ?? 'internal',
    tax_provider: opts.taxProvider ?? null,
    subtotal: 242374,
    tax: 18784,
    total_amount: 261158,
    credit_applied: opts.creditApplied ?? 0,
    is_manual: true,
    finalized_at: opts.finalized === false ? null : '2026-10-26T00:00:00Z',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('invoice_charges').insert({
    tenant,
    item_id: uuidv4(),
    invoice_id: invoiceId,
    description: 'Dell Pro 16 Laptop',
    quantity: 1,
    unit_price: 242374,
    total_price: 261158,
    net_amount: 242374,
    tax_amount: 18784,
    tax_rate: 7.75,
    tax_region: 'GA-FUL',
    is_taxable: true,
    is_manual: true,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return invoiceId;
}

async function invoiceRow(invoiceId: string) {
  return db('invoices').where({ tenant, invoice_id: invoiceId }).first();
}

async function change(invoiceId: string, to: 'internal' | 'external' | 'pending_external') {
  return db.transaction((trx) => changeInvoiceTaxSourceInternal(trx, tenant, invoiceId, to));
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  dbState.db = db;
  await db('tenants').insert({
    tenant,
    client_name: `Tax Source ${tenant.slice(0, 8)}`,
    email: `tax-source-${tenant.slice(0, 8)}@example.com`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('clients').insert({
    tenant,
    client_id: clientId,
    client_name: 'XOGENT test client',
    is_inactive: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
}, 300_000);

afterAll(async () => {
  if (!db) return;
  await db('algapay_attempt_reservations').where({ tenant }).del();
  await db('algapay_command_outbox').where({ tenant }).del();
  await db('algapay_invoice_delegations').where({ tenant }).del();
  await db('algapay_merchant_mappings').where({ tenant }).del();
  await db('algapay_connections').where({ tenant }).del();
  await db('invoice_payments').where({ tenant }).del();
  await db('tenant_external_entity_mappings').where({ tenant }).del();
  await db('invoice_charges').where({ tenant }).del();
  await db('transactions').where({ tenant }).del();
  await db('invoices').where({ tenant }).del();
  await db('clients').where({ tenant }).del();
  await db('tenants').where({ tenant }).del();
  await db.destroy().catch(() => undefined);
});

describe('changeInvoiceTaxSourceInternal on finalized invoices', () => {
  it('moves a paid internal-tax invoice to pending delegation without touching its amounts', async () => {
    const invoiceId = await seedInvoice({ status: 'paid' });

    expect(await change(invoiceId, 'pending_external')).toEqual({ success: true });

    const row = await invoiceRow(invoiceId);
    expect(row.tax_source).toBe('pending_external');
    expect(Number(row.subtotal)).toBe(242374);
    expect(Number(row.tax)).toBe(18784);
    expect(Number(row.total_amount)).toBe(261158);
    const [charge] = await db('invoice_charges').where({ tenant, invoice_id: invoiceId });
    expect(Number(charge.tax_amount)).toBe(18784);
    expect(await db('transactions').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
  });

  it('moves a sent invoice the same way, and a repeat is a no-op', async () => {
    const invoiceId = await seedInvoice({ status: 'sent' });
    expect(await change(invoiceId, 'pending_external')).toEqual({ success: true });
    expect(await change(invoiceId, 'pending_external')).toEqual({ success: true });
    expect((await invoiceRow(invoiceId)).tax_source).toBe('pending_external');
  });

  it('refuses every other move on a finalized invoice', async () => {
    const pending = await seedInvoice({ status: 'sent', taxSource: 'pending_external' });
    expect(await change(pending, 'internal')).toMatchObject({
      success: false,
      error: expect.stringMatching(/finalized invoice can only be switched/i),
    });
    expect((await invoiceRow(pending)).tax_source).toBe('pending_external');

    const internal = await seedInvoice({ status: 'sent' });
    expect(await change(internal, 'external')).toMatchObject({ success: false });
    expect((await invoiceRow(internal)).tax_source).toBe('internal');

    const cancelled = await seedInvoice({ status: 'cancelled' });
    expect(await change(cancelled, 'pending_external')).toMatchObject({
      success: false,
      error: expect.stringMatching(/cancelled/i),
    });
  });

  it('refuses an invoice that already reached the accounting system', async () => {
    const invoiceId = await seedInvoice({ status: 'sent' });
    await db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant,
      integration_type: 'quickbooks_online',
      alga_entity_type: 'invoice',
      alga_entity_id: invoiceId,
      external_entity_id: 'qbo-1',
      external_realm_id: 'realm-1',
      sync_status: 'synced',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    expect(await change(invoiceId, 'pending_external')).toMatchObject({
      success: false,
      error: expect.stringMatching(/synced to an accounting system/i),
    });
    expect((await invoiceRow(invoiceId)).tax_source).toBe('internal');
  });

  it('reports a missing invoice', async () => {
    expect(await change(uuidv4(), 'pending_external')).toEqual({ success: false, error: 'Invoice not found' });
  });

  describe('AlgaPay-delegated finalized invoices', () => {
    let connectionId: string;
    let mappingId: string;

    async function ensureDelegationConnection(): Promise<{ connectionId: string; mappingId: string }> {
      if (!connectionId) {
        connectionId = uuidv4();
        mappingId = uuidv4();
        await db('algapay_connections').insert({
          tenant,
          connection_id: connectionId,
          installation_ref: `inst-${connectionId.slice(0, 8)}`,
          tenant_ref: `ten-${tenant.slice(0, 8)}`,
          status: 'ready',
          health: 'healthy',
          grants: JSON.stringify({ granted: ['payment_requests:write'] }),
          capabilities: JSON.stringify({}),
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
        await db('algapay_merchant_mappings').insert({
          tenant,
          connection_id: connectionId,
          mapping_id: mappingId,
          merchant_ref: `merch-${mappingId.slice(0, 8)}`,
          provider: 'algapay',
          is_default: true,
          writer_generation: 1,
          status: 'active',
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
      }
      return { connectionId, mappingId };
    }

    async function seedDelegation(
      invoiceId: string,
      opts: {
        state?: string;
        effectiveAmountMinor?: number;
        pendingAmountMinor?: number | null;
        authorityExpiresAt?: Date;
      } = {},
    ): Promise<string> {
      const conn = await ensureDelegationConnection();
      const delegationId = uuidv4();
      await db('algapay_invoice_delegations').insert({
        tenant,
        connection_id: conn.connectionId,
        delegation_id: delegationId,
        invoice_id: invoiceId,
        mapping_id: conn.mappingId,
        merchant_ref: `merch-${conn.mappingId.slice(0, 8)}`,
        provider: 'algapay',
        revision: 1,
        state: opts.state ?? 'open',
        remote_request_id: `pr_${delegationId.slice(0, 12)}`,
        authority_expires_at: opts.authorityExpiresAt ?? new Date(Date.now() + 12 * 60 * 60 * 1000),
        writer_generation: 1,
        effective_amount_minor: opts.effectiveAmountMinor ?? 261158,
        pending_amount_minor: opts.pendingAmountMinor ?? null,
        coordination_state: JSON.stringify({}),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      return delegationId;
    }

    it('switches internal -> pending_external without enqueuing amend or overwriting pending_amount_minor when credit and partial payment exist', async () => {
      const invoiceId = await seedInvoice({ status: 'sent', creditApplied: 50000 });
      await db('invoice_payments').insert({
        tenant,
        payment_id: uuidv4(),
        invoice_id: invoiceId,
        amount: 30000,
        payment_method: 'check',
        payment_date: '2026-10-27',
        created_at: db.fn.now(),
      });
      // Remaining balance is 261158 - 50000 - 30000 = 181158.
      const delegationId = await seedDelegation(invoiceId, {
        state: 'open',
        effectiveAmountMinor: 181158,
        pendingAmountMinor: null,
      });

      expect(await change(invoiceId, 'pending_external')).toEqual({ success: true });

      const inv = await invoiceRow(invoiceId);
      expect(inv.tax_source).toBe('pending_external');

      const outbox = await db('algapay_command_outbox').where({ tenant, delegation_id: delegationId });
      expect(outbox).toHaveLength(0);

      const delegation = await db('algapay_invoice_delegations')
        .where({ tenant, delegation_id: delegationId })
        .first();
      expect(delegation.pending_amount_minor).toBeNull();
      expect(Number(delegation.effective_amount_minor)).toBe(181158);
      expect(delegation.coordination_state?.pending_action ?? null).toBeNull();
    });

    it('does not mark authority_update_pending when authority is expired on internal -> pending_external switch', async () => {
      const invoiceId = await seedInvoice({ status: 'sent', creditApplied: 50000 });
      const delegationId = await seedDelegation(invoiceId, {
        state: 'expired',
        effectiveAmountMinor: 211158,
        pendingAmountMinor: null,
        authorityExpiresAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      expect(await change(invoiceId, 'pending_external')).toEqual({ success: true });

      const inv = await invoiceRow(invoiceId);
      expect(inv.tax_source).toBe('pending_external');

      const outbox = await db('algapay_command_outbox').where({ tenant, delegation_id: delegationId });
      expect(outbox).toHaveLength(0);

      const delegation = await db('algapay_invoice_delegations')
        .where({ tenant, delegation_id: delegationId })
        .first();
      expect(delegation.pending_amount_minor).toBeNull();
      expect(delegation.coordination_state?.pending_action ?? null).toBeNull();
      expect(delegation.coordination_state?.reconciliation_required ?? false).toBe(false);
    });

    it('blocks internal -> pending_external when delegation has an active attempt reservation or is remotely paid', async () => {
      const reservedInvoiceId = await seedInvoice({ status: 'sent' });
      const reservedDelegationId = await seedDelegation(reservedInvoiceId, {
        state: 'open',
        effectiveAmountMinor: 261158,
      });
      await db('algapay_attempt_reservations').insert({
        tenant,
        connection_id: connectionId,
        reservation_id: uuidv4(),
        delegation_id: reservedDelegationId,
        attempt_ref: `att_${reservedDelegationId.slice(0, 8)}`,
        revision: 1,
        amount_minor: 261158,
        currency_code: 'USD',
        status: 'reserved',
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      const reservedRes = await change(reservedInvoiceId, 'pending_external');
      expect(reservedRes).toMatchObject({
        success: false,
        error: expect.stringMatching(/active AlgaPay collection attempt/i),
      });
      expect((await invoiceRow(reservedInvoiceId)).tax_source).toBe('internal');

      const confirmedInvoiceId = await seedInvoice({ status: 'sent' });
      const confirmedDelegationId = await seedDelegation(confirmedInvoiceId, {
        state: 'open',
        effectiveAmountMinor: 261158,
      });
      await db('algapay_attempt_reservations').insert({
        tenant,
        connection_id: connectionId,
        reservation_id: uuidv4(),
        delegation_id: confirmedDelegationId,
        attempt_ref: `att_${confirmedDelegationId.slice(0, 8)}`,
        revision: 1,
        amount_minor: 261158,
        currency_code: 'USD',
        status: 'confirmed',
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      const confirmedRes = await change(confirmedInvoiceId, 'pending_external');
      expect(confirmedRes).toMatchObject({
        success: false,
        error: expect.stringMatching(/active AlgaPay collection attempt/i),
      });
      expect((await invoiceRow(confirmedInvoiceId)).tax_source).toBe('internal');

      const paidInvoiceId = await seedInvoice({ status: 'sent' });
      await seedDelegation(paidInvoiceId, {
        state: 'paid',
        effectiveAmountMinor: 261158,
      });

      const paidRes = await change(paidInvoiceId, 'pending_external');
      expect(paidRes).toMatchObject({
        success: false,
        error: expect.stringMatching(/already been settled in AlgaPay/i),
      });
      expect((await invoiceRow(paidInvoiceId)).tax_source).toBe('internal');
    });
  });

  describe('tax provider invoices cannot enter the accounting tax hand-off', () => {
    it.each([
      ['draft', false],
      ['sent', true],
      ['paid', true],
    ] as const)(
      'refuses moving a %s provider invoice to pending_external or external via both internal helper and action',
      async (status, finalized) => {
        enqueueInvoiceAutoExportMock.mockClear();
        const invoiceId = await seedInvoice({ status, finalized, taxProvider: 'fake' });

        for (const target of ['pending_external', 'external'] as const) {
          const internalRes = await change(invoiceId, target);
          expect(internalRes).toMatchObject({
            success: false,
            error: expect.stringMatching(/tax provider/i),
          });

          const actionRes = await (updateInvoiceTaxSource as any)(
            { user_id: uuidv4() },
            { tenant },
            invoiceId,
            target
          );
          expect(actionRes).toMatchObject({
            success: false,
            error: expect.stringMatching(/tax provider/i),
          });
        }

        const row = await invoiceRow(invoiceId);
        expect(row.tax_source).toBe('internal');
        expect(row.tax_provider).toBe('fake');
        expect(Number(row.subtotal)).toBe(242374);
        expect(Number(row.tax)).toBe(18784);
        expect(Number(row.total_amount)).toBe(261158);
        const [charge] = await db('invoice_charges').where({ tenant, invoice_id: invoiceId });
        expect(Number(charge.tax_amount)).toBe(18784);
        expect(await db('transactions').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(enqueueInvoiceAutoExportMock).not.toHaveBeenCalled();
      }
    );

    it('still allows non-provider draft and finalized invoices to switch to pending_external', async () => {
      enqueueInvoiceAutoExportMock.mockClear();
      const draftId = await seedInvoice({ status: 'draft', finalized: false, taxProvider: null });
      const sentId = await seedInvoice({ status: 'sent', finalized: true, taxProvider: null });

      const draftRes = await (updateInvoiceTaxSource as any)(
        { user_id: uuidv4() },
        { tenant },
        draftId,
        'pending_external'
      );
      expect(draftRes).toEqual({ success: true });
      expect((await invoiceRow(draftId)).tax_source).toBe('pending_external');

      const sentRes = await (updateInvoiceTaxSource as any)(
        { user_id: uuidv4() },
        { tenant },
        sentId,
        'pending_external'
      );
      expect(sentRes).toEqual({ success: true });
      expect((await invoiceRow(sentId)).tax_source).toBe('pending_external');
      expect(enqueueInvoiceAutoExportMock).toHaveBeenCalledTimes(2);
    });
  });
});
