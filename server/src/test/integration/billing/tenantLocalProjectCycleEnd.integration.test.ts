import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  createSeparateProjectProductInvoices,
  generateProjectInvoice,
} from '@alga-psa/billing/actions/invoiceGeneration';

// A project invoice's billing cycle ends the day after the tenant's calendar today.
// Both project actions run for real against a migrated database: charge math, tax,
// persistence and tenant-settings reads are not mocked. Each instant below falls on
// a different calendar day for the tenant and the server.

const state = vi.hoisted(() => ({ user: null as any, tenant: '' }));

vi.mock('@alga-psa/auth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getSession: async () => ({ user: { ...state.user, id: state.user.user_id } }),
  withAuth: (fn: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(state.tenant, () => fn(state.user, { tenant: state.tenant }, ...args));
  },
}));
vi.mock('@alga-psa/auth/getCurrentUser', () => ({ getCurrentUser: async () => state.user }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(), publishNonCatalogWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
  publishNonCatalogEventByName: vi.fn(), publishUnregisteredEventType: vi.fn(),
}));

let db: Knex;
const originalServerZone = process.env.TZ;

beforeAll(async () => {
  db = await createTestDbConnection();
  state.user = await db('users as u')
    .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
    .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
    .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
    .select('u.*').orderBy('u.user_id').first();
  if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
  state.tenant = state.user.tenant;
}, 300_000);

afterEach(() => {
  vi.useRealTimers();
  if (originalServerZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalServerZone;
});

afterAll(async () => {
  await db?.destroy();
});

async function setTenantTimeZone(timeZone: string | null) {
  const settings = JSON.stringify(timeZone ? { timezone: timeZone } : {});
  await db('tenant_settings')
    .insert({ tenant: state.tenant, settings })
    .onConflict('tenant')
    .merge({ settings });
}

/** A client taxed at 10% with a standalone project holding one billable milestone and one separate product. */
async function createProject(dates: { start_date: string | null; created_at?: string }) {
  const tenant = state.tenant;
  const clientId = randomUUID(), profileId = randomUUID(), projectId = randomUUID(), configId = randomUUID();
  const serviceId = randomUUID(), taxRateId = randomUUID(), entryId = randomUUID(), materialId = randomUUID();
  const regionCode = `CUT-${clientId}`;

  const baseClient = await db('clients').where({ tenant }).first();
  await db('clients').insert({
    ...baseClient, client_id: clientId, client_name: `Cycle end ${clientId.slice(0, 8)}`,
    billing_contact_id: null, invoice_template_id: null, notes_document_id: null,
    default_currency_code: 'USD', is_tax_exempt: false,
  });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default',
    is_default: true, is_system_managed_default: true, is_active: true,
  });
  await db('tax_regions').insert({ tenant, region_code: regionCode, region_name: 'Cycle end 10%' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: taxRateId, region_code: regionCode, tax_percentage: 10,
    start_date: '2026-01-01', is_active: true,
  });
  await db('client_tax_rates').insert({ tenant, client_id: clientId, tax_rate_id: taxRateId, is_default: true });
  await db('client_tax_settings').insert({
    tenant, client_id: clientId, billing_profile_id: profileId, is_reverse_charge_applicable: false,
  });

  const baseService = await db('service_catalog').where({ tenant }).first();
  await db('service_catalog').insert({
    ...baseService, service_id: serviceId, service_name: `Cycle end product ${serviceId.slice(0, 8)}`,
    tax_rate_id: taxRateId,
  });

  const baseProject = await db('projects').where({ tenant }).first();
  await db('projects').insert({
    ...baseProject, project_id: projectId, client_id: clientId, project_name: `Cycle end ${projectId.slice(0, 8)}`,
    project_number: `CUT-${projectId.slice(0, 8)}`, wbs_code: `CUT-${projectId}`, billing_profile_id: profileId,
    ...dates,
  });
  await db('project_billing_configs').insert({
    tenant, config_id: configId, project_id: projectId, billing_model: 'fixed_price', total_price: 100000,
    currency: 'USD', invoice_mode: 'standalone', is_taxable: true, tax_region: regionCode,
  });
  await db('project_billing_schedule_entries').insert({
    tenant, schedule_entry_id: entryId, config_id: configId, entry_type: 'milestone', description: 'Delivery',
    amount: 100000, frozen_amount: 100000, trigger_type: 'manual', status: 'approved', display_order: 0,
  });
  await db('project_materials').insert({
    tenant, project_material_id: materialId, project_id: projectId, client_id: clientId, service_id: serviceId,
    quantity: 2, rate: 5000, currency_code: 'USD', billing_destination: 'separate',
  });

  return { projectId, materialId };
}

async function readInvoice(invoiceId: string) {
  const row = await db('invoices')
    .where({ tenant: state.tenant, invoice_id: invoiceId })
    .select(
      'subtotal', 'tax', 'total_amount', 'credit_applied',
      db.raw('billing_period_start::text as billing_period_start'),
      db.raw('billing_period_end::text as billing_period_end'),
    )
    .first();
  return {
    subtotal: Number(row.subtotal),
    tax: Number(row.tax),
    total: Number(row.total_amount),
    credit: Number(row.credit_applied),
    periodStart: String(row.billing_period_start).slice(0, 10),
    periodEnd: String(row.billing_period_end).slice(0, 10),
  };
}

async function invoiceProject(projectId: string) {
  const result = await generateProjectInvoice(projectId) as any;
  expect(result.invoice_id, JSON.stringify(result)).toBeTruthy();
  return readInvoice(result.invoice_id);
}

async function invoiceSeparateProducts(projectId: string, materialId: string) {
  const result = await createSeparateProjectProductInvoices(projectId, [materialId]) as any;
  expect(result.invoices, JSON.stringify(result)).toHaveLength(1);
  return readInvoice(result.invoices[0].invoice_id);
}

const MILESTONE_AMOUNTS = { subtotal: 100000, tax: 10000, credit: 0 };
const PRODUCT_AMOUNTS = { subtotal: 10000, tax: 1000, credit: 0 };

describe.each([
  {
    label: 'Sydney tenant, ahead of a UTC server',
    tenantZone: 'Australia/Sydney', serverZone: 'UTC', now: '2027-01-15T14:00:00.000Z', cycleEnd: '2027-01-17',
  },
  {
    label: 'Honolulu tenant, behind a UTC server',
    tenantZone: 'Pacific/Honolulu', serverZone: 'UTC', now: '2027-01-15T05:00:00.000Z', cycleEnd: '2027-01-15',
  },
  {
    label: 'tenant with no timezone (UTC), behind a Sydney server',
    tenantZone: null, serverZone: 'Australia/Sydney', now: '2027-01-15T14:00:00.000Z', cycleEnd: '2027-01-16',
  },
])('project invoice cycle end: $label', ({ tenantZone, serverZone, now, cycleEnd }) => {
  async function arrange() {
    await setTenantTimeZone(tenantZone);
    const project = await createProject({ start_date: '2026-08-01' });
    process.env.TZ = serverZone;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    return project;
  }

  it('generateProjectInvoice ends the cycle after the tenant today', async () => {
    const { projectId } = await arrange();
    const invoice = await invoiceProject(projectId);

    expect(invoice).toMatchObject({ ...MILESTONE_AMOUNTS, total: 110000 });
    expect(invoice.periodEnd).toBe(cycleEnd);
  }, 120_000);

  it('createSeparateProjectProductInvoices ends the cycle after the tenant today', async () => {
    const { projectId, materialId } = await arrange();
    const invoice = await invoiceSeparateProducts(projectId, materialId);

    expect(invoice).toMatchObject({ ...PRODUCT_AMOUNTS, total: 11000 });
    expect(invoice.periodEnd).toBe(cycleEnd);
  }, 120_000);
});

// A Honolulu project with no start date, created and invoiced the same evening: its
// UTC creation date is already the tenant's tomorrow, so the window has zero length.
it('invoices a zero-length project window with unchanged amounts', async () => {
  const now = '2027-01-15T05:00:00.000Z';
  await setTenantTimeZone('Pacific/Honolulu');
  const milestone = await createProject({ start_date: null, created_at: now });
  const products = await createProject({ start_date: null, created_at: now });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));

  const window = { periodStart: '2027-01-15', periodEnd: '2027-01-15' };
  expect(await invoiceProject(milestone.projectId))
    .toEqual({ ...MILESTONE_AMOUNTS, total: 110000, ...window });
  expect(await invoiceSeparateProducts(products.projectId, products.materialId))
    .toEqual({ ...PRODUCT_AMOUNTS, total: 11000, ...window });
}, 120_000);
