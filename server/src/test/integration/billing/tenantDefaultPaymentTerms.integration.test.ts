import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import path from 'node:path';
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  createBillingProfile,
  ensureDefaultBillingProfile,
} from '../../../../test-utils/billingProfileTestHelpers';
import { resolveEffectiveBillingIdentity } from '@alga-psa/shared/billingClients/billingProfileSettings';
import {
  listPaymentTerms,
  listUnrecognizedPaymentTerms,
  readTenantDefaultPaymentTerms,
  remapUnrecognizedPaymentTerm,
  resolveTenantDefaultPaymentTerms,
} from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { resolveInvoiceBillingTerms, resolveInvoiceDueDate } from '../../../../../packages/billing/src/lib/billing/invoiceDueDate';

/**
 * Tenant-level default payment term (alga-2026-0002607 follow-up;
 * ee/docs/plans/2026-10-20-tenant-default-payment-term.md).
 *
 * Resolution is profile → client → tenant default → Net 30, and every due-date
 * path reads it through resolveEffectiveBillingIdentity. Manual and generated
 * invoice `due_date` end to end is covered in
 * src/test/infrastructure/billing/invoices/manualInvoice.test.ts.
 */

const require = createRequire(import.meta.url);
const HOOK_TIMEOUT = 300_000;
const migration = require(
  path.resolve(process.cwd(), 'migrations', '20261020120000_add_default_payment_terms_to_billing_settings.cjs'),
);

let db: Knex;
let tenantId: string;

// The settings actions are withAuth-wrapped and open their own connection.
const authRef: { user: any } = { user: null };
vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(async () => authRef.user),
  hasPermission: vi.fn(async () => true),
  withAuth: (action: any) => async (...args: any[]) =>
    action(authRef.user, { tenant: authRef.user.tenant }, ...args),
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(authRef.user, { tenant: authRef.user.tenant }, ...args),
  withAuthCheck: (action: any) => async (...args: any[]) => action(authRef.user, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
  };
});

function table(name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function createClient(values: Record<string, unknown>): Promise<string> {
  const clientId = uuidv4();
  await table('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Client ${clientId.slice(0, 6)}`,
    billing_cycle: 'monthly',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
    ...values,
  });
  await ensureDefaultBillingProfile({ db, tenantId }, clientId);
  return clientId;
}

/** Set the stored tenant default directly (bypassing the action), creating the row if needed. */
async function setTenantDefault(value: string | null) {
  const existing = await table('default_billing_settings').first();
  if (existing) {
    await table('default_billing_settings').update({ default_payment_terms: value });
  } else {
    await table('default_billing_settings').insert({
      tenant: tenantId,
      default_payment_terms: value,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
    });
  }
}

async function clearTenantSettingsRow() {
  await table('default_billing_settings').delete();
}

describe('tenant default payment terms', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ databaseName: 'test_db_tenant_default_payment_terms' });

    tenantId = uuidv4();
    await tenantDb(db, tenantId)
      .unscoped('tenants', 'test fixture creates tenant rows')
      .insert({
        tenant: tenantId,
        client_name: 'Tenant Terms Fixture',
        email: `ttd-${tenantId.slice(0, 8)}@profiles.test`,
      });
    authRef.user = { user_id: uuidv4(), tenant: tenantId, roles: [{ role_name: 'Admin' }] };
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('requires settings update permission and edits future rules without reassigning clients', async () => {
    const { saveBillingPaymentTerm } = await import('@alga-psa/billing/actions/billingSettingsActions');
    const { hasPermission } = await import('@alga-psa/auth/rbac');
    const definition = { name: 'First of next month', rule: { kind: 'next_month_day', days: 1 } } as const;
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    expect(await saveBillingPaymentTerm(definition)).toHaveProperty('permissionError');
    const terms = await saveBillingPaymentTerm(definition);
    if (!Array.isArray(terms)) throw new Error('Expected saved terms');
    const id = terms.find(term => term.name === definition.name)!.id;
    const client = await createClient({ payment_terms: id });
    expect(await resolveInvoiceDueDate(db, tenantId, client, '2027-02-15')).toBe('2027-03-01');
    await saveBillingPaymentTerm({ id, name: 'Net 20', rule: { kind: 'days', days: 20 } });
    await saveBillingPaymentTerm({ id, archive: true });
    expect(await resolveInvoiceDueDate(db, tenantId, client, '2027-02-15')).toBe('2027-03-07');
  });

  it('unset profile and client take the tenant default, with source "tenant"', async () => {
    await setTenantDefault('net_14');
    const clientId = await createClient({ payment_terms: '' });

    const identity = await resolveEffectiveBillingIdentity(db, tenantId, clientId);
    expect(identity.paymentTerms).toBe('net_14');
    expect(identity.paymentTermsSource).toBe('tenant');
    expect(identity.overriddenFields).not.toContain('payment_terms');
    expect(await resolveInvoiceDueDate(db, tenantId, clientId, '2026-09-22')).toBe('2026-10-06');
  }, HOOK_TIMEOUT);

  it('a client term wins over the tenant default, and a profile term wins over both', async () => {
    await setTenantDefault('net_14');
    const clientId = await createClient({ payment_terms: 'net_7' });
    const onReceipt = await createBillingProfile({ db, tenantId }, clientId, 'On Receipt');
    await table('client_billing_profiles')
      .where({ billing_profile_id: onReceipt })
      .update({ payment_terms: 'due_on_receipt' });

    const clientWins = await resolveEffectiveBillingIdentity(db, tenantId, clientId);
    expect(clientWins.paymentTerms).toBe('net_7');
    expect(clientWins.paymentTermsSource).toBe('client');
    expect(await resolveInvoiceDueDate(db, tenantId, clientId, '2026-09-22')).toBe('2026-09-29');

    const profileWins = await resolveEffectiveBillingIdentity(db, tenantId, clientId, onReceipt);
    expect(profileWins.paymentTerms).toBe('due_on_receipt');
    expect(profileWins.paymentTermsSource).toBe('profile');
    expect(await resolveInvoiceDueDate(db, tenantId, clientId, '2026-09-22', onReceipt)).toBe('2026-09-22');
  }, HOOK_TIMEOUT);

  it('a legacy free-text client value falls through to the tenant default', async () => {
    await setTenantDefault('net_14');
    const clientId = await createClient({ payment_terms: 'Net 45 days' });

    const identity = await resolveEffectiveBillingIdentity(db, tenantId, clientId);
    expect(identity.paymentTerms).toBe('net_14');
    expect(identity.paymentTermsSource).toBe('tenant');
  }, HOOK_TIMEOUT);

  it('no row, a NULL column, or an unknown stored value resolve to net_30 with source "system"', async () => {
    const clientId = await createClient({ payment_terms: '' });

    await clearTenantSettingsRow();
    for (const arrange of [
      async () => undefined, // no settings row
      async () => setTenantDefault(null),
      async () => setTenantDefault('net_45'),
    ]) {
      await arrange();
      const identity = await resolveEffectiveBillingIdentity(db, tenantId, clientId);
      expect(identity.paymentTerms).toBe('net_30');
      expect(identity.paymentTermsSource).toBe('system');
      expect(await resolveInvoiceDueDate(db, tenantId, clientId, '2026-09-22')).toBe('2026-10-22');
    }

    await clearTenantSettingsRow();
    expect(await readTenantDefaultPaymentTerms(db, tenantId)).toBeNull();
    expect(await resolveTenantDefaultPaymentTerms(db, tenantId)).toBe('net_30');
  }, HOOK_TIMEOUT);

  describe('updateDefaultBillingSettings', () => {
    it('rejects an unknown term, clears with null, and leaves the column alone when the key is omitted', async () => {
      const { updateDefaultBillingSettings, getDefaultBillingSettings } = await import(
        '@alga-psa/billing/actions/billingSettingsActions'
      );
      await clearTenantSettingsRow();

      // Insert branch (no row yet).
      expect(await updateDefaultBillingSettings({ defaultPaymentTerms: 'net_14' })).toMatchObject({ success: true });
      expect((await getDefaultBillingSettings() as any).defaultPaymentTerms).toBe('net_14');

      // Rejected before anything is written.
      const rejected = await updateDefaultBillingSettings({ defaultPaymentTerms: 'net_45' as any });
      expect(rejected).toMatchObject({
        actionError: expect.any(String),
        messageKey: 'msp/billing-settings:general.paymentTerms.errors.invalid',
      });
      expect(await readTenantDefaultPaymentTerms(db, tenantId)).toBe('net_14');

      // A save from another section omits the key: untouched.
      await updateDefaultBillingSettings({ suppressZeroDollarInvoices: true });
      expect(await readTenantDefaultPaymentTerms(db, tenantId)).toBe('net_14');

      // null clears it (not set → Net 30).
      expect(await updateDefaultBillingSettings({ defaultPaymentTerms: null })).toMatchObject({ success: true });
      expect(await readTenantDefaultPaymentTerms(db, tenantId)).toBeNull();
      expect((await getDefaultBillingSettings() as any).defaultPaymentTerms).toBeNull();
    }, HOOK_TIMEOUT);

    it('does not rewrite existing clients when the default changes', async () => {
      const { updateDefaultBillingSettings } = await import('@alga-psa/billing/actions/billingSettingsActions');
      const pinned = await createClient({ payment_terms: 'net_30' });
      await updateDefaultBillingSettings({ defaultPaymentTerms: 'net_7' });
      const row = await table('clients').where({ client_id: pinned }).first('payment_terms');
      expect(row.payment_terms).toBe('net_30');
      expect((await resolveEffectiveBillingIdentity(db, tenantId, pinned)).paymentTerms).toBe('net_30');
    }, HOOK_TIMEOUT);
  });

  it('migration is idempotent and down drops the column', async () => {
    await migration.up(db);
    expect(await db.schema.hasColumn('default_billing_settings', 'default_payment_terms')).toBe(true);
    await migration.down(db);
    expect(await db.schema.hasColumn('default_billing_settings', 'default_payment_terms')).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasColumn('default_billing_settings', 'default_payment_terms')).toBe(true);
  }, HOOK_TIMEOUT);

  describe('sort_order, reordering, retire rules, immutability, tenant isolation and API agreement', () => {
    it('assigns sequential sort_order on insert, reorders atomically, enforces validation/isolation, and agrees with FinancialService & getDueDate', async () => {
      const {
        saveBillingPaymentTerm,
        reorderBillingPaymentTerms,
        updateDefaultBillingSettings,
      } = await import('@alga-psa/billing/actions/billingSettingsActions');
      const { getDueDate } = await import('@alga-psa/billing/actions/billingAndTax');
      const { FinancialService } = await import('../../../lib/api/services/FinancialService');
      const { hasPermission } = await import('@alga-psa/auth/rbac');

      // Create an isolated second tenant to prove strict cross-tenant isolation.
      const otherTenantId = uuidv4();
      await tenantDb(db, otherTenantId)
        .unscoped('tenants', 'test fixture creates secondary tenant')
        .insert({
          tenant: otherTenantId,
          client_name: 'Other Tenant Fixture',
          email: `other-${otherTenantId.slice(0, 8)}@profiles.test`,
        });
      const [foreignTerm] = await tenantDb(db, otherTenantId)
        .table('tenant_payment_terms')
        .insert({ tenant: otherTenantId, name: 'Foreign 45', kind: 'days', days: 45, sort_order: 1 })
        .returning('payment_term_id');

      // Create three custom terms in tenantId and verify sequential sort_order.
      const suffix = uuidv4().slice(0, 6);
      const t1List = await saveBillingPaymentTerm({ name: `Zulu ${suffix}`, rule: { kind: 'days', days: 20 } });
      const t2List = await saveBillingPaymentTerm({ name: `Alpha ${suffix}`, rule: { kind: 'month_end', days: 0 } });
      const t3List = await saveBillingPaymentTerm({ name: `Middle ${suffix}`, rule: { kind: 'after_month_end', days: 15 } });
      if (!Array.isArray(t1List) || !Array.isArray(t2List) || !Array.isArray(t3List)) {
        throw new Error('Expected saved term lists');
      }
      const id1 = t3List.find(term => term.name === `Zulu ${suffix}`)!.id;
      const id2 = t3List.find(term => term.name === `Alpha ${suffix}`)!.id;
      const id3 = t3List.find(term => term.name === `Middle ${suffix}`)!.id;
      expect(t3List.filter(t => [id1, id2, id3].includes(t.id)).map(t => t.id)).toEqual([id1, id2, id3]);

      // Permission denied, built-in key, duplicate, and cross-tenant IDs are rejected.
      vi.mocked(hasPermission).mockResolvedValueOnce(false);
      expect(await reorderBillingPaymentTerms([id3, id2, id1])).toHaveProperty('permissionError');
      expect(await reorderBillingPaymentTerms(['net_30', id1])).toHaveProperty('actionError');
      expect(await reorderBillingPaymentTerms([id1, id1])).toHaveProperty('actionError');
      expect(await reorderBillingPaymentTerms([id1, foreignTerm.payment_term_id])).toHaveProperty('actionError');

      // Reorder atomically and verify listPaymentTerms + FinancialService.getPaymentTerms agree.
      const reordered = await reorderBillingPaymentTerms([id3, id1, id2]);
      if (!Array.isArray(reordered)) throw new Error('Expected reordered terms');
      const activeIds = (await listPaymentTerms(db, tenantId)).map(t => t.id);
      const customSlice = activeIds.filter(id => [id1, id2, id3].includes(id));
      expect(customSlice).toEqual([id3, id1, id2]);

      const financialService = new FinancialService();
      vi.spyOn(financialService as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
      const apiTerms = await financialService.getPaymentTerms();
      expect(apiTerms.data.filter(t => [id1, id2, id3].includes(t.id)).map(t => t.id)).toEqual([id3, id1, id2]);
      expect(apiTerms.data.some(t => t.id === foreignTerm.payment_term_id)).toBe(false);

      // Tenant A cannot assign or resolve Tenant B's term.
      expect(await updateDefaultBillingSettings({ defaultPaymentTerms: foreignTerm.payment_term_id }))
        .toHaveProperty('actionError');

      // Precedence (profile -> client -> tenant -> system) + UI/API agreement on calendar rules.
      await updateDefaultBillingSettings({ defaultPaymentTerms: id3 }); // after_month_end 15
      const clientId = await createClient({ payment_terms: '' });
      const customProfile = await createBillingProfile({ db, tenantId }, clientId, 'Month End Profile');
      await table('client_billing_profiles')
        .where({ billing_profile_id: customProfile })
        .update({ payment_terms: id2 }); // month_end

      const issueDate = '2028-01-15';
      const tenantTier = await resolveInvoiceBillingTerms(db, tenantId, clientId, issueDate);
      expect(tenantTier.source).toBe('tenant');
      expect(tenantTier.dueDate).toBe(dueDateForPaymentTerms(issueDate, { kind: 'after_month_end', days: 15 }));
      expect(tenantTier.dueDate).toBe('2028-02-15');
      expect(await getDueDate(clientId, issueDate)).toBe(tenantTier.dueDate);

      const profileTier = await resolveInvoiceBillingTerms(db, tenantId, clientId, issueDate, customProfile);
      expect(profileTier.source).toBe('profile');
      expect(profileTier.dueDate).toBe('2028-01-31');
      expect(await getDueDate(clientId, issueDate, customProfile)).toBe('2028-01-31');

      // Issued invoice immutability: stored due_date does not move when term is edited or archived.
      const invoiceId = uuidv4();
      await table('invoices').insert({
        tenant: tenantId,
        invoice_id: invoiceId,
        client_id: clientId,
        invoice_number: `INV-IMM-${suffix}`,
        invoice_date: issueDate,
        due_date: tenantTier.dueDate,
        status: 'sent',
        subtotal: 100,
        tax: 0,
        total_amount: 100,
        payment_term_id: tenantTier.term.id,
        payment_term_name: tenantTier.term.name,
        payment_term_rule: JSON.stringify(tenantTier.term.rule),
        payment_term_source: tenantTier.source,
      });

      // Edit active tenant default rule and archive it.
      await saveBillingPaymentTerm({ id: id3, name: `Middle ${suffix}`, rule: { kind: 'days', days: 40 } });
      await saveBillingPaymentTerm({ id: id3, archive: true });

      // Existing issued invoice still holds its original due_date.
      const storedInvoice = await table('invoices').where({ invoice_id: invoiceId }).first('due_date');
      const storedDueDate = storedInvoice.due_date instanceof Date
        ? storedInvoice.due_date.toISOString().slice(0, 10)
        : String(storedInvoice.due_date).slice(0, 10);
      expect(storedDueDate).toBe('2028-02-15');

      // Archived active tenant default continues to resolve for future invoices and can be re-saved unchanged,
      // while switching to a *different* archived term is rejected, and the archived name is released for reuse.
      expect(await resolveInvoiceDueDate(db, tenantId, clientId, '2028-01-15')).toBe('2028-02-24');
      expect(await updateDefaultBillingSettings({ defaultPaymentTerms: id3 })).toMatchObject({ success: true });
      await saveBillingPaymentTerm({ id: id1, archive: true });
      expect(await updateDefaultBillingSettings({ defaultPaymentTerms: id1 })).toHaveProperty('actionError');
      const reused = await saveBillingPaymentTerm({ name: `Middle ${suffix}`, rule: { kind: 'days', days: 10 } });
      expect(Array.isArray(reused)).toBe(true);
    }, HOOK_TIMEOUT);
  });

  describe('unrecognized legacy payment terms report & remap workflow', () => {
    it('reports unrecognized values with counts, ignores valid/archived/vendor rows, and remaps or clears atomically within tenant', async () => {
      const {
        saveBillingPaymentTerm,
        getUnrecognizedPaymentTerms,
        mapUnrecognizedPaymentTerm,
      } = await import('@alga-psa/billing/actions/billingSettingsActions');
      const { hasPermission } = await import('@alga-psa/auth/rbac');

      const suffix = uuidv4().slice(0, 6);
      const legacyA = `Net 45 legacy ${suffix}`;
      const legacyB = `COD legacy ${suffix}`;
      const created = await saveBillingPaymentTerm({ name: `Active Custom ${suffix}`, rule: { kind: 'days', days: 45 } });
      const createdArch = await saveBillingPaymentTerm({ name: `Archived Custom ${suffix}`, rule: { kind: 'days', days: 25 } });
      if (!Array.isArray(created) || !Array.isArray(createdArch)) throw new Error('Expected custom terms');
      const activeTermId = createdArch.find(t => t.name === `Active Custom ${suffix}`)!.id;
      const archivedTermId = createdArch.find(t => t.name === `Archived Custom ${suffix}`)!.id;
      await saveBillingPaymentTerm({ id: archivedTermId, archive: true });

      // Seed another tenant with the same legacy string to verify strict tenant isolation.
      const otherTenantId = uuidv4();
      await tenantDb(db, otherTenantId)
        .unscoped('tenants', 'test fixture creates secondary tenant for legacy remap')
        .insert({
          tenant: otherTenantId,
          client_name: 'Other Legacy Tenant',
          email: `other-leg-${otherTenantId.slice(0, 8)}@profiles.test`,
        });
      const otherClientId = uuidv4();
      await tenantDb(db, otherTenantId).table('clients').insert({
        tenant: otherTenantId,
        client_id: otherClientId,
        client_name: 'Other Tenant Client',
        billing_cycle: 'monthly',
        payment_terms: legacyA,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      // Seed clients and billing profiles in tenantId:
      // 2 clients + 1 profile with legacyA, 1 client with legacyB,
      // plus valid built-in, active custom, archived custom, blank, and NULL rows.
      const clientA1 = await createClient({ payment_terms: legacyA });
      const clientA2 = await createClient({ payment_terms: legacyA });
      const clientB1 = await createClient({ payment_terms: legacyB });
      await createClient({ payment_terms: 'net_14' });
      await createClient({ payment_terms: activeTermId });
      await createClient({ payment_terms: archivedTermId });
      await createClient({ payment_terms: '   ' });
      const profileA = await createBillingProfile({ db, tenantId }, clientA1, `Profile ${suffix}`);
      await table('client_billing_profiles').where({ billing_profile_id: profileA }).update({ payment_terms: legacyA });
      const profileArch = await createBillingProfile({ db, tenantId }, clientA2, `ArchProfile ${suffix}`);
      await table('client_billing_profiles').where({ billing_profile_id: profileArch }).update({ payment_terms: archivedTermId });

      // Seed inventory_vendors with a legacy payment_terms value if table exists; it must never be reported or modified.
      let vendorId: string | null = null;
      if (await db.schema.hasTable('inventory_vendors')) {
        vendorId = uuidv4();
        await tenantDb(db, tenantId).table('inventory_vendors').insert({
          tenant: tenantId,
          vendor_id: vendorId,
          vendor_name: `Vendor ${suffix}`,
          payment_terms: legacyA,
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
      }

      // Seed an issued invoice for clientA1; remapping must leave its due_date untouched.
      const invoiceId = uuidv4();
      await table('invoices').insert({
        tenant: tenantId,
        invoice_id: invoiceId,
        client_id: clientA1,
        invoice_number: `INV-LEG-${suffix}`,
        invoice_date: '2026-10-01',
        due_date: '2026-10-31',
        status: 'sent',
        subtotal: 50,
        tax: 0,
        total_amount: 50,
      });

      // Permission check on read and update actions.
      vi.mocked(hasPermission).mockResolvedValueOnce(false);
      expect(await getUnrecognizedPaymentTerms()).toHaveProperty('permissionError');
      vi.mocked(hasPermission).mockResolvedValueOnce(false);
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: legacyA, targetTermId: activeTermId }))
        .toHaveProperty('permissionError');

      // Report returns legacyA (3 total: 2 clients + 1 profile) before legacyB (1 total), excluding valid & archived terms.
      const report = await getUnrecognizedPaymentTerms();
      if (!Array.isArray(report)) throw new Error('Expected unrecognized list');
      const scoped = report.filter(item => item.value === legacyA || item.value === legacyB);
      expect(scoped).toEqual([
        { value: legacyA, clientCount: 2, billingProfileCount: 1 },
        { value: legacyB, clientCount: 1, billingProfileCount: 0 },
      ]);
      expect(report.some(item => item.value === archivedTermId || item.value === activeTermId || item.value === 'net_14')).toBe(false);

      // Rejects invalid/archived targets and already-recognised source values (built-in, active custom, archived custom).
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: legacyA, targetTermId: archivedTermId })).toHaveProperty('actionError');
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: legacyA, targetTermId: 'not_a_term' })).toHaveProperty('actionError');
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: 'net_14', targetTermId: activeTermId })).toHaveProperty('actionError');
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: activeTermId, targetTermId: 'net_30' })).toHaveProperty('actionError');
      expect(await mapUnrecognizedPaymentTerm({ legacyValue: archivedTermId, targetTermId: 'net_30' })).toHaveProperty('actionError');

      // Remap legacyA -> activeTermId.
      const mapped = await mapUnrecognizedPaymentTerm({ legacyValue: legacyA, targetTermId: activeTermId });
      if ('actionError' in mapped || 'permissionError' in mapped) throw new Error('Expected remap success');
      expect(mapped.updatedClients).toBe(2);
      expect(mapped.updatedBillingProfiles).toBe(1);
      expect(mapped.unrecognized.some(item => item.value === legacyA)).toBe(false);

      expect((await table('clients').where({ client_id: clientA1 }).first('payment_terms')).payment_terms).toBe(activeTermId);
      expect((await table('client_billing_profiles').where({ billing_profile_id: profileA }).first('payment_terms')).payment_terms).toBe(activeTermId);

      // Other tenant's client, vendor row, and issued invoice are untouched.
      const otherClient = await tenantDb(db, otherTenantId).table('clients').where({ client_id: otherClientId }).first('payment_terms');
      expect(otherClient.payment_terms).toBe(legacyA);
      if (vendorId) {
        const vendor = await tenantDb(db, tenantId).table('inventory_vendors').where({ vendor_id: vendorId }).first('payment_terms');
        expect(vendor.payment_terms).toBe(legacyA);
      }
      const inv = await table('invoices').where({ invoice_id: invoiceId }).first('due_date');
      const invDue = inv.due_date instanceof Date ? inv.due_date.toISOString().slice(0, 10) : String(inv.due_date).slice(0, 10);
      expect(invDue).toBe('2026-10-31');

      // Clear legacyB -> null (inherit default).
      const cleared = await mapUnrecognizedPaymentTerm({ legacyValue: legacyB, targetTermId: null });
      if ('actionError' in cleared || 'permissionError' in cleared) throw new Error('Expected clear success');
      expect(cleared.updatedClients).toBe(1);
      expect(cleared.updatedBillingProfiles).toBe(0);
      expect((await table('clients').where({ client_id: clientB1 }).first('payment_terms')).payment_terms).toBeNull();
      expect((await listUnrecognizedPaymentTerms(db, tenantId)).some(item => item.value === legacyB)).toBe(false);
    }, HOOK_TIMEOUT);
  });
});
