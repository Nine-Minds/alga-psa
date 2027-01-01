import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { ensureFixtureTenant, createSeatClient, createSeatCatalog } from '../../../../test-utils/perSeatFixtures';
import { createFixedPlanAssignment, type BillingFixtureContext } from '../../../../test-utils/billingTestHelpers';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { tenantDb } from '@alga-psa/db';

const actor = vi.hoisted(() => ({
  tenant: '',
  user: { user_id: '', tenant: '', user_type: 'internal', roles: [] },
  grants: [] as string[],
  updateClientScope: null as string | null,
}));
let db: Knex;
const withAuth = vi.hoisted(() => (fn: (...args: any[]) => unknown) =>
  (...args: unknown[]) => fn(actor.user, { tenant: actor.tenant }, ...args));
vi.mock('@alga-psa/auth', async (original) => ({
  ...await original<object>(), withAuth,
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<object>(), createTenantKnex: async () => ({ knex: db, tenant: actor.tenant }),
}));
vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: async () => [{
      msp: actor.user.user_type === 'internal',
      client: actor.user.user_type === 'client',
      permissions: actor.grants.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action, msp: true, client: true };
      }),
    }],
  },
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (original) => {
  const real = await original<typeof import('@alga-psa/authorization/clientScopeAuthorization')>();
  return {
    ...real,
    createClientScopeContext: async (...args: Parameters<typeof real.createClientScopeContext>) => {
      const scope = await real.createClientScopeContext(...args);
      const clientId = actor.updateClientScope;
      if (!clientId) return scope;
      return {
        ...scope,
        narrowing: async (resource: 'client' | 'contact', alias?: string, action?: string) => {
          if (resource !== 'client' || action !== 'update') return scope.narrowing(resource, alias, action);
          return {
            narrowed: true,
            apply: (query: Knex.QueryBuilder) => query.where(`${alias ?? 'clients'}.client_id`, clientId),
          };
        },
      };
    },
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { addClientTaxRate, removeClientTaxRate, updateDefaultClientTaxRate } from '../../../../../packages/clients/src/actions/clientTaxRateActions';
import * as helpers from '../../../../../packages/clients/src/lib/billingHelpers';
import * as tax from '@alga-psa/billing/actions/taxSettingsActions';
import * as rates from '@alga-psa/billing/actions/taxRateActions';
import { setClientTemplate } from '@alga-psa/billing/actions/invoiceTemplates';
import * as usage from '@alga-psa/billing/actions/usageActions';

let clientId: string;
let serviceId: string;
let usageId: string;
let contractLineId: string;
let foreignLineId: string;
let otherClientId: string;
let bucketId: string;
const table = (name: string) => db(name).where('tenant', actor.tenant);
const parentScopedTaxTables = new Set(['tax_rate_thresholds', 'tax_holidays']);
const snapshot = async (tables: string[]) => Promise.all(tables.map(async (name) => {
  const query = parentScopedTaxTables.has(name) ? tenantDb(db, actor.tenant).parentScopedTable(name) : table(name);
  return (await query.select('*')).map((row) => JSON.stringify(row)).sort();
}));
const newRate = (start_date = '2040-01-01') => ({
  region_code: 'US-NY', tax_percentage: 7, start_date, end_date: '2041-01-01',
});

beforeAll(async () => {
  db = await createTestDbConnection({ recreate: false });
  actor.tenant = await ensureFixtureTenant(db);
  ({ clientId } = await createSeatClient(db, actor.tenant));
  [{ serviceId }] = await createSeatCatalog(db, actor.tenant, [{ name: 'Usage', rateCents: 100 }]);
  ({ contractLineId } = await createFixedPlanAssignment({ db, tenantId: actor.tenant, clientId } as BillingFixtureContext, serviceId, { startDate: '2026-01-01' }));
  const other = await createSeatClient(db, actor.tenant);
  otherClientId = other.clientId;
  ({ contractLineId: foreignLineId } = await createFixedPlanAssignment({
    db, tenantId: actor.tenant, clientId: other.clientId,
  } as BillingFixtureContext, serviceId, { startDate: '2026-01-01' }));
  bucketId = randomUUID();
  await db('contract_line_buckets').insert({
    tenant: actor.tenant, bucket_id: bucketId, contract_line_id: contractLineId,
    total_minutes: 600, overage_rate: 0, billing_period: 'monthly', covers_all_services: true,
  });
  actor.user = { user_id: randomUUID(), tenant: actor.tenant, user_type: 'internal', roles: [] };
  actor.grants = ['billing:create'];
  const row = await usage.createUsageRecord({
    client_id: clientId, service_id: serviceId, quantity: 1, usage_date: '2026-12-10', contract_line_id: contractLineId,
  });
  if (!('usage_id' in row)) throw new Error('Usage fixture was not created');
  usageId = row.usage_id;
}, 900_000);

beforeEach(() => {
  actor.user = { user_id: randomUUID(), tenant: actor.tenant, user_type: 'internal', roles: [] };
  actor.grants = [];
  actor.updateClientScope = null;
  vi.stubEnv('E2E_AUTH_BYPASS', 'false');
});

afterAll(async () => { await db?.destroy(); });

describe('billing mutation authorization', () => {
  it('T001 denies usage dashboard reads and writes to portal and unprivileged service identities', async () => {
    const before = await snapshot(['usage_tracking']);
    const bucketBefore = await table('bucket_usage').where({ bucket_id: bucketId }).select('*');
    expect(bucketBefore).toHaveLength(1);
    const input = { client_id: clientId, service_id: serviceId, quantity: 2, usage_date: '2026-12-10', contract_line_id: contractLineId };
    actor.grants = ['billing:read', 'billing:create', 'billing:update', 'billing:delete'];
    for (const kind of ['client', 'service']) {
      actor.user.user_type = kind;
      const results = await Promise.all([
        usage.createUsageRecord(input), usage.updateUsageRecord({ ...input, usage_id: usageId }),
        usage.deleteUsageRecord(usageId), usage.getUsageRecords(), usage.getEligibleContractLinesForUI(clientId, serviceId),
      ]);
      expect(results.every(isActionPermissionError)).toBe(true);
    }
    expect(await snapshot(['usage_tracking'])).toEqual(before);
    expect(await table('bucket_usage').where({ bucket_id: bucketId }).select('*')).toEqual(bucketBefore);
    actor.user.user_type = 'internal';
    await expect(usage.updateUsageRecord({ usage_id: usageId, quantity: 2, contract_line_id: contractLineId })).resolves.toMatchObject({ usage_id: usageId });
  });

  it('T002 rejects a mismatched usage assignment and preserves the stored usage row', async () => {
    actor.grants = ['billing:update'];
    const before = await table('usage_tracking').where({ usage_id: usageId }).first();
    const bucketBefore = await table('bucket_usage').where({ bucket_id: bucketId }).select('*');
    const result = await usage.updateUsageRecord({ usage_id: usageId, contract_line_id: foreignLineId, quantity: 3 });
    expect(result).toHaveProperty('actionError');
    expect(await table('usage_tracking').where({ usage_id: usageId }).first()).toEqual(before);
    expect(await table('bucket_usage').where({ bucket_id: bucketId }).select('*')).toEqual(bucketBefore);
  });

  it('T001 and T004 apply client update scope independently of read scope and global permission', async () => {
    actor.grants = ['billing:read', 'billing:update'];
    const before = await table('usage_tracking').where({ usage_id: usageId }).first();
    const bucketBefore = await table('bucket_usage').where({ bucket_id: bucketId }).select('*');
    const move = { usage_id: usageId, client_id: otherClientId, contract_line_id: foreignLineId };

    // The stored client is readable but excluded from the fixture's update scope.
    actor.updateClientScope = otherClientId;
    await expect(usage.getUsageRecords({ client_id: clientId })).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ usage_id: usageId })]),
    );
    await expect(usage.updateUsageRecord(move)).resolves.toHaveProperty('permissionError');
    await expect(helpers.setClientTemplateAsync(clientId, null)).resolves.toHaveProperty('permissionError');

    // Authorizing the stored client alone still does not authorize a move.
    actor.updateClientScope = clientId;
    await expect(usage.updateUsageRecord(move)).resolves.toHaveProperty('permissionError');
    expect(await table('usage_tracking').where({ usage_id: usageId }).first()).toEqual(before);
    expect(await table('bucket_usage').where({ bucket_id: bucketId }).select('*')).toEqual(bucketBefore);
  });

  it('applies update scope to client billing fields and invoice copies before saving either', async () => {
    const { updateClient } = await import('../../../../../packages/clients/src/actions/clientActions');
    actor.grants = ['client:read', 'client:update', 'billing:read', 'billing:update'];
    actor.updateClientScope = otherClientId;
    const before = await table('clients').where({ client_id: clientId }).first();
    const recipients = () => table('client_invoice_copy_recipients').where({ client_id: clientId });
    const copiesBefore = await recipients();
    const copies = { invoiceCopyRecipients: [{ email: 'copies@example.com' }] };
    const fields = { billing_email: 'billing@example.com' };
    for (const result of [
      await updateClient(clientId, fields),
      await updateClient(clientId, {}, copies),
      await updateClient(clientId, fields, copies),
    ]) {
      expect(result).toHaveProperty('permissionError', expect.stringMatching(/billing/i));
    }
    expect(await table('clients').where({ client_id: clientId }).first()).toEqual(before);
    expect(await recipients()).toEqual(copiesBefore);
  });

  it('denies exemption edits, cadence changes and the combined Billing save outside update scope', async () => {
    const { updateClient, saveClientBillingConfiguration } = await import('../../../../../packages/clients/src/actions/clientActions');
    actor.grants = ['client:read', 'client:update', 'billing:read', 'billing:update'];
    actor.updateClientScope = otherClientId;
    const tables = ['clients', 'audit_logs', 'client_billing_settings', 'client_billing_cycles', 'recurring_service_periods', 'client_invoice_copy_recipients'];
    const current = await table('clients').where({ client_id: clientId }).first();
    const billingCycle = current.billing_cycle === 'quarterly' ? 'monthly' : 'quarterly';
    const certificate = current.tax_exemption_certificate === 'Denied' ? 'Replacement' : 'Denied';
    const before = await snapshot(tables);
    const copies = { invoiceCopyRecipients: [{ email: 'copies@example.com' }] };

    for (const write of [
      () => updateClient(clientId, { is_tax_exempt: !current.is_tax_exempt, notes: 'changed' }),
      () => updateClient(clientId, { tax_exemption_certificate: certificate, notes: 'changed' }),
      () => updateClient(clientId, { billing_cycle: billingCycle, notes: 'changed' }),
      () => helpers.updateClientBillingScheduleAsync({ clientId, billingCycle, anchor: { dayOfMonth: 1, monthOfYear: 1 } }),
      () => saveClientBillingConfiguration(clientId, { default_currency_code: 'EUR', region_code: 'FOLLOWUP' }),
      () => saveClientBillingConfiguration(clientId, { billing_email: 'billing@example.com', invoice_template_id: null }, copies),
    ]) {
      await expect(write()).resolves.toHaveProperty('permissionError');
      expect(await snapshot(tables)).toEqual(before);
    }
  });

  it('T004 guards all client billing helpers and rejects portal grants', async () => {
    const { clientId } = await createSeatClient(db, actor.tenant);
    const templateId = randomUUID();
    await db('invoice_templates').insert({
      tenant: actor.tenant, template_id: templateId, name: 'Tax authorization fixture', version: 1, templateAst: {},
    });
    const tables = ['clients', 'client_tax_settings', 'client_billing_cycles', 'recurring_service_periods', 'tax_rates', 'audit_logs'];
    const before = await snapshot(tables);
    const mutations = [
      () => helpers.updateClientTaxSettingsAsync(clientId, { client_id: clientId, is_reverse_charge_applicable: true }),
      () => helpers.updateClientTaxExemptStatusAsync(clientId, false),
      () => helpers.addTaxRateAsync(newRate()),
      () => helpers.updateClientBillingScheduleAsync({ clientId, billingCycle: 'quarterly', anchor: {} }),
      () => helpers.createNextBillingCycleAsync(clientId),
      () => helpers.setClientTemplateAsync(clientId, templateId),
    ];
    actor.grants = ['client:read'];
    expect((await Promise.all(mutations.map((invoke) => invoke()))).every(isActionPermissionError)).toBe(true);
    actor.user.user_type = 'client';
    actor.grants = ['client:update', 'billing:update', 'billing:create', 'tax_configuration:create'];
    expect((await Promise.all(mutations.map((invoke) => invoke()))).every(isActionPermissionError)).toBe(true);
    expect(await snapshot(tables)).toEqual(before);

    actor.user.user_type = 'internal';
    actor.grants = ['billing:update'];
    actor.user.tenant = randomUUID();
    expect((await Promise.all(mutations.slice(0, 2).map((invoke) => invoke()))).every(isActionPermissionError)).toBe(true);
    actor.user.tenant = actor.tenant;
    await expect(helpers.createDefaultTaxSettingsAsync(clientId)).resolves.toMatchObject({ client_id: clientId });
    await expect(helpers.updateClientTaxSettingsAsync(clientId, { client_id: clientId, is_reverse_charge_applicable: true }))
      .resolves.toMatchObject({ is_reverse_charge_applicable: true });
    await expect(helpers.updateClientBillingScheduleAsync({ clientId, billingCycle: 'quarterly', anchor: {} }))
      .resolves.toEqual({ success: true });
    await expect(helpers.setClientTemplateAsync(clientId, templateId)).resolves.toBeUndefined();
    expect(await table('clients').where({ client_id: clientId }).first('billing_cycle', 'invoice_template_id'))
      .toEqual({ billing_cycle: 'quarterly', invoice_template_id: templateId });

    actor.updateClientScope = otherClientId;
    await expect(helpers.setClientTemplateAsync(clientId, null)).resolves.toHaveProperty('permissionError');
    const readTemplate = () => table('clients').where({ client_id: clientId }).first('invoice_template_id');
    expect(await readTemplate()).toEqual({ invoice_template_id: templateId });

    actor.updateClientScope = clientId;
    await expect(helpers.setClientTemplateAsync(clientId, null)).resolves.toBeUndefined();
    expect(await readTemplate()).toEqual({ invoice_template_id: null });
    await expect(helpers.setClientTemplateAsync(clientId, templateId)).resolves.toBeUndefined();
    expect(await readTemplate()).toEqual({ invoice_template_id: templateId });

    await expect(helpers.setClientTemplateAsync(randomUUID(), null)).resolves.toHaveProperty('permissionError');
  });

  it('T004 permits standard templates and rejects foreign template assignments through both paths', async () => {
    const { clientId } = await createSeatClient(db, actor.tenant);
    const foreignTenant = await ensureFixtureTenant(db);
    const foreignTemplateId = randomUUID();
    await db('invoice_templates').insert({
      tenant: foreignTenant, template_id: foreignTemplateId, name: 'Other tenant', version: 1, templateAst: {},
    });
    const standardTemplate = await db('standard_invoice_templates').first('template_id');
    if (!standardTemplate) throw new Error('Missing standard invoice template fixture');
    actor.grants = ['billing:update'];
    await expect(setClientTemplate(clientId, standardTemplate.template_id)).resolves.toBeUndefined();
    await expect(setClientTemplate(clientId, foreignTemplateId)).resolves.toHaveProperty('actionError');
    await expect(helpers.setClientTemplateAsync(clientId, foreignTemplateId)).resolves.toHaveProperty('actionError');
    expect(await table('clients').where({ client_id: clientId }).first('invoice_template_id'))
      .toEqual({ invoice_template_id: standardTemplate.template_id });
  });

  it('T005 prevents successive manual cycles beyond the current billing period', async () => {
    actor.grants = ['billing:create'];
    const { clientId: cycleClient } = await createSeatClient(db, actor.tenant);
    await expect(helpers.createNextBillingCycleAsync(cycleClient)).resolves.toMatchObject({ success: true });
    const before = await table('client_billing_cycles').where({ client_id: cycleClient }).select('*');
    await expect(helpers.createNextBillingCycleAsync(cycleClient)).resolves.toHaveProperty('actionError');
    expect(await table('client_billing_cycles').where({ client_id: cycleClient }).select('*')).toEqual(before);
  });

  it('T006 and T019 use dedicated rate permissions and common creation validation', async () => {
    const rate = { ...newRate(), region_code: 'TEST-2040' };
    await db('tax_regions').insert({ tenant: actor.tenant, region_code: rate.region_code, region_name: 'Test' });
    actor.grants = ['billing:create', 'billing:update', 'billing:delete'];
    await expect(helpers.addTaxRateAsync(rate)).resolves.toHaveProperty('permissionError');
    actor.user.user_type = 'client';
    await expect(rates.addTaxRate(rate)).resolves.toHaveProperty('permissionError');
    await expect(rates.updateTaxRate({ ...rate, tax_rate_id: randomUUID() })).resolves.toHaveProperty('permissionError');
    await expect(rates.deleteTaxRate(randomUUID())).resolves.toMatchObject({ success: false });
    expect(await table('tax_rates').where({ region_code: rate.region_code })).toEqual([]);
    actor.user.user_type = 'internal';
    actor.grants = ['tax_configuration:create', 'tax_configuration:update', 'tax_configuration:delete'];
    await expect(rates.addTaxRate({ ...rate, tax_percentage: -1 })).resolves.toHaveProperty('actionError');
    await expect(helpers.addTaxRateAsync({ ...rate, tax_percentage: -1 })).resolves.toHaveProperty('actionError');
    const saved = await helpers.addTaxRateAsync(rate);
    expect(saved).toHaveProperty('tax_rate_id');
    if (!('tax_rate_id' in saved)) throw new Error('Tax rate fixture was not created');
    const before = await snapshot(['tax_rates']);
    for (const kind of ['client', 'internal']) {
      actor.user.user_type = kind;
      actor.grants = ['billing:create', 'billing:update', 'billing:delete'];
      await expect(rates.updateTaxRate({ ...rate, tax_rate_id: saved.tax_rate_id, description: 'Denied' }))
        .resolves.toHaveProperty('permissionError');
      await expect(rates.deleteTaxRate(saved.tax_rate_id)).resolves.toMatchObject({ success: false });
      expect(await snapshot(['tax_rates'])).toEqual(before);
    }
    actor.grants = ['tax_configuration:create', 'tax_configuration:update', 'tax_configuration:delete'];
    await expect(rates.addTaxRate(rate)).resolves.toHaveProperty('actionError');
    await expect(helpers.addTaxRateAsync(rate)).resolves.toHaveProperty('actionError');
    expect(await snapshot(['tax_rates'])).toEqual(before);
    await expect(rates.updateTaxRate({ ...rate, tax_rate_id: saved.tax_rate_id, description: 'Updated' }))
      .resolves.toMatchObject({ description: 'Updated' });
    await expect(rates.deleteTaxRate(saved.tax_rate_id)).resolves.toMatchObject({ success: true });
  });

  it('T007 requires dedicated permission for tenant delegation and preserves settings on denial', async () => {
    const settings = { default_tax_source: 'external' as const, allow_external_tax_override: true };
    const before = await table('tenant_settings').first();
    actor.user.user_type = 'client';
    actor.grants = ['billing:update'];
    await expect(tax.updateTenantTaxSettings(settings)).resolves.toHaveProperty('permissionError');
    expect(await table('tenant_settings').first()).toEqual(before);
    actor.user.user_type = 'internal';
    await expect(tax.updateTenantTaxSettings(settings)).resolves.toHaveProperty('permissionError');
    expect(await table('tenant_settings').first()).toEqual(before);
    actor.grants = ['tax_configuration:update'];
    await tax.updateTenantTaxSettings(settings);
    expect(await table('tenant_settings').first()).toMatchObject(settings);
  });

  it('T008 distinguishes tenant configuration from per-client authorization', async () => {
    const id = randomUUID();
    const invocations = [
      () => tax.createTaxRegion({ region_code: 'PENDING', region_name: 'Pending' }),
      () => tax.updateTaxRegion('US-NY', { region_name: 'Changed' }),
      () => tax.createTaxComponent({ tax_rate_id: id } as never),
      () => tax.updateTaxComponent(id, {}),
      () => tax.deleteTaxComponent(id),
      () => tax.createTaxRateThreshold({ tax_rate_id: id } as never),
      () => tax.updateTaxRateThreshold(id, {}),
      () => tax.deleteTaxRateThreshold(id),
      () => tax.createTaxHoliday({ tax_rate_id: id } as never),
      () => tax.updateTaxHoliday(id, {}),
      () => tax.deleteTaxHoliday(id),
      () => tax.updateDefaultTaxRateSetting(null),
      () => tax.applyCatalogTaxRateBackfill([], id),
      () => tax.dismissTaxDelegationNudge(),
    ];
    const clientMutations = [
      () => tax.updateClientTaxSettings(clientId, { client_id: clientId, is_reverse_charge_applicable: true }),
      () => tax.createDefaultTaxSettings(clientId),
      () => tax.updateClientTaxExemptStatus(clientId, false),
    ];
    const tables = [
      'tenant_settings', 'tax_regions', 'tax_components', 'tax_rate_thresholds',
      'tax_holidays', 'service_catalog', 'clients', 'client_tax_settings', 'audit_logs',
    ];
    const before = await snapshot(tables);
    actor.user.user_type = 'client';
    actor.grants = ['billing:update', 'client:update'];
    expect((await Promise.all([...invocations, ...clientMutations].map((run) => run()))).every(isActionPermissionError)).toBe(true);
    actor.user.user_type = 'internal';
    actor.grants = [];
    expect((await Promise.all([...invocations, ...clientMutations].map((run) => run()))).every(isActionPermissionError)).toBe(true);
    actor.grants = ['billing:update', 'client:update'];
    expect((await Promise.all(invocations.map((run) => run()))).every(isActionPermissionError)).toBe(true);
    expect(await snapshot(tables)).toEqual(before);
    actor.grants = ['billing:update'];
    await expect(clientMutations[1]()).resolves.toMatchObject({ client_id: clientId });
    await expect(clientMutations[0]()).resolves.toMatchObject({ is_reverse_charge_applicable: true });
    actor.grants = ['client:update'];
    await expect(clientMutations[2]()).resolves.toMatchObject({ is_tax_exempt: false });
  });

  it('keeps client default assignment behind client update permission and scope', async () => {
    const targetClient = randomUUID();
    await db('clients').insert({
      tenant: actor.tenant, client_id: targetClient, client_name: 'Client default assignment test',
    });
    const region_code = 'TEST-CLIENT-DEFAULT';
    await db('tax_regions').insert({ tenant: actor.tenant, region_code, region_name: 'Client default test' });
    const firstRate = randomUUID();
    const secondRate = randomUUID();
    await db('tax_rates').insert([firstRate, secondRate].map(tax_rate_id => ({
      tenant: actor.tenant, ...newRate(), region_code, tax_rate_id,
    })));
    const assign = () => addClientTaxRate({ client_id: targetClient, tax_rate_id: firstRate });
    const change = () => updateDefaultClientTaxRate(targetClient, secondRate);
    const remove = () => removeClientTaxRate(targetClient, firstRate);
    const read = () => snapshot(['client_tax_rates']);

    actor.grants = ['tax_configuration:create'];
    vi.stubEnv('E2E_AUTH_BYPASS', 'true');
    const empty = await read();
    await expect(assign()).resolves.toHaveProperty('permissionError');
    expect(await read()).toEqual(empty);
    vi.stubEnv('E2E_AUTH_BYPASS', 'false');

    actor.grants = ['client:update'];
    await expect(assign()).resolves.toMatchObject({ tax_rate_id: firstRate, is_default: true });
    const before = await read();
    actor.updateClientScope = otherClientId;
    for (const write of [assign, change, remove]) {
      await expect(write()).resolves.toHaveProperty('permissionError');
      expect(await read()).toEqual(before);
    }

    actor.updateClientScope = targetClient;
    await expect(change()).resolves.toMatchObject({ tax_rate_id: secondRate, is_default: true });
    await expect(remove()).resolves.toEqual({ success: true });
    expect(await table('client_tax_rates').where({ client_id: targetClient }).select('tax_rate_id', 'is_default'))
      .toEqual([{ tax_rate_id: secondRate, is_default: true }]);
  });

  it('T018 audits exemption changes from both paths and writes nothing on denial', async () => {
    const auditCount = () => table('audit_logs').where({ record_id: clientId }).orderBy('timestamp').select('audit_id', 'operation', 'details');
    const before = await auditCount();
    const current = await table('clients').where({ client_id: clientId }).first();
    await expect(helpers.updateClientTaxExemptStatusAsync(clientId, !current.is_tax_exempt)).resolves.toHaveProperty('permissionError');
    expect(await auditCount()).toEqual(before);
    expect(await table('clients').where({ client_id: clientId }).first()).toEqual(current);
    actor.grants = ['client:update'];
    await expect(helpers.updateClientTaxExemptStatusAsync(clientId, false)).resolves.toMatchObject({ is_tax_exempt: false });
    await expect(tax.updateClientTaxExemptStatus(clientId, true)).resolves.toMatchObject({ is_tax_exempt: true });
    const audits = await auditCount();
    expect(audits).toHaveLength(before.length + 2);
    expect(audits.slice(-2)).toMatchObject([
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', client_id: clientId, new_status: false } },
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', client_id: clientId, new_status: true } },
    ]);
  });

  it('constrains a tax component’s parent rate to the authenticated tenant', async () => {
    const foreignTenant = await ensureFixtureTenant(db);
    await db('tax_regions').insert([foreignTenant, actor.tenant].map((tenant) => ({
      tenant, region_code: 'TEST-COMPONENT', region_name: 'Component test',
    })));
    const rate = { ...newRate(), region_code: 'TEST-COMPONENT' };
    const [foreignRate] = await db('tax_rates').insert({
      tenant: foreignTenant, ...rate, tax_rate_id: randomUUID(),
    }).returning('tax_rate_id');
    const [ownRate] = await db('tax_rates').insert({
      tenant: actor.tenant, ...rate, tax_rate_id: randomUUID(),
    }).returning('tax_rate_id');
    const input = { name: 'City tax', rate: 1, sequence: 1, is_compound: false };
    actor.grants = ['tax_configuration:create', 'tax_configuration:update'];
    const before = await snapshot(['tax_components']);
    await expect(tax.createTaxComponent({ ...input, tax_rate_id: foreignRate.tax_rate_id }))
      .resolves.toHaveProperty('actionError');
    expect(await snapshot(['tax_components'])).toEqual(before);
    const saved = await tax.createTaxComponent({ ...input, tax_rate_id: ownRate.tax_rate_id });
    expect(saved).toHaveProperty('tax_component_id');
    if (!('tax_component_id' in saved)) throw new Error('Tax component fixture was not created');
    await expect(tax.updateTaxComponent(saved.tax_component_id, { tax_rate_id: foreignRate.tax_rate_id }))
      .resolves.toHaveProperty('actionError');
    expect(await table('tax_components').where({ tax_component_id: saved.tax_component_id }).first('tax_rate_id'))
      .toEqual(ownRate);
  });
});
