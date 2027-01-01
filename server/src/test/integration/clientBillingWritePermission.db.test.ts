/**
 * Changing a client's billing columns requires billing:update, on real Postgres.
 *
 * A subject holding client:update but not billing:update can edit a client but is refused when a
 * billing column would actually change. Values equal to the stored ones are grandfathered, so a
 * full-record round-trip still saves. Authentication is the only substitution (`withAuth`).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../test-utils/recordsImportHarness';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { INVOICE_COPY_RECIPIENTS_TABLE } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';

const actor = vi.hoisted(() => ({ user: null as any }));
const dbRef = vi.hoisted(() => ({ db: null as any }));

vi.mock('@alga-psa/core/secrets', async importOriginal => ({
  ...(await importOriginal<any>()),
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
}));
vi.mock('@alga-psa/db', async importOriginal => {
  const real = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...real, getConnection: async () => dbRef.db, getAdminConnection: async () => dbRef.db,
    createTenantKnex: async (tenant?: string) => ({ knex: dbRef.db, tenant: tenant ?? actor.user?.tenant }) };
});
vi.mock('@alga-psa/auth', async importOriginal => {
  const real = await importOriginal<typeof import('@alga-psa/auth')>();
  const { runWithTenant } = await import('@alga-psa/db');
  return { ...real, withAuth: (handler: any) => (...args: any[]) =>
    runWithTenant(actor.user.tenant, () => handler(actor.user, { tenant: actor.user.tenant }, ...args)),
  getSession: async () => ({ user: { id: actor.user.user_id, tenant: actor.user.tenant, user_type: actor.user.user_type } }),
  getApiKeyUserOverride: () => null };
});
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/user-composition/actions', async importOriginal => {
  const real = await importOriginal<any>();
  return { ...real, getCurrentUser: async () => actor.user };
});

const require = createRequire(import.meta.url);
const permissionsDir = path.resolve(__dirname, '../../../migrations/utils/permissions');
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const { getDefaultRoles } = require(path.join(permissionsDir, 'roleGrants.cjs'));

const describeDb = await describeWithDb();

describeDb('client billing columns need billing:update to change', { shuffle: false }, () => {
  let db: Knex;
  let tenant: string;
  let clientId: string;
  let editor: any;
  let billingEditor: any;

  const stored = () => db('clients').where({ tenant, client_id: clientId }).first();
  const grantRole = (userId: string, roleId: string) => db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  const makeRole = async (name: string, grants: Array<[string, string]>) => {
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: name, description: name, msp: true, client: false });
    for (const [resource, action] of grants) {
      const permission = await db('permissions').where({ tenant, resource, action, msp: true, client: false }).first('permission_id');
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
    }
    return roleId;
  };
  const isRefused = (result: any) => typeof result?.permissionError === 'string' && /billing/i.test(result.permissionError);

  beforeAll(async () => {
    db = await createTestDbConnection();
    dbRef.db = db;
    tenant = await createTenant(db, `BW ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    await db('roles').insert(getDefaultRoles('psa').filter((role: any) => !role.legacy).map((role: any) => ({
      tenant, role_id: randomUUID(), role_name: role.roleName, msp: role.msp, client: role.client,
    })));
    await syncPermissionCatalog(db, tenant, 'psa');

    clientId = await createClient(db, tenant, 'BW client', { payment_terms: 'net_30', credit_limit: 500, billing_cycle: 'monthly' as any });
    await db('clients').where({ tenant, client_id: clientId }).update({ billing_email: 'ap@bw.example', auto_invoice: false });

    const editorRole = await makeRole('BW Editor', [['client', 'read'], ['client', 'update']]);
    const billingRole = await makeRole('BW Billing Editor', [['client', 'read'], ['client', 'update'], ['billing', 'read'], ['billing', 'update']]);
    const e = await createUser(db, tenant, { user_type: 'internal', username: 'bw.editor' });
    await grantRole(e, editorRole);
    const b = await createUser(db, tenant, { user_type: 'internal', username: 'bw.billing' });
    await grantRole(b, billingRole);
    editor = await db('users').where({ tenant, user_id: e }).first();
    billingEditor = await db('users').where({ tenant, user_id: b }).first();
  }, 180_000);

  afterAll(async () => { await db?.destroy().catch(() => undefined); });

  it('refuses a credit_limit and payment_terms change without billing:update, leaving the row unchanged', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const before = await stored();
    actor.user = editor;
    expect(isRefused(await updateClient(clientId, { credit_limit: 999999 } as any))).toBe(true);
    expect(isRefused(await updateClient(clientId, { client_name: 'BW renamed', payment_terms: 'net_14' } as any))).toBe(true);
    expect(await stored()).toEqual(before);
  });

  it('saves a non-billing change', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    actor.user = editor;
    const saved: any = await updateClient(clientId, { client_name: 'BW client 2' } as any);
    expect(saved?.client_id).toBe(clientId);
    expect((await stored()).client_name).toBe('BW client 2');
  });

  it('saves a full fetched record with unchanged billing fields (grandfathered, decimal string vs number)', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    actor.user = editor;
    const row = await stored();
    expect(typeof row.credit_limit === 'string' || typeof row.credit_limit === 'number').toBe(true);
    const saved: any = await updateClient(clientId, { ...row, credit_limit: 500, notes: 'round trip' } as any);
    expect(saved?.client_id, JSON.stringify(saved)).toBe(clientId);
    const after = await stored();
    expect(after.notes).toBe('round trip');
    expect(Number(after.credit_limit)).toBe(500);
    expect(after.payment_terms).toBe('net_30');
  });

  it('refuses clearing billing_email to "" or null: they are values', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    actor.user = editor;
    expect(isRefused(await updateClient(clientId, { billing_email: '' } as any))).toBe(true);
    expect(isRefused(await updateClient(clientId, { billing_email: null } as any))).toBe(true);
    expect((await stored()).billing_email).toBe('ap@bw.example');
  });

  it('lets a user with billing:update change a billing field', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    actor.user = billingEditor;
    const saved: any = await updateClient(clientId, { credit_limit: 750, payment_terms: 'net_15' } as any);
    expect(saved?.client_id, JSON.stringify(saved)).toBe(clientId);
    const after = await stored();
    expect(Number(after.credit_limit)).toBe(750);
    expect(after.payment_terms).toBe('net_15');
  });

  it('REST ClientService.update refuses a billing change without billing:update and allows it with', async () => {
    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { runWithTenant } = await import('@alga-psa/db');
    const inner = new ClientService();
    vi.spyOn(inner as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const update = (user: any, data: any) =>
      runWithTenant(tenant, () => inner.update(clientId, data, { tenant, userId: user.user_id, user, viaPrincipalUserId: null } as any));

    const before = await stored();
    await expect(update(editor, { credit_limit: 12345 })).rejects.toThrow(/billing/i);
    expect((await stored()).credit_limit).toEqual(before.credit_limit);
    // REST refuses a billing field that is present at all, even with the stored value.
    await expect(update(editor, { notes: 'rest edit', credit_limit: Number(before.credit_limit) })).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual(before);
    await expect(update(editor, { notes: 'rest edit' })).resolves.toBeTruthy();
    expect((await stored()).notes).toBe('rest edit');
    await expect(update(billingEditor, { credit_limit: 12345 })).resolves.toBeTruthy();
    expect(Number((await stored()).credit_limit)).toBe(12345);
  });

  const billingUpdateDenied = {
    permissionError: 'Permission denied: billing update required',
    messageKey: 'msp/billing:errors.permissions.billingUpdate',
  };

  it('preserves REST exemption access for a client editor without billing access and audits the update', async () => {
    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { runWithTenant } = await import('@alga-psa/db');
    const c = await billedClient('api-exemption');
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const update = (user: any, data: Parameters<typeof service.update>[1]) =>
      runWithTenant(tenant, () => service.update(c.id, data, { tenant, userId: user.user_id, user }));

    await expect(update(editor, { is_tax_exempt: true, tax_exemption_certificate: 'REST certificate' }))
      .resolves.toMatchObject({ is_tax_exempt: true, tax_exemption_certificate: 'REST certificate' });
    const before = await row(c.id);
    const audits = () => db('audit_logs').where({ tenant, record_id: c.id });
    expect(await audits()).toMatchObject([{ details: { action: 'TAX_EXEMPT_STATUS_CHANGE' }, user_id: editor.user_id }]);
    await expect(update(await portalAdmin(c), { tax_exemption_certificate: 'Denied', notes: 'Do not save' }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await row(c.id)).toEqual(before);
    expect(await audits()).toHaveLength(1);
  });

  it('keeps exempt-status changes in the audited client mutation', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('exemption-general');
    actor.user = editor;
    const saved = await updateClient(c.id, { is_tax_exempt: true, tax_exemption_certificate: 'EX-42' });
    expect(saved).toMatchObject({ is_tax_exempt: true, tax_exemption_certificate: 'EX-42' });
    const history = await db('audit_logs').where({ tenant, record_id: c.id, table_name: 'clients' });
    expect(history).toEqual([expect.objectContaining({
      user_id: editor.user_id,
      details: expect.objectContaining({ action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: true }),
    })]);
  });

  it('supports certificate-only edits, explicit clearing and unchanged full records', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const { updateClientTaxExemptStatusAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const c = await billedClient('exemption-round-trip');
    const audits = () => db('audit_logs').where({ tenant, record_id: c.id }).orderBy('timestamp').select('operation', 'changed_data', 'details');

    actor.user = editor;
    await updateClientTaxExemptStatusAsync(c.id, true, 'Original');
    const initial = await row(c.id);
    await expect(updateClient(c.id, { ...initial, notes: 'round trip' })).resolves.toMatchObject({ notes: 'round trip' });
    expect(await audits()).toHaveLength(1);

    await expect(updateClient(c.id, { tax_exemption_certificate: 'Replacement' })).resolves.toMatchObject({ is_tax_exempt: true, tax_exemption_certificate: 'Replacement' });
    await expect(updateClient(c.id, { tax_exemption_certificate: null })).resolves.toMatchObject({ is_tax_exempt: true, tax_exemption_certificate: null });
    await updateClientTaxExemptStatusAsync(c.id, true, 'To clear');
    await expect(updateClient(c.id, { is_tax_exempt: false })).resolves.toMatchObject({ is_tax_exempt: false, tax_exemption_certificate: '' });
    expect(await audits()).toMatchObject([
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: true } },
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: true }, changed_data: { tax_exemption_certificate: { from: 'Original', to: 'Replacement' } } },
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: true }, changed_data: { tax_exemption_certificate: { from: 'Replacement', to: null } } },
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: true } },
      { operation: 'UPDATE', details: { action: 'TAX_EXEMPT_STATUS_CHANGE', new_status: false } },
    ]);
  });

  it('rejects both exemption fields for billing-only and portal users without affecting other values', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('exemption-denied');
    const before = await row(c.id);
    for (const user of [await makeBillingOnlyEditor(), await portalAdmin(c)]) {
      actor.user = user;
      for (const patch of [{ is_tax_exempt: true }, { tax_exemption_certificate: 'Denied' }]) {
        await expect(updateClient(c.id, { ...patch, client_name: 'Do not rename' })).resolves.toHaveProperty('permissionError');
        expect(await row(c.id)).toEqual(before);
        expect(await db('audit_logs').where({ tenant, record_id: c.id })).toEqual([]);
      }
    }
  });

  it('rejects a cadence change through general save without changing schedule state', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const { updateClientBillingScheduleAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const c = await billedClient('cadence-general');
    const schedule = async () => ({
      client: await row(c.id),
      anchor: await db('client_billing_settings').where({ tenant, client_id: c.id }).first(),
      windows: await db('client_billing_cycles').where({ tenant, client_id: c.id }).orderBy('period_start_date'),
      recurringPeriods: await db('recurring_service_periods').where({ tenant }).orderBy('record_id'),
    });
    const change = { clientId: c.id, billingCycle: 'quarterly' as const, anchor: { dayOfMonth: 10, monthOfYear: 1 } };
    actor.user = billingEditor;
    await expect(updateClientBillingScheduleAsync({
      clientId: c.id, billingCycle: 'monthly', anchor: { dayOfMonth: 1 },
    })).resolves.toEqual({ success: true });
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: randomUUID(), client_id: c.id, billing_cycle: 'monthly',
      effective_date: '2026-12-01T00:00:00Z', period_start_date: '2026-12-01T00:00:00Z',
      period_end_date: '2027-01-01T00:00:00Z', is_active: true,
    });
    const before = await schedule();
    expect(before.windows.length).toBeGreaterThan(0);
    actor.user = editor;
    await expect(updateClient(c.id, { billing_cycle: 'quarterly' })).resolves.toHaveProperty('permissionError');
    await expect(updateClientBillingScheduleAsync(change)).resolves.toHaveProperty('permissionError');
    expect(await schedule()).toEqual(before);

    actor.user = billingEditor;
    await expect(updateClient(c.id, { billing_cycle: 'quarterly', notes: 'do not save' }))
      .resolves.toMatchObject({ actionError: expect.stringMatching(/schedule/i) });
    expect(await schedule()).toEqual(before);

    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const update = (data: Parameters<typeof service.update>[1]) => runWithTenant(tenant, () =>
      service.update(c.id, data, { tenant, userId: billingEditor.user_id, user: billingEditor }));
    await expect(update({ billing_cycle: 'quarterly', notes: 'do not save' }))
      .rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/Billing schedule/i) });
    expect(await schedule()).toEqual(before);
    await expect(update({ billing_cycle: 'monthly', notes: 'valid REST edit' }))
      .resolves.toMatchObject({ billing_cycle: 'monthly', notes: 'valid REST edit' });
    expect(await schedule()).toMatchObject({ anchor: before.anchor, windows: before.windows, recurringPeriods: before.recurringPeriods });

    await expect(updateClientBillingScheduleAsync(change)).resolves.toEqual({ success: true });
    const after = await schedule();
    expect(after.client.billing_cycle).toBe('quarterly');
    expect(after.anchor).toMatchObject({ billing_cycle_anchor_day_of_month: 10, billing_cycle_anchor_month_of_year: 1 });
    expect(after.windows).toMatchObject([{ is_active: false }]);
  });

  it('setClientTemplateAsync refuses an invoice template change without billing:update and allows it with', async () => {
    const { setClientTemplateAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const before = await stored();
    actor.user = editor;
    await expect(setClientTemplateAsync(clientId, randomUUID())).resolves.toEqual(billingUpdateDenied);
    expect((await stored()).invoice_template_id).toEqual(before.invoice_template_id);
    actor.user = billingEditor;
    await expect(setClientTemplateAsync(clientId, null)).resolves.toBeUndefined();
    expect((await stored()).invoice_template_id).toBeNull();
  });

  it('updateClientBillingScheduleAsync refuses a billing cycle change without billing:update and allows it with', async () => {
    const { updateClientBillingScheduleAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const before = await stored();
    expect(before.billing_cycle).toBe('monthly');
    const change = { clientId, billingCycle: 'quarterly' as const, anchor: { dayOfMonth: 1, monthOfYear: 1 } };
    actor.user = editor;
    await expect(updateClientBillingScheduleAsync(change)).resolves.toEqual(billingUpdateDenied);
    expect((await stored()).billing_cycle).toBe('monthly');
    actor.user = billingEditor;
    await expect(updateClientBillingScheduleAsync(change)).resolves.toEqual({ success: true });
    expect((await stored()).billing_cycle).toBe('quarterly');
  });

  // Importer fixtures: own roles, users and clients per case, independent of the tests above.
  const importFixture = async (label: string) => {
    const tag = `${label} ${randomUUID().slice(0, 6)}`;
    const noBilling = await makeRole(`${tag} importer`, [['client', 'read'], ['client', 'create'], ['client', 'update'], ['billing', 'read']]);
    const withBilling = await makeRole(`${tag} billing importer`, [['client', 'read'], ['client', 'create'], ['client', 'update'], ['billing', 'read'], ['billing', 'update']]);
    const mk = async (username: string, roleId: string) => {
      const id = await createUser(db, tenant, { user_type: 'internal', username: `${label}.${username}.${randomUUID().slice(0, 6)}` });
      await grantRole(id, roleId);
      return db('users').where({ tenant, user_id: id }).first();
    };
    const seed = async (name: string) => {
      const id = await createClient(db, tenant, `${tag} ${name}`, { credit_limit: 100 });
      await db('clients').where({ tenant, client_id: id }).update({ billing_email: 'old@imp.example', auto_invoice: false, notes: 'old', tax_id_number: 'OLD' });
      return { id, name: `${tag} ${name}` };
    };
    return { importer: await mk('plain', noBilling), billingImporter: await mk('billing', withBilling), a: await seed('A'), b: await seed('B') };
  };
  const row = (id: string) => db('clients').where({ tenant, client_id: id }).first();

  it('records import refuses a billing row without billing:update, still imports the other row, and allows it with', async () => {
    useDirectDatabaseEndpoint();
    const f = await importFixture('records');
    const beforeA = await row(f.a.id);
    const run = (user: any, rows: Array<Record<string, unknown>>) => {
      captureJobs();
      return runImport(db, { tenant, userId: user.user_id, recordType: 'clients', rows, updateExisting: true });
    };

    const result = await run(f.importer, [
      { client_name: f.a.name, payment_terms: 'net_14', notes: 'not stored' },
      { client_name: f.b.name, notes: 'imported note' },
    ]);
    expect(result.rows.map((entry) => entry.outcome)).toEqual(['failed', 'updated']);
    expect(await row(f.a.id)).toEqual(beforeA);
    expect((await row(f.b.id)).notes).toBe('imported note');

    const ok = await run(f.billingImporter, [{ client_name: f.a.name, payment_terms: 'net_14' }]);
    expect(ok.rows.map((entry) => entry.outcome)).toEqual(['updated']);
    expect((await row(f.a.id)).payment_terms).toBe('net_14');
  }, 180_000);

  it('Xero CSV import refuses a billing_email change without billing:update, still updates the later row, and allows it with', async () => {
    const { XeroCsvClientSyncService } = await import('../../../../packages/integrations/src/services/xeroCsvClientSyncService');
    const { runWithTenant } = await import('@alga-psa/db');
    const f = await importFixture('xero');
    const beforeA = await row(f.a.id);
    const service = new XeroCsvClientSyncService();
    const run = (csv: string, user: any) =>
      runWithTenant(tenant, () => service.importClients(csv, { matchBy: 'name', updateExistingClients: true, createNewClients: false }, user.user_id));
    const header = '*ContactName,EmailAddress,TaxNumber';

    // The refused row comes first; the good row after it must still commit in the shared transaction.
    const result = await run(`${header}\n"${f.a.name}",new@imp.example,\n"${f.b.name}",,NEWTAX\n`, f.importer);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].contactName).toBe(f.a.name);
    expect(result.errors[0].error).toMatch(/billing/i);
    expect(result.updated).toBe(1);
    expect(await row(f.a.id)).toEqual(beforeA);
    expect((await row(f.b.id)).tax_id_number).toBe('NEWTAX');

    const ok = await run(`${header}\n"${f.a.name}",new@imp.example,\n`, f.billingImporter);
    expect(ok.errors).toEqual([]);
    expect(ok.updated).toBe(1);
    expect((await row(f.a.id)).billing_email).toBe('new@imp.example');
  });

  // Fresh client per case, with every billing value these cases look at.
  const billedClient = async (label: string) => {
    const name = `${label} ${randomUUID().slice(0, 6)}`;
    const id = await createClient(db, tenant, name, { payment_terms: 'net_30', credit_limit: 500 });
    const contactId = randomUUID();
    await db('contacts').insert({ tenant, contact_name_id: contactId, client_id: id, full_name: 'Billing Contact', email: `bc-${contactId.slice(0, 8)}@bw.example` });
    await db('clients').where({ tenant, client_id: id }).update({ billing_contact_id: contactId, billing_email: 'kept@bw.example', notes: 'old' });
    return { id, name, contactId };
  };
  const seedTemplate = async () => {
    const id = randomUUID();
    await db('invoice_templates').insert({ tenant, template_id: id, name: `T ${id.slice(0, 6)}`, version: 1, templateAst: {} });
    return id;
  };
  const makeBillingOnlyEditor = async () => {
    const suffix = randomUUID().slice(0, 8);
    const role = await makeRole(`Billing only ${suffix}`, [['client', 'read'], ['billing', 'read'], ['billing', 'update']]);
    const userId = await createUser(db, tenant, { user_type: 'internal', username: `bw.only.${suffix}` });
    await grantRole(userId, role);
    return db('users').where({ tenant, user_id: userId }).first();
  };
  const copyList = (id: string) => db(INVOICE_COPY_RECIPIENTS_TABLE)
    .where({ tenant, client_id: id }).orderBy('email').select('email', 'billing_profile_id');
  // A client portal Admin of the given client: its portal role grants billing:update in the portal.
  const portalAdmin = async (ofClient: { contactId: string }) => {
    const id = await createUser(db, tenant, { user_type: 'client', username: `portal.${randomUUID().slice(0, 6)}`, contact_id: ofClient.contactId });
    const role = await db('roles').where({ tenant, role_name: 'Admin', client: true }).first('role_id');
    await grantRole(id, role.role_id);
    const user = await db('users').where({ tenant, user_id: id }).first();
    const { hasPermission } = await import('@alga-psa/auth/rbac');
    expect(await hasPermission(user, 'billing', 'update', db)).toBe(true);
    return user;
  };

  it('keeps the billing contact and email when a billing user saves only an unrelated field', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('omitted');
    actor.user = billingEditor;
    const saved: any = await updateClient(c.id, { notes: 'only notes' } as any);
    expect(saved?.client_id, JSON.stringify(saved)).toBe(c.id);
    expect(await row(c.id)).toMatchObject({ notes: 'only notes', billing_contact_id: c.contactId, billing_email: 'kept@bw.example' });
    // Clearing is still possible, by saying so.
    await updateClient(c.id, { billing_contact_id: '', billing_email: null } as any);
    expect(await row(c.id)).toMatchObject({ billing_contact_id: null, billing_email: null });
  });

  it('refuses the template and schedule actions to a client portal Admin holding the portal grant', async () => {
    const { setClientTemplateAsync, updateClientBillingScheduleAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const c = await billedClient('portal');
    const before = await row(c.id);
    actor.user = await portalAdmin(c);
    await expect(setClientTemplateAsync(c.id, await seedTemplate())).resolves.toEqual(billingUpdateDenied);
    await expect(updateClientBillingScheduleAsync({ clientId: c.id, billingCycle: 'quarterly', anchor: { dayOfMonth: 1, monthOfYear: 1 } }))
      .resolves.toEqual(billingUpdateDenied);
    expect(await row(c.id)).toEqual(before);
  });

  it('refuses every billing profile write without billing:update, and allows each with it', async () => {
    const actions = await import('../../../../packages/clients/src/actions/clientBillingProfileActions');
    const c = await billedClient('profiles');
    const profiles = () => db('client_billing_profiles').where({ tenant, client_id: c.id }).orderBy('billing_profile_id');
    actor.user = billingEditor;
    const north: any = await actions.createClientBillingProfile({ clientId: c.id, name: 'North' });
    const archived: any = await actions.createClientBillingProfile({ clientId: c.id, name: 'Old' });
    await actions.archiveClientBillingProfile({ clientId: c.id, billingProfileId: archived.billing_profile_id });

    const target = { clientId: c.id, billingProfileId: north.billing_profile_id };
    const old = { clientId: c.id, billingProfileId: archived.billing_profile_id };
    const writes: Array<[string, () => Promise<any>]> = [
      ['create', () => actions.createClientBillingProfile({ clientId: c.id, name: 'South' })],
      ['rename', () => actions.renameClientBillingProfile({ ...target, name: 'Renamed' })],
      ['settings', () => actions.updateClientBillingProfileSettings({ ...target, settings: { po_number: 'PO-9' } })],
      ['restore', () => actions.unarchiveClientBillingProfile(old)],
      ['delete', () => actions.deleteClientBillingProfile(old)],
      ['archive', () => actions.archiveClientBillingProfile(target)],
      ['set default', () => actions.setDefaultClientBillingProfile(target)],
    ];

    const before = await profiles();
    actor.user = editor;
    for (const [name, write] of writes) expect(isRefused(await write()), name).toBe(true);
    expect(await profiles()).toEqual(before);
    // The preview stores nothing and keeps asking for client:update only.
    const preview: any = await actions.previewClientBillingProfileCadenceChange({ ...target, settings: { billing_cycle: 'quarterly' } });
    expect(preview?.permissionError).toBeUndefined();

    actor.user = billingEditor;
    // Delete last among the archived profile's cases; set default last, as a default cannot be archived.
    for (const name of ['create', 'rename', 'settings', 'restore', 'archive', 'restore-target', 'delete', 'set default']) {
      const write = name === 'restore-target'
        ? () => actions.unarchiveClientBillingProfile(target)
        : writes.find(([key]) => key === name)![1];
      const result: any = await write();
      expect(result?.permissionError ?? result?.actionError, name).toBeUndefined();
    }
    const after = await profiles();
    expect(after.map((profile: any) => profile.name).sort()).toContain('South');
    expect(after.find((profile: any) => profile.billing_profile_id === north.billing_profile_id))
      .toMatchObject({ name: 'Renamed', po_number: 'PO-9', is_default: true });
    expect(after.some((profile: any) => profile.billing_profile_id === archived.billing_profile_id)).toBe(false);
  });

  it('refuses the client and profile copy-recipient lists without billing:update', async () => {
    const { saveInvoiceCopyRecipients } = await import('../../../../packages/clients/src/actions/invoiceCopyRecipientActions');
    const { createClientBillingProfile } = await import('../../../../packages/clients/src/actions/clientBillingProfileActions');
    const c = await billedClient('copies');
    actor.user = billingEditor;
    const profile: any = await createClientBillingProfile({ clientId: c.id, name: 'North' });
    const lists = [
      { clientId: c.id, recipients: [{ email: 'client-list@bw.example' }] },
      { clientId: c.id, billingProfileId: profile.billing_profile_id, recipients: [{ email: 'profile-list@bw.example' }] },
    ];
    actor.user = editor;
    for (const list of lists) expect(isRefused(await saveInvoiceCopyRecipients(list))).toBe(true);
    expect(await copyList(c.id)).toEqual([]);
    actor.user = billingEditor;
    for (const list of lists) await saveInvoiceCopyRecipients(list);
    expect((await copyList(c.id)).map((entry: any) => entry.email)).toEqual(['client-list@bw.example', 'profile-list@bw.example']);
  });

  it('stores the client, template and copy recipients together or not at all', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('combined');
    const templateId = await seedTemplate();
    const before = await row(c.id);
    const change = { invoice_template_id: templateId, notes: 'combined' } as any;
    const good = { invoiceCopyRecipients: [{ email: 'copy@bw.example' }] };
    const unchanged = async () => {
      expect(await row(c.id)).toEqual(before);
      expect(await copyList(c.id)).toEqual([]);
    };

    actor.user = billingEditor;
    const badRecipient: any = await updateClient(c.id, change, { invoiceCopyRecipients: [{ email: 'not-an-address' }] });
    expect(badRecipient.actionError, JSON.stringify(badRecipient)).toBeTruthy();
    await unchanged();

    const badField: any = await updateClient(c.id, { ...change, payment_terms: 'no-such-term' }, good);
    expect(badField.client_id, JSON.stringify(badField)).toBeUndefined();
    await unchanged();

    // The list needs billing:update even when no billing column changes, and portal users cannot send it.
    actor.user = editor;
    expect(isRefused(await updateClient(c.id, { notes: 'combined' } as any, good))).toBe(true);
    expect(isRefused(await updateClient(c.id, {}, { invoiceCopyRecipients: [] }))).toBe(true);
    actor.user = await portalAdmin(c);
    expect(isRefused(await updateClient(c.id, {}, good))).toBe(true);
    await unchanged();

    actor.user = billingEditor;
    const saved: any = await updateClient(c.id, change, good);
    expect(saved?.client_id, JSON.stringify(saved)).toBe(c.id);
    expect(await row(c.id)).toMatchObject({ invoice_template_id: templateId, notes: 'combined' });
    expect((await copyList(c.id)).map((entry: any) => entry.email)).toEqual(['copy@bw.example']);
  });

  it('commits the Billing tab in one transaction for a billing-only editor', async () => {
    const { saveClientBillingConfiguration } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('billing-tab');
    const first = await seedTemplate();
    const next = await seedTemplate();
    actor.user = await makeBillingOnlyEditor();
    await expect(saveClientBillingConfiguration(c.id, { invoice_template_id: first })).resolves.toEqual({ invoice_template_id: first });

    const initialCopies = { invoiceCopyRecipients: [{ email: 'old@bw.example' }] };
    await expect(saveClientBillingConfiguration(c.id, {}, initialCopies)).resolves.toEqual({});
    const before = await row(c.id);
    const copiesBefore = await copyList(c.id);
    const patch = { billing_email: 'new@bw.example', invoice_template_id: next };
    const validCopies = { invoiceCopyRecipients: [{ email: 'new-copy@bw.example' }] };
    const foreignTenant = await createTenant(db, `Foreign ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    const foreignTemplate = randomUUID();
    await db('invoice_templates').insert({ tenant: foreignTenant, template_id: foreignTemplate, name: 'Foreign', version: 1, templateAst: {} });

    for (const fail of [
      () => saveClientBillingConfiguration(c.id, { ...patch, payment_terms: 'no-such-term' }, validCopies),
      () => saveClientBillingConfiguration(c.id, { ...patch, billing_contact_id: 'invalid-uuid' }, validCopies),
      () => saveClientBillingConfiguration(c.id, patch, { invoiceCopyRecipients: [{ email: 'invalid' }] }),
      () => saveClientBillingConfiguration(c.id, { ...patch, invoice_template_id: randomUUID() }, validCopies),
      () => saveClientBillingConfiguration(c.id, { ...patch, invoice_template_id: foreignTemplate }, validCopies),
    ]) {
      await expect(fail()).resolves.toHaveProperty('actionError');
      expect(await row(c.id)).toEqual(before);
      expect(await copyList(c.id)).toEqual(copiesBefore);
    }

    const scopedEditor = actor.user;
    actor.user = editor;
    await expect(saveClientBillingConfiguration(c.id, patch, validCopies)).resolves.toHaveProperty('permissionError');
    expect(await row(c.id)).toEqual(before);
    expect(await copyList(c.id)).toEqual(copiesBefore);

    actor.user = scopedEditor;
    await expect(saveClientBillingConfiguration(c.id, patch, validCopies)).resolves.toEqual(patch);
    expect(await row(c.id)).toMatchObject(patch);
    expect(await copyList(c.id)).toEqual([{ email: 'new-copy@bw.example', billing_profile_id: null }]);

    await expect(saveClientBillingConfiguration(c.id, { billing_email: 'only-field@bw.example' }))
      .resolves.toEqual({ billing_email: 'only-field@bw.example' });
    expect(await row(c.id)).toMatchObject({ billing_email: 'only-field@bw.example', invoice_template_id: next });
    expect(await copyList(c.id)).toEqual([{ email: 'new-copy@bw.example', billing_profile_id: null }]);
    await expect(saveClientBillingConfiguration(c.id, { invoice_template_id: first })).resolves.toEqual({ invoice_template_id: first });
    await expect(saveClientBillingConfiguration(c.id, { invoice_template_id: null })).resolves.toEqual({ invoice_template_id: null });
    expect(await row(c.id)).toMatchObject({ invoice_template_id: null });
  });

  it('requires the field-specific grants for a Billing tab save and rolls back mixed changes', async () => {
    const { saveClientBillingConfiguration } = await import('../../../../packages/clients/src/actions/clientActions');
    const c = await billedClient('billing-field-grants');
    const billingOnly = await makeBillingOnlyEditor();
    const templateId = await seedTemplate();
    const region = 'FOLLOWUP';
    await db('tax_regions').insert({ tenant, region_code: region, region_name: 'Billing follow-up' });
    const clientFields = { region_code: region, default_currency_code: 'EUR' };
    const billingFields = { billing_email: 'new@bw.example', invoice_template_id: templateId };
    const copies = { invoiceCopyRecipients: [{ email: 'copy@bw.example' }] };
    const mixed = { ...clientFields, ...billingFields };

    const before = await row(c.id);
    for (const user of [editor, billingOnly]) {
      actor.user = user;
      await expect(saveClientBillingConfiguration(c.id, mixed, copies)).resolves.toHaveProperty('permissionError');
      expect(await row(c.id)).toEqual(before);
      expect(await copyList(c.id)).toEqual([]);
    }
    for (const field of ['region_code', 'default_currency_code'] as const) {
      await expect(saveClientBillingConfiguration(c.id, { [field]: clientFields[field] }))
        .resolves.toHaveProperty('permissionError');
      expect(await row(c.id)).toEqual(before);
    }

    actor.user = editor;
    await expect(saveClientBillingConfiguration(c.id, clientFields)).resolves.toEqual(clientFields);
    expect(await row(c.id)).toMatchObject(clientFields);
    const afterClientEdit = await row(c.id);

    actor.user = billingEditor;
    const finalPatch = { ...billingFields, region_code: null, default_currency_code: 'GBP' };
    await expect(saveClientBillingConfiguration(c.id, finalPatch, {
      invoiceCopyRecipients: [{ email: 'invalid' }],
    })).resolves.toHaveProperty('actionError');
    expect(await row(c.id)).toEqual(afterClientEdit);
    expect(await copyList(c.id)).toEqual([]);

    await expect(saveClientBillingConfiguration(c.id, finalPatch, copies)).resolves.toEqual(finalPatch);
    expect(await row(c.id)).toMatchObject(finalPatch);
    expect(await copyList(c.id)).toEqual([{ email: 'copy@bw.example', billing_profile_id: null }]);
  });

  it('workflow clients.update needs billing:update from the publisher only when a billing value changes', async () => {
    const { registerClientActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/clients');
    const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
    registerClientActions();
    const action = getActionRegistryV2().get('clients.update', 1)!;

    // The run acts as the publisher of the version it executes.
    const runPublishedBy = async (publisher: any) => {
      const workflowId = randomUUID();
      const runId = randomUUID();
      await db('workflow_definitions').insert({ tenant, workflow_id: workflowId, name: 'Edit client', payload_schema_ref: 'payload.Empty.v1', draft_definition: {} });
      await db('workflow_definition_versions').insert({ tenant, workflow_id: workflowId, version: 1, definition_json: {}, published_by: publisher.user_id });
      await db('workflow_runs').insert({ tenant, run_id: runId, workflow_id: workflowId, workflow_version: 1, status: 'RUNNING' });
      return (clientIdToEdit: string, patch: Record<string, unknown>) => action.handler(
        action.inputSchema.parse({ client_id: clientIdToEdit, patch }) as any,
        { runId, tenantId: tenant, knex: db, stepPath: 'steps.edit', idempotencyKey: randomUUID(), attempt: 1, env: {}, nowIso: () => new Date().toISOString() } as any,
      );
    };

    const c = await billedClient('workflow');
    const before = await row(c.id);
    const asEditor = await runPublishedBy(editor);
    await expect(asEditor(c.id, { payment_terms: 'net_15' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('billing:update') });
    await expect(asEditor(c.id, { email: 'other@bw.example' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('billing:update') });
    expect(await row(c.id)).toEqual(before);

    await asEditor(c.id, { payment_terms: 'net_30', email: 'kept@bw.example', notes: 'automated' });
    expect(await row(c.id)).toMatchObject({ notes: 'automated', payment_terms: 'net_30', billing_email: 'kept@bw.example' });

    const asBillingEditor = await runPublishedBy(billingEditor);
    await asBillingEditor(c.id, { payment_terms: 'net_15', email: 'other@bw.example' });
    expect(await row(c.id)).toMatchObject({ payment_terms: 'net_15', billing_email: 'other@bw.example' });
  });
});
