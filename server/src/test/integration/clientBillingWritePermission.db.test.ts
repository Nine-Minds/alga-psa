/**
 * Saving a client's billing columns requires billing:update, on real Postgres.
 *
 * A subject holding client:update but not billing:update can edit a client but is refused when a
 * billing column would actually change. Values equal to the stored ones are grandfathered, so a
 * full-record round-trip still saves. A create without billing:update succeeds with the default
 * billing settings and reports what was not saved. Authentication is the only substitution
 * (`withAuth`, and the API key lookup for the route case).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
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
  const wrap = (handler: any) => (...args: any[]) =>
    runWithTenant(actor.user.tenant, () => handler(actor.user, { tenant: actor.user.tenant }, ...args));
  return { ...real, withAuth: wrap, withOptionalAuth: wrap,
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

vi.mock('../../lib/api/rateLimit/enforce', async importOriginal => ({
  ...(await importOriginal<any>()),
  enforceApiRateLimit: async () => undefined,
}));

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

  it('checks billing permission at the Quick View save boundary and preserves omitted values', async () => {
    const { updateProjectClientQuickView } = await import('@alga-psa/projects/actions/projectActions');
    const before = await stored();
    actor.user = editor;
    expect(isRefused(await updateProjectClientQuickView(clientId, {
      client_name: 'Refused Quick View rename', billing_email: 'denied@bw.example',
    }))).toBe(true);
    expect(await stored()).toEqual(before);

    const renamed = await updateProjectClientQuickView(clientId, { client_name: 'Quick View rename' });
    expect(renamed).toMatchObject({ client_id: clientId, client_name: 'Quick View rename' });
    expect(renamed).not.toMatchObject({ billing_email: before.billing_email });
    expect(await stored()).toMatchObject({ client_name: 'Quick View rename', billing_email: before.billing_email });

    actor.user = billingEditor;
    const changed = await updateProjectClientQuickView(clientId, { billing_email: 'quick-view@bw.example' });
    expect(changed).toMatchObject({ client_id: clientId, billing_email: 'quick-view@bw.example' });
    expect(await stored()).toMatchObject({ billing_email: 'quick-view@bw.example', payment_terms: before.payment_terms });
    await updateProjectClientQuickView(clientId, { billing_email: before.billing_email });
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

  it('setClientTemplateAsync refuses an invoice template change without billing:update and allows it with', async () => {
    const { setClientTemplateAsync } = await import('../../../../packages/clients/src/lib/billingHelpers');
    const before = await stored();
    actor.user = editor;
    await expect(setClientTemplateAsync(clientId, randomUUID())).resolves.toMatchObject({ permissionError: expect.stringMatching(/billing/i) });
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
    await expect(updateClientBillingScheduleAsync(change)).resolves.toMatchObject({ permissionError: expect.stringMatching(/billing/i) });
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
    await expect(setClientTemplateAsync(c.id, await seedTemplate())).resolves.toMatchObject({ permissionError: expect.stringMatching(/billing/i) });
    await expect(updateClientBillingScheduleAsync({ clientId: c.id, billingCycle: 'quarterly', anchor: { dayOfMonth: 1, monthOfYear: 1 } }))
      .resolves.toMatchObject({ permissionError: expect.stringMatching(/billing/i) });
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

  const foreignTemplate = async () => {
    const other = await createTenant(db, `BW other ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    const id = randomUUID();
    await db('invoice_templates').insert({ tenant: other, template_id: id, name: 'Foreign', version: 1, templateAst: {} });
    return id;
  };
  const standardTemplate = async () => (await db('standard_invoice_templates').first('template_id')).template_id as string;
  const restClients = async (as: any = billingEditor) => {
    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { runWithTenant } = await import('@alga-psa/db');
    const inner = new ClientService();
    vi.spyOn(inner as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const context = { tenant, userId: as.user_id, user: as, viaPrincipalUserId: null } as any;
    return {
      create: (data: any) => runWithTenant(tenant, () => inner.create(data, context)),
      update: (id: string, data: any) => runWithTenant(tenant, () => inner.update(id, data, context)),
    };
  };

  it('updateClient and REST update store only a layout the tenant can use, and keep an unchanged value', async () => {
    const { updateClient } = await import('../../../../packages/clients/src/actions/clientActions');
    const rest = await restClients();
    const c = await billedClient('layout');
    const standard = await standardTemplate();
    actor.user = billingEditor;
    const before = await row(c.id);
    for (const id of [await foreignTemplate(), randomUUID()]) {
      expect(await updateClient(c.id, { invoice_template_id: id, notes: 'not stored' } as any))
        .toMatchObject({ messageKey: 'msp/invoicing:errors.template.notFoundRefresh' });
      await expect(rest.update(c.id, { invoice_template_id: id, notes: 'not stored' })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await row(c.id)).toEqual(before);

    const own = await seedTemplate();
    for (const save of [updateClient, rest.update]) {
      for (const id of [own, standard]) {
        await save(c.id, { invoice_template_id: id } as any);
        expect((await row(c.id)).invoice_template_id).toBe(id);
      }
    }
    await updateClient(c.id, { invoice_template_id: '' } as any);
    expect((await row(c.id)).invoice_template_id).toBeNull();

    const stale = randomUUID();
    await db('clients').where({ tenant, client_id: c.id }).update({ invoice_template_id: stale });
    await updateClient(c.id, { invoice_template_id: stale, notes: 'action round trip' } as any);
    expect(await row(c.id)).toMatchObject({ invoice_template_id: stale, notes: 'action round trip' });
    await rest.update(c.id, { invoice_template_id: stale, notes: 'rest round trip' });
    expect(await row(c.id)).toMatchObject({ invoice_template_id: stale, notes: 'rest round trip' });
  });

  // A fresh MSP user holding exactly these grants.
  const mspUser = async (grants: Array<[string, string]>) => {
    const tag = randomUUID().slice(0, 6);
    const id = await createUser(db, tenant, { user_type: 'internal', username: `creator.${tag}` });
    await grantRole(id, await makeRole(`BW Creator ${tag}`, grants));
    return db('users').where({ tenant, user_id: id }).first();
  };
  const creator = () => mspUser([['client', 'read'], ['client', 'create']]);
  const billingCreator = () => mspUser([['client', 'read'], ['client', 'create'], ['billing', 'update']]);
  const named = (name: string) => db('clients').where({ tenant, client_name: name });
  const freshName = (label: string) => `${label} ${randomUUID().slice(0, 6)}`;

  it('client create with an invoice layout requires billing:update', async () => {
    const { createClient: createClientAction } = await import('../../../../packages/clients/src/actions/clientActions');
    const user = await creator();
    const rest = await restClients(user);
    actor.user = user;

    const actionWarnings: string[][] = [];
    const restWarnings: string[][] = [];
    for (const id of [await seedTemplate(), await standardTemplate(), await foreignTemplate(), randomUUID()]) {
      const viaAction = freshName('Action refused');
      const actionResult: any = await createClientAction({ client_name: viaAction, invoice_template_id: id } as any);
      expect(actionResult, JSON.stringify(actionResult)).toMatchObject({
        success: true,
        warnings: [expect.stringContaining('invoice template')],
      });
      expect((await named(viaAction))[0].invoice_template_id).toBeNull();
      actionWarnings.push(actionResult.warnings);

      const viaRest = freshName('Rest refused');
      const restResult: any = await rest.create({ client_name: viaRest, invoice_template_id: id });
      expect(restResult.warnings).toEqual([expect.stringContaining('invoice_template_id')]);
      expect((await named(viaRest))[0].invoice_template_id).toBeNull();
      restWarnings.push(restResult.warnings);
    }
    // Own, standard, foreign and unknown ids all produce the same warning; no layout lookup ran.
    expect(new Set(actionWarnings.map((w) => JSON.stringify(w))).size).toBe(1);
    expect(new Set(restWarnings.map((w) => JSON.stringify(w))).size).toBe(1);

    for (const layout of [{}, { invoice_template_id: '' }, { invoice_template_id: null }]) {
      for (const [label, create] of [
        ['Action', (data: any) => createClientAction(data)],
        ['Rest', (data: any) => rest.create(data)],
      ] as const) {
        const name = freshName(`${label} plain`);
        const result: any = await create({ client_name: name, ...layout } as any);
        expect(result, `${label} ${JSON.stringify(layout)}`).not.toHaveProperty('warnings');
        expect((await named(name))[0], `${label} ${JSON.stringify(layout)}`).toMatchObject({ invoice_template_id: null });
      }
    }
  });

  it('client create with billing:update stores only a layout the tenant can use', async () => {
    const { createClient: createClientAction } = await import('../../../../packages/clients/src/actions/clientActions');
    const user = await billingCreator();
    const rest = await restClients(user);
    actor.user = user;

    const missing = freshName('Missing');
    for (const id of [await foreignTemplate(), randomUUID()]) {
      const result: any = await createClientAction({ client_name: missing, invoice_template_id: id } as any);
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('Invoice template not found') });
      await expect(rest.create({ client_name: missing, invoice_template_id: id })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await named(missing)).toEqual([]);

    for (const id of [await seedTemplate(), await standardTemplate()]) {
      const viaAction = freshName('Action');
      const viaRest = freshName('Rest');
      const actionResult = await createClientAction({ client_name: viaAction, invoice_template_id: id } as any);
      expect(actionResult).toMatchObject({ success: true });
      expect(actionResult).not.toHaveProperty('warnings');
      const restResult = await rest.create({ client_name: viaRest, invoice_template_id: id });
      expect(restResult).not.toHaveProperty('warnings');
      expect((await named(viaAction))[0].invoice_template_id).toBe(id);
      expect((await named(viaRest))[0].invoice_template_id).toBe(id);
    }
  });

  it('integration client create never stores an invoice layout or looks it up', async () => {
    const { createIntegrationClient } = await import('../../../../packages/integrations/src/actions/clientLookupActions');
    const layouts = [await seedTemplate(), await standardTemplate(), await foreignTemplate(), randomUUID()];

    // A client portal user holding client:create in the portal.
    const portal = await portalAdmin(await billedClient('integration'));
    const roleId = (await db('user_roles').where({ tenant, user_id: portal.user_id }).first('role_id')).role_id;
    const { hasPermission } = await import('@alga-psa/auth/rbac');
    if (!await hasPermission(portal, 'client', 'create', db)) {
      const permissionId = randomUUID();
      await db('permissions').insert({ tenant, permission_id: permissionId, resource: 'client', action: 'create', msp: false, client: true });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    expect(await hasPermission(portal, 'client', 'create', db)).toBe(true);

    for (const [label, user] of [
      ['creator', await creator()],
      ['portal', portal],
      ['billingCreator', await billingCreator()],
    ] as const) {
      actor.user = user;
      for (const id of layouts) {
        const name = freshName(`Integration ${label}`);
        expect(await createIntegrationClient({ client_name: name, invoice_template_id: id } as any), `${label} ${id}`)
          .toMatchObject({ success: true });
        expect((await named(name))[0].invoice_template_id, `${label} ${id}`).toBeNull();
      }
    }

    actor.user = await creator();
    const plain = freshName('Integration plain');
    expect(await createIntegrationClient({ client_name: plain })).toMatchObject({ success: true });
    expect((await named(plain))[0].invoice_template_id).toBeNull();
  });

  // A registered workflow action, run as the publisher of the version it executes.
  const runPublishedBy = async (publisher: any) => {
    const { registerClientActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/clients');
    const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
    if (!getActionRegistryV2().get('clients.update', 1)) registerClientActions();
    const workflowId = randomUUID();
    const runId = randomUUID();
    await db('workflow_definitions').insert({ tenant, workflow_id: workflowId, name: 'Edit client', payload_schema_ref: 'payload.Empty.v1', draft_definition: {} });
    await db('workflow_definition_versions').insert({ tenant, workflow_id: workflowId, version: 1, definition_json: {}, published_by: publisher.user_id });
    await db('workflow_runs').insert({ tenant, run_id: runId, workflow_id: workflowId, workflow_version: 1, status: 'RUNNING' });
    return (actionId: string, input: Record<string, unknown>) => {
      const action = getActionRegistryV2().get(actionId, 1)!;
      return action.handler(
        action.inputSchema.parse(input) as any,
        { runId, tenantId: tenant, knex: db, stepPath: 'steps.edit', idempotencyKey: randomUUID(), attempt: 1, env: {}, nowIso: () => new Date().toISOString() } as any,
      );
    };
  };

  it('workflow clients.update needs billing:update from the publisher only when a billing value changes', async () => {
    const edit = async (publisher: any) => {
      const run = await runPublishedBy(publisher);
      return (client_id: string, patch: Record<string, unknown>) => run('clients.update', { client_id, patch });
    };
    const c = await billedClient('workflow');
    const before = await row(c.id);
    const asEditor = await edit(editor);
    await expect(asEditor(c.id, { payment_terms: 'net_15' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('billing:update') });
    await expect(asEditor(c.id, { email: 'other@bw.example' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('billing:update') });
    expect(await row(c.id)).toEqual(before);

    await asEditor(c.id, { payment_terms: 'net_30', email: 'kept@bw.example', notes: 'automated' });
    expect(await row(c.id)).toMatchObject({ notes: 'automated', payment_terms: 'net_30', billing_email: 'kept@bw.example' });

    const asBillingEditor = await edit(billingEditor);
    await asBillingEditor(c.id, { payment_terms: 'net_15', email: 'other@bw.example' });
    expect(await row(c.id)).toMatchObject({ payment_terms: 'net_15', billing_email: 'other@bw.example' });
  });

  // Creates: own roles and users, so the cases do not depend on the ones above.
  const creatorFixture = async () => {
    const tag = randomUUID().slice(0, 6);
    const grants: Array<[string, string]> = [['client', 'read'], ['client', 'create']];
    const mk = async (kind: string, extra: Array<[string, string]>) => {
      const id = await createUser(db, tenant, { user_type: 'internal', username: `create.${kind}.${tag}` });
      await grantRole(id, await makeRole(`${kind} creator ${tag}`, [...grants, ...extra]));
      return db('users').where({ tenant, user_id: id }).first();
    };
    return { plain: await mk('plain', []), billing: await mk('billing', [['billing', 'read'], ['billing', 'update']]) };
  };

  const BILLING_STATE = [
    'payment_terms', 'billing_cycle', 'credit_limit', 'preferred_payment_method', 'auto_invoice',
    'invoice_delivery_method', 'invoice_template_id', 'billing_contact_id', 'billing_email',
  ] as const;
  const billingState = async (id: string) => {
    const stored = await row(id);
    return Object.fromEntries(BILLING_STATE.map((column) => [column, stored[column]]));
  };
  // What a client created with no billing input gets: the baseline for a refused create.
  const defaultBillingState = async () => {
    const id = await createClient(db, tenant, `baseline ${randomUUID().slice(0, 6)}`);
    return billingState(id);
  };
  const everyBillingValue = async () => {
    const c = await billedClient('source');
    return {
      payment_terms: 'net_15', billing_cycle: 'weekly', credit_limit: 1000, preferred_payment_method: 'check',
      auto_invoice: true, invoice_delivery_method: 'email', invoice_template_id: await seedTemplate(),
      billing_contact_id: c.contactId, billing_email: 'new@bw.example',
    };
  };
  const newName = (label: string) => `${label} ${randomUUID().slice(0, 8)}`;
  const appCreate = async (user: any, data: Record<string, unknown>): Promise<any> => {
    const { createClient: create } = await import('../../../../packages/clients/src/actions/clientActions');
    actor.user = user;
    return create({ client_name: newName('app'), client_type: 'company', ...data } as any);
  };

  it('createClient saves default billing settings without billing:update and names what was not saved', async () => {
    const { plain } = await creatorFixture();
    const values = await everyBillingValue();
    // A configured tax default, so the refused create can be seen to keep its tax settings.
    const taxRateId = randomUUID();
    await db('tax_regions').insert({ tenant, region_code: 'BW-TAX', region_name: 'BW tax', is_active: true }).onConflict().ignore();
    await db('tax_rates').insert({ tenant, tax_rate_id: taxRateId, region_code: 'BW-TAX', tax_percentage: 5, description: 'BW', start_date: '2020-01-01', is_active: true });

    const result = await appCreate(plain, values);

    expect(result.success, JSON.stringify(result)).toBe(true);
    const id = result.data.client_id;
    expect(await billingState(id)).toEqual(await defaultBillingState());
    expect(result.warnings).toHaveLength(1);
    for (const label of ['payment terms', 'billing cycle', 'credit limit', 'preferred payment method', 'automatic invoicing',
      'invoice delivery method', 'invoice template', 'billing contact', 'billing email']) {
      expect(result.warnings[0]).toContain(label);
    }
    expect(result.warnings[0]).not.toContain('new@bw.example');
    // The caller has no billing:read either.
    for (const column of BILLING_STATE) expect(result.data, column).not.toHaveProperty(column);
    expect(await db('client_billing_profiles').where({ tenant, client_id: id, is_default: true })).toHaveLength(1);
    expect(await db('client_tax_settings').where({ tenant, client_id: id })).toHaveLength(1);
  });

  it('createClient saves the billing values of a user with billing:update, without warnings', async () => {
    const { billing } = await creatorFixture();
    const values = await everyBillingValue();
    const result = await appCreate(billing, values);
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result).not.toHaveProperty('warnings');
    const stored = await billingState(result.data.client_id);
    expect({ ...stored, credit_limit: Number(stored.credit_limit) }).toEqual(values);
    expect(result.data.billing_email).toBe('new@bw.example');
  });

  it('createClient does not warn about defaults or empty values', async () => {
    const { plain } = await creatorFixture();
    for (const data of [
      { billing_cycle: 'monthly', auto_invoice: false },
      { payment_terms: null, credit_limit: null, billing_email: '', billing_contact_id: null, auto_invoice: null, invoice_template_id: undefined },
    ]) {
      const result = await appCreate(plain, data);
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result).not.toHaveProperty('warnings');
    }
  });

  it('createClient does not look up refused references', async () => {
    const { plain } = await creatorFixture();
    const result = await appCreate(plain, { payment_terms: 'no-such-term', billing_contact_id: randomUUID(), invoice_template_id: randomUUID() });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.warnings).toHaveLength(1);
  });

  it('createClient still needs client:create', async () => {
    const before = await db('clients').where({ tenant }).count('* as n').first();
    const result = await appCreate(editor, { payment_terms: 'net_15' });
    expect(result.success).toBeFalsy();
    expect(await db('clients').where({ tenant }).count('* as n').first()).toEqual(before);
  });

  const restCreate = async (user: any, body: Record<string, unknown>, viaPrincipalUserId: string | null = null): Promise<any> => {
    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { createClientSchema } = await import('../../lib/api/schemas/client');
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const data = createClientSchema.parse({ client_name: newName('rest'), billing_cycle: 'monthly', ...body });
    return runWithTenant(tenant, () => service.create(data as any, { tenant, userId: user.user_id, user, viaPrincipalUserId } as any));
  };

  it('REST create saves default billing settings without billing:update and names the refused columns', async () => {
    const { plain, billing } = await creatorFixture();
    const values = await everyBillingValue();

    const refused = await restCreate(plain, values);
    expect(await billingState(refused.client_id)).toEqual(await defaultBillingState());
    expect(refused.warnings).toHaveLength(1);
    for (const column of BILLING_STATE) expect(refused.warnings[0]).toContain(column);
    expect(refused.warnings[0]).not.toContain('new@bw.example');
    for (const column of BILLING_STATE) expect(refused, column).not.toHaveProperty(column);

    const saved = await restCreate(billing, values);
    expect(saved).not.toHaveProperty('warnings');
    const stored = await billingState(saved.client_id);
    expect({ ...stored, credit_limit: Number(stored.credit_limit) }).toEqual(values);

    // Only the required billing_cycle and the schema's auto_invoice default.
    expect(await restCreate(plain, {})).not.toHaveProperty('warnings');

    const zero = await restCreate(plain, { credit_limit: 0 });
    expect(zero.warnings[0]).toContain('credit_limit');
    expect((await row(zero.client_id)).credit_limit).toBeNull();
  });

  it('ClientService.create without a billing_cycle does not warn without billing:update', async () => {
    const { plain } = await creatorFixture();
    const { ClientService } = await import('../../lib/api/services/ClientService');
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });

    const created: any = await runWithTenant(tenant, () => service.create(
      { client_name: newName('service') }, { tenant, userId: plain.user_id, user: plain } as any));

    expect(created).not.toHaveProperty('warnings');
    expect(await row(created.client_id)).toMatchObject({ billing_cycle: 'monthly', auto_invoice: false });
  });

  it('REST create also requires billing:update of the delegating principal', async () => {
    const { plain, billing } = await creatorFixture();
    const result = await restCreate(billing, { payment_terms: 'net_15' }, plain.user_id);
    expect(result.warnings[0]).toContain('payment_terms');
    expect((await row(result.client_id)).payment_terms).toBeNull();
  });

  it('POST /api/v1/clients answers 201 with data.warnings', async () => {
    const { plain } = await creatorFixture();
    const { ApiKeyServiceForApi } = await import('../../lib/services/apiKeyServiceForApi');
    const { ApiClientController } = await import('../../lib/api/controllers/ApiClientController');
    const { NextRequest } = await import('next/server');
    const lookup = vi.spyOn(ApiKeyServiceForApi, 'validateApiKeyAnyTenant')
      .mockResolvedValue({ api_key_id: randomUUID(), tenant, user_id: plain.user_id } as any);
    try {
      const response = await new ApiClientController().create()(new NextRequest('http://localhost/api/v1/clients', {
        method: 'POST',
        headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: newName('route'), billing_cycle: 'monthly', payment_terms: 'net_15' }),
      }));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(201);
      expect(body.data.warnings).toEqual([expect.stringContaining('payment_terms')]);
      expect((await row(body.data.client_id)).payment_terms).toBeNull();
    } finally {
      lookup.mockRestore();
    }
  });

  it('createIntegrationClient writes only its declared fields', async () => {
    const { plain } = await creatorFixture();
    const { createIntegrationClient } = await import('../../../../packages/integrations/src/actions/clientLookupActions');
    actor.user = plain;
    const result: any = await createIntegrationClient({
      client_name: newName('integration'), url: 'https://integration.example', client_type: 'company',
      ...(await everyBillingValue()),
    } as any);
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await billingState(result.data.client_id)).toEqual(await defaultBillingState());
    expect((await row(result.data.client_id)).url).toBe('https://integration.example');
  });

  it('Xero CSV create saves billing_email only with billing:update, keeping it on the location either way', async () => {
    const { XeroCsvClientSyncService } = await import('../../../../packages/integrations/src/services/xeroCsvClientSyncService');
    const { runWithTenant } = await import('@alga-psa/db');
    const { plain, billing } = await creatorFixture();
    const importOne = async (user: any) => {
      const name = newName('xero create');
      const result = await runWithTenant(tenant, () => new XeroCsvClientSyncService().importClients(
        `*ContactName,EmailAddress\n"${name}",created@imp.example\n`,
        { matchBy: 'name', createNewClients: true }, user.user_id));
      expect(result.errors).toEqual([]);
      const client = await db('clients').where({ tenant, client_name: name }).first();
      const location = await db('client_locations').where({ tenant, client_id: client.client_id, is_default: true }).first();
      expect(location.email).toBe('created@imp.example');
      return { result, client, name };
    };

    const refused = await importOne(plain);
    expect(refused.client.billing_email).toBeNull();
    expect(refused.result.warnings).toEqual([expect.stringContaining('billing_email')]);
    expect(refused.result.warnings![0]).toContain(refused.name);
    expect(refused.result.warnings![0]).not.toContain('created@imp.example');

    // Re-importing the plain-created client by email matches its default location email,
    // updates non-billing fields, and leaves billing_email null without billing:update.
    const reimportCsv = `*ContactName,EmailAddress,TaxNumber\n"${refused.name}",created@imp.example,UPDATED-TAX\n`;
    const reimport = await runWithTenant(tenant, () => new XeroCsvClientSyncService().importClients(
      reimportCsv,
      { matchBy: 'email', createNewClients: true, updateExistingClients: true },
      plain.user_id,
    ));
    expect(reimport.errors).toEqual([]);
    expect(reimport.updated).toBe(1);
    expect(reimport.created).toBe(0);
    const afterReimport = await db('clients').where({ tenant, client_id: refused.client.client_id }).first();
    expect(afterReimport.billing_email).toBeNull();
    expect(afterReimport.tax_id_number).toBe('UPDATED-TAX');

    const saved = await importOne(billing);
    expect(saved.client.billing_email).toBe('created@imp.example');
    expect(saved.result).not.toHaveProperty('warnings');
  });

  it('workflow clients.create and clients.duplicate succeed with default billing settings without billing:update', async () => {
    const { plain, billing } = await creatorFixture();
    const asPlain = await runPublishedBy(plain);
    const asBilling = await runPublishedBy(billing);

    const input = () => ({ client_name: newName('workflow'), email: 'wf@bw.example', payment_terms: 'net_15' });
    const refused: any = await asPlain('clients.create', input());
    expect(refused.warnings).toEqual([expect.stringMatching(/payment_terms.*billing_email|billing_email.*payment_terms/)]);
    expect(refused.warnings[0]).not.toContain('wf@bw.example');
    expect(await billingState(refused.client.client_id)).toEqual(await defaultBillingState());
    const saved: any = await asBilling('clients.create', input());
    expect(saved).not.toHaveProperty('warnings');
    expect(await row(saved.client.client_id)).toMatchObject({ billing_email: 'wf@bw.example', payment_terms: 'net_15' });
    expect(await asPlain('clients.create', { client_name: newName('workflow') })).not.toHaveProperty('warnings');

    const source = await billedClient('duplicate source');
    await db('clients').where({ tenant, client_id: source.id })
      .update({ billing_cycle: 'weekly', auto_invoice: true, preferred_payment_method: 'check', invoice_delivery_method: 'email' });
    const duplicate = () => ({ source_client_id: source.id, client_name: newName('duplicate') });
    const copy: any = await asPlain('clients.duplicate', duplicate());
    expect(await billingState(copy.duplicate_client.client_id)).toEqual(await defaultBillingState());
    expect(copy.warnings).toHaveLength(1);
    // The source's settings are not the publisher's input, so none is named.
    expect(copy.warnings[0]).not.toMatch(/payment_terms|billing_cycle|billing_email|auto_invoice|payment_method|delivery_method/);
    const fullCopy: any = await asBilling('clients.duplicate', duplicate());
    expect(fullCopy).not.toHaveProperty('warnings');
    expect(await row(fullCopy.duplicate_client.client_id)).toMatchObject({
      payment_terms: 'net_30', billing_cycle: 'weekly', auto_invoice: true, billing_email: 'kept@bw.example',
    });

    // A source holding only the defaults copies silently.
    const bare = await createClient(db, tenant, newName('bare source'));
    expect(await asPlain('clients.duplicate', { source_client_id: bare, client_name: newName('duplicate') }))
      .not.toHaveProperty('warnings');
  });
});
