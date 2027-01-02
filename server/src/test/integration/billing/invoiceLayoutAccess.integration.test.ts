/**
 * Invoice layout settings follow the MSP billing access rules, on real Postgres with real
 * permission rows, and portal users keep seeing their own invoices in the right layout.
 * Substituted: the session wrapper, Chromium and file storage.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { runWithTenant } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { describeWithDb } from '../../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const session = vi.hoisted(() => ({ user: null as any, tenant: '' }));
const dbRef = vi.hoisted(() => ({ db: null as any }));
const printed = vi.hoisted(() => ({ html: [] as string[], files: new Map<string, Buffer>() }));

vi.mock('@alga-psa/core/secrets', async importOriginal => ({
  ...(await importOriginal<any>()),
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
}));
vi.mock('@alga-psa/db', async importOriginal => {
  const real = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...real, getConnection: async () => dbRef.db, getAdminConnection: async () => dbRef.db,
    createTenantKnex: async (tenant?: string) => ({ knex: dbRef.db, tenant: tenant ?? session.tenant }) };
});
vi.mock('@alga-psa/auth', async importOriginal => {
  const real = await importOriginal<typeof import('@alga-psa/auth')>();
  const { runWithTenant } = await import('@alga-psa/db');
  return { ...real, withAuth: (handler: any) => (...args: any[]) =>
    runWithTenant(session.tenant, () => handler(session.user, { tenant: session.tenant }, ...args)),
  getSession: async () => ({ user: { id: session.user.user_id, tenant: session.tenant, user_type: session.user.user_type } }),
  getApiKeyUserOverride: () => null };
});
vi.mock('@alga-psa/user-composition/actions', async importOriginal => ({
  ...(await importOriginal<any>()),
  getCurrentUser: async () => session.user,
}));
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('../../../../../packages/billing/src/services/browserPoolService', () => ({
  browserPoolService: {
    getBrowser: async () => ({
      createBrowserContext: async () => ({
        close: async () => undefined,
        newPage: async () => ({
          setJavaScriptEnabled: async () => undefined,
          setRequestInterception: async () => undefined,
          on: () => undefined,
          setContent: async (html: string) => { printed.html.push(html); },
          evaluate: async () => [],
          pdf: async () => Buffer.from('%PDF-1.7 layout test'),
          close: async () => undefined,
        }),
      }),
    }),
    releaseBrowser: async () => undefined,
  },
}));
vi.mock('../../../../../packages/storage/src/StorageProviderFactory', async importOriginal => ({
  ...(await importOriginal<any>()),
  StorageProviderFactory: {
    createProvider: async () => ({
      upload: async (bytes: Buffer, storagePath: string) => { printed.files.set(storagePath, bytes); return { path: storagePath }; },
      download: async (storagePath: string) => printed.files.get(storagePath),
      delete: async (storagePath: string) => { printed.files.delete(storagePath); },
    }),
  },
}));

const require = createRequire(import.meta.url);
const permissionsDir = path.resolve(__dirname, '../../../../migrations/utils/permissions');
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const { getDefaultRoles } = require(path.join(permissionsDir, 'roleGrants.cjs'));

const layoutAst = (marker: string) => ({
  kind: 'invoice-template-ast',
  version: 1,
  layout: { id: 'root', type: 'document', children: [{ id: 'marker', type: 'text', content: { type: 'literal', value: marker } }] },
});

const describeDb = await describeWithDb();

describeDb('invoice layout access', { shuffle: false }, () => {
  let db: Knex;
  let tenant: string;
  let otherTenant: string;
  let clientId: string;
  let otherClientId: string;
  let standard: { template_id: string; standard_invoice_template_code: string };
  const layouts = { alpha: randomUUID(), beta: randomUUID(), foreign: randomUUID() };
  const actors: Record<string, any> = {};

  const table = (name: string) => db(name).where({ tenant });

  const actor = async (name: string, userType: 'client' | 'internal', grants: Array<[string, string]>, options: { tenant?: string; contactId?: string } = {}) => {
    const inTenant = options.tenant ?? tenant;
    const portal = userType === 'client';
    const userId = await createUser(db, inTenant, { user_type: userType, username: `layout.${name}.${randomUUID().slice(0, 6)}`, contact_id: options.contactId });
    const roleId = randomUUID();
    await db('roles').insert({ tenant: inTenant, role_id: roleId, role_name: `Layout ${name}`, description: name, msp: !portal, client: portal });
    for (const [resource, action] of grants) {
      const key = { tenant: inTenant, resource, action, msp: !portal, client: portal };
      // Some grants have no portal permission in the catalog; create it so the user type is what refuses.
      const permission = await db('permissions').where(key).first('permission_id')
        ?? (await db('permissions').insert({ ...key, permission_id: randomUUID() }).returning('permission_id'))[0];
      await db('role_permissions').insert({ tenant: inTenant, role_id: roleId, permission_id: permission.permission_id });
    }
    await db('user_roles').insert({ tenant: inTenant, user_id: userId, role_id: roleId });
    return db('users').where({ tenant: inTenant, user_id: userId }).first();
  };

  const as = (name: string) => { session.user = actors[name]; };
  const templates = () => import('@alga-psa/billing/actions/invoiceTemplates');

  const snapshot = async () => ({
    templates: await table('invoice_templates').orderBy('template_id'),
    assignments: await table('invoice_template_assignments').orderBy('assignment_id'),
    sections: await table('template_sections').orderBy('section_id'),
    clients: await table('clients').orderBy('client_id').select('client_id', 'invoice_template_id'),
  });
  const defaultAssignment = () => table('invoice_template_assignments').where({ scope_type: 'tenant' }).whereNull('scope_id').first();
  const clientLayout = async (id = clientId) => (await table('clients').where({ client_id: id }).first()).invoice_template_id;

  const resetLayouts = async () => {
    await table('clients').update({ invoice_template_id: null });
    await table('invoice_template_assignments').del();
    await table('template_sections').del();
    await table('invoice_templates').del();
    await db('invoice_templates').insert([
      { tenant, template_id: layouts.alpha, name: 'Alpha', version: 1, is_default: true, templateAst: layoutAst('LAYOUT-ALPHA') },
      { tenant, template_id: layouts.beta, name: 'Beta', version: 1, is_default: false, templateAst: layoutAst('LAYOUT-BETA') },
    ]);
    await db('template_sections').insert({ tenant, section_id: randomUUID(), template_id: layouts.alpha, section_type: 'header', name: 'Header', grid_rows: 1, grid_columns: 1, order_number: 1 });
    await db('invoice_template_assignments').insert({ tenant, scope_type: 'tenant', scope_id: null, template_source: 'custom', invoice_template_id: layouts.alpha });
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    dbRef.db = db;
    tenant = await createTenant(db, `LA ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    otherTenant = await createTenant(db, `LA other ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    session.tenant = tenant;
    await db('roles').insert(getDefaultRoles('psa').filter((role: any) => !role.legacy).map((role: any) => ({
      tenant, role_id: randomUUID(), role_name: role.roleName, msp: role.msp, client: role.client,
    })));
    await syncPermissionCatalog(db, tenant, 'psa');

    clientId = await createClient(db, tenant, 'Layout client');
    otherClientId = await createClient(db, tenant, 'Other layout client');
    const contactId = randomUUID();
    await db('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Portal contact', email: `portal-${contactId.slice(0, 8)}@layout.example` });
    await db('invoice_templates').insert({ tenant: otherTenant, template_id: layouts.foreign, name: 'Foreign', version: 1, templateAst: layoutAst('LAYOUT-FOREIGN') });
    standard = await db('standard_invoice_templates').whereNot({ standard_invoice_template_code: 'standard-default' }).first('template_id', 'standard_invoice_template_code');

    const billing = (...list: string[]) => list.map((action) => ['billing', action] as [string, string]);
    actors.portal = await actor('portal', 'client', billing('read', 'create', 'update', 'delete'), { contactId });
    actors.ungranted = await actor('ungranted', 'internal', [['client', 'read']]);
    actors.reader = await actor('reader', 'internal', billing('read'));
    actors.editor = await actor('editor', 'internal', billing('read', 'update', 'delete'));
    actors.updater = await actor('updater', 'internal', billing('update'));
    actors.deleter = await actor('deleter', 'internal', billing('delete'));
    actors.scoped = await actor('scoped', 'internal', [['billing', 'read'], ['billing', 'update'], ['client', 'read'], ['client', 'update']]);
    actors.foreign = await actor('foreign', 'internal', billing('read', 'update', 'delete'), { tenant: otherTenant });

    const bundle = await createAuthorizationBundle(db, { tenant, name: 'one-client', actorUserId: actors.editor.user_id });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [clientId] }, actorUserId: actors.editor.user_id,
    });
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: actors.editor.user_id });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: actors.scoped.user_id, actorUserId: actors.editor.user_id });
  }, 240_000);

  beforeEach(async () => {
    await resetLayouts();
    printed.html.length = 0;
  });

  afterAll(async () => { await db?.destroy().catch(() => undefined); });

  const writes: Array<[string, () => Promise<any>]> = [
    ['set custom default', async () => (await templates()).setDefaultTemplate({ templateSource: 'custom', templateId: layouts.beta })],
    ['set standard default', async () => (await templates()).setDefaultTemplate({ templateSource: 'standard', standardTemplateCode: standard.standard_invoice_template_code })],
    ['set client layout', async () => (await templates()).setClientTemplate(clientId, layouts.beta)],
    ['save new', async () => (await templates()).saveInvoiceTemplate({ template_id: randomUUID(), name: 'Gamma', version: 1, templateAst: layoutAst('LAYOUT-GAMMA') } as any)],
    ['save existing', async () => (await templates()).saveInvoiceTemplate({ template_id: layouts.beta, name: 'Beta renamed', version: 2, templateAst: layoutAst('LAYOUT-BETA') } as any)],
    ['clone', async () => (await templates()).saveInvoiceTemplate({ template_id: layouts.alpha, name: 'Alpha copy', version: 1, isClone: true, templateAst: layoutAst('LAYOUT-ALPHA') } as any)],
    ['delete', async () => (await templates()).deleteInvoiceTemplate(layouts.alpha)],
  ];
  const refusal = (result: any): string => result?.permissionError ?? (result?.success === false ? result.error : '');

  it.each(['portal', 'ungranted', 'foreign'])('applies the MSP billing access rule to layout writes (%s user)', async (name) => {
    const before = await snapshot();
    as(name);
    for (const [label, write] of writes) {
      expect(refusal(await write()), label).toMatch(/Permission denied: billing (update|delete) required/);
      expect(await snapshot(), label).toEqual(before);
    }
  });

  it('lets an authorized MSP user make every layout write', async () => {
    as('editor');
    for (const [label, write] of writes) {
      await resetLayouts();
      const before = await snapshot();
      const result: any = await write();
      expect(result?.permissionError ?? result?.actionError ?? result?.error, label).toBeUndefined();
      expect(await snapshot(), label).not.toEqual(before);
    }
  });

  it('stores the chosen default for the tenant', async () => {
    const { setDefaultTemplate } = await templates();
    as('updater');
    await setDefaultTemplate({ templateSource: 'custom', templateId: layouts.beta });
    expect(await defaultAssignment()).toMatchObject({ template_source: 'custom', invoice_template_id: layouts.beta });
    await setDefaultTemplate({ templateSource: 'standard', standardTemplateCode: standard.standard_invoice_template_code });
    expect(await defaultAssignment()).toMatchObject({ template_source: 'standard', standard_invoice_template_code: standard.standard_invoice_template_code });
    expect(await table('invoice_templates').where({ is_default: true })).toEqual([]);
  });

  it('keeps a fallback default when a delete-only user deletes the default layout', async () => {
    const { deleteInvoiceTemplate } = await templates();
    as('deleter');
    const result = await deleteInvoiceTemplate(layouts.alpha);
    expect(result).toMatchObject({ success: true, deleted: true });
    expect(await defaultAssignment()).toMatchObject({ template_source: 'custom', invoice_template_id: layouts.beta });

    await deleteInvoiceTemplate(layouts.beta);
    expect(await defaultAssignment()).toMatchObject({ template_source: 'standard', standard_invoice_template_code: 'standard-default' });
  });

  it('applies client scope to the client layout', async () => {
    const { setClientTemplate } = await templates();
    const before = await snapshot();
    as('scoped');
    const outside: any = await setClientTemplate(otherClientId, layouts.beta);
    const unknown: any = await setClientTemplate(randomUUID(), layouts.beta);
    expect(outside).toMatchObject({ messageKey: 'msp/billing:errors.client.notFoundRefresh' });
    expect(outside).toEqual(unknown);
    expect(await snapshot()).toEqual(before);

    await expect(setClientTemplate(clientId, layouts.beta)).resolves.toBeUndefined();
    expect(await clientLayout()).toBe(layouts.beta);
  });

  it('applies client scope to the other client layout writes', async () => {
    const { updateClient } = await import('../../../../../packages/clients/src/actions/clientActions');
    const { setClientTemplateAsync } = await import('../../../../../packages/clients/src/lib/billingHelpers');
    const before = await snapshot();
    as('scoped');
    expect(await updateClient(otherClientId, { invoice_template_id: layouts.beta })).toMatchObject({ messageKey: 'msp/clients:errors.client.notFound' });
    await expect(setClientTemplateAsync(otherClientId, layouts.beta)).rejects.toThrow('Client not found');
    expect(await snapshot()).toEqual(before);

    await expect(setClientTemplateAsync(clientId, layouts.beta)).resolves.toBeUndefined();
    expect(await clientLayout()).toBe(layouts.beta);
  });

  it('assigns only a layout the tenant can use, and clears it', async () => {
    const { setClientTemplate } = await templates();
    as('editor');
    const before = await snapshot();
    for (const id of [layouts.foreign, randomUUID()]) {
      expect(await setClientTemplate(clientId, id)).toMatchObject({ messageKey: 'msp/invoicing:errors.template.notFoundRefresh' });
    }
    expect(await snapshot()).toEqual(before);

    for (const [sent, stored] of [[layouts.beta, layouts.beta], [standard.template_id, standard.template_id], [null, null], [layouts.beta, layouts.beta], ['', null]]) {
      await expect(setClientTemplate(clientId, sent)).resolves.toBeUndefined();
      expect(await clientLayout()).toBe(stored);
    }
  });

  const render = async (templateId: string | null, options?: any) =>
    (await templates()).renderTemplateOnServer(templateId, { invoiceNumber: 'LA-1', items: [] } as any, options);

  it.each(['portal', 'ungranted', 'foreign'])('applies the MSP billing access rule to layout reads (%s user)', async (name) => {
    const { getInvoiceTemplate, getInvoiceTemplates, getClientInvoiceTemplate } = await templates();
    as(name);
    for (const read of [() => getInvoiceTemplate(layouts.alpha), () => getInvoiceTemplates(), () => getClientInvoiceTemplate(clientId)]) {
      expect(await read()).toHaveProperty('permissionError');
    }
  });

  it('allows layout management reads with billing:read only', async () => {
    const { getInvoiceTemplate, getInvoiceTemplates, getClientInvoiceTemplate } = await templates();
    const { getInvoiceTemplatesAsync, getDefaultTemplateAsync } = await import('../../../../../packages/clients/src/lib/billingHelpers');
    as('reader');
    expect(await getInvoiceTemplate(layouts.alpha)).toMatchObject({ template_id: layouts.alpha });
    expect(((await getInvoiceTemplates()) as any[]).map((entry) => entry.template_id)).toContain(layouts.beta);
    expect(await getClientInvoiceTemplate(clientId)).toMatchObject({ template_id: layouts.alpha });
    expect((await getInvoiceTemplatesAsync()).map((entry) => entry.template_id)).toContain(layouts.beta);
    expect(await getDefaultTemplateAsync()).toMatchObject({ template_id: layouts.alpha });

    for (const name of ['portal', 'ungranted', 'updater']) {
      as(name);
      expect(await getInvoiceTemplate(layouts.alpha), name).toHaveProperty('permissionError');
      expect(await getInvoiceTemplates(), name).toHaveProperty('permissionError');
      await expect(getInvoiceTemplatesAsync(), name).rejects.toThrow(/billing read/);
      await expect(getDefaultTemplateAsync(), name).rejects.toThrow(/billing read/);
    }
  });

  it('renders a stored layout by id for MSP users', async () => {
    as('portal');
    expect(await render(layouts.beta)).toHaveProperty('permissionError');
    as('editor');
    expect(((await render(layouts.beta)) as any).html).toContain('LAYOUT-BETA');
  });

  const invoice = async (values: Record<string, unknown> = {}) => {
    const invoiceId = randomUUID();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: `LA-${invoiceId.slice(0, 8)}`,
      invoice_date: '2026-01-01', due_date: '2026-02-01', total_amount: 100, subtotal: 100, status: 'sent',
      finalized_at: '2026-01-01', currency_code: 'USD', ...values,
    });
    return invoiceId;
  };

  const layoutChoices: Array<[string, () => Promise<unknown>, string]> = [
    ['the client layout', () => table('clients').where({ client_id: clientId }).update({ invoice_template_id: layouts.beta }), 'LAYOUT-BETA'],
    ['the tenant default', async () => undefined, 'LAYOUT-ALPHA'],
    ['the existing fallback', () => table('invoice_template_assignments').del().then(() => table('invoice_templates').update({ is_default: false })), ''],
  ];

  it.each(layoutChoices)('shows a portal user their invoice in %s, on screen and as a PDF', async (_label, arrange, marker) => {
    const { getClientInvoicePreview, downloadClientInvoicePdf } = await import('../../../../../packages/client-portal/src/actions/client-portal-actions/client-billing');
    const invoiceId = await invoice();
    await arrange();
    as('portal');

    const preview: any = await getClientInvoicePreview(invoiceId);
    expect(preview.permissionError ?? preview.actionError).toBeUndefined();
    const rendered: any = await render(preview.template.template_id, { templateAst: preview.template.templateAst });
    expect(rendered.permissionError ?? rendered.actionError).toBeUndefined();

    const download: any = await downloadClientInvoicePdf(invoiceId);
    expect(download.success, JSON.stringify(download)).toBe(true);
    expect(printed.html).toHaveLength(1);

    if (marker) {
      expect(rendered.html).toContain(marker);
      expect(printed.html[0]).toContain(marker);
    } else {
      // With no assignment at all the preview falls back to a standard layout.
      expect(preview.template.isStandard).toBe(true);
      expect(printed.html[0]).not.toMatch(/LAYOUT-/);
    }
  });

  it('limits a portal user to their own issued invoices', async () => {
    const { getClientInvoicePreview, downloadClientInvoicePdf } = await import('../../../../../packages/client-portal/src/actions/client-portal-actions/client-billing');
    const others = [await invoice({ client_id: otherClientId }), await invoice({ status: 'draft', finalized_at: null })];
    as('portal');
    for (const invoiceId of others) {
      for (const read of [getClientInvoicePreview, downloadClientInvoicePdf]) {
        expect(await read(invoiceId)).toMatchObject({ messageKey: 'client-portal:errors.billing.invoiceNotFound' });
      }
    }
    expect(printed.html).toEqual([]);
  });
});
