import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import { createTenant, createUser } from './testDataFactory';
import { grantUserPermissions } from './rbacTestHelpers';

const BILLING_READ = [{ resource: 'billing', action: 'read' }];

export type InvoiceZipFixture = Awaited<ReturnType<typeof seedInvoiceZipFixture>>;

/**
 * One tenant with clients A and B, and a second tenant with an invoice of its
 * own. `staff` reads every invoice; `narrowed` is limited to client A by a
 * `client_portfolio` bundle; `portal` is a client-portal user of client A.
 */
export async function seedInvoiceZipFixture(db: Knex) {
  const tenant = await createTenant(db, 'Invoice ZIP access');
  const otherTenant = await createTenant(db, 'Invoice ZIP other tenant');

  const insertClient = async (tenantId: string, name: string) => {
    const clientId = uuidv4();
    await tenantDb(db, tenantId).table('clients').insert({
      tenant: tenantId, client_id: clientId, client_name: name, billing_cycle: 'monthly', is_tax_exempt: false,
    });
    return clientId;
  };
  const insertInvoice = async (tenantId: string, clientId: string, status = 'sent') => {
    const invoiceId = uuidv4();
    await tenantDb(db, tenantId).table('invoices').insert({
      tenant: tenantId,
      invoice_id: invoiceId,
      invoice_number: `ZIP-${invoiceId.slice(0, 8)}`,
      invoice_date: new Date(),
      due_date: new Date(),
      subtotal: 100,
      tax: 0,
      total_amount: 100,
      status,
      client_id: clientId,
      currency_code: 'USD',
    });
    return invoiceId;
  };

  const clientA = await insertClient(tenant, 'Client A');
  const clientB = await insertClient(tenant, 'Client B');
  const otherClient = await insertClient(otherTenant, 'Other client');

  const invoices = {
    a1: await insertInvoice(tenant, clientA),
    a2: await insertInvoice(tenant, clientA),
    aDraft: await insertInvoice(tenant, clientA, 'draft'),
    b1: await insertInvoice(tenant, clientB),
    otherTenant: await insertInvoice(otherTenant, otherClient),
  };

  const staffId = await createUser(db, tenant);
  await grantUserPermissions(db, tenant, staffId, BILLING_READ);
  const narrowedId = await createUser(db, tenant);
  await grantUserPermissions(db, tenant, narrowedId, BILLING_READ);
  const noBillingId = await createUser(db, tenant);

  const contactId = uuidv4();
  await tenantDb(db, tenant).table('contacts').insert({
    tenant, contact_name_id: contactId, full_name: 'Portal Contact', client_id: clientA,
    email: `portal-${contactId}@example.com`, is_inactive: false,
  });
  const portalId = await createUser(db, tenant, { user_type: 'client', contact_id: contactId });
  await grantPortalBillingRead(db, tenant, portalId);

  const bundle = await createAuthorizationBundle(db, { tenant, name: `invoice-zip-${uuidv4()}`, actorUserId: staffId });
  await upsertBundleRule(db, {
    tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
    resourceType: 'billing', action: 'read', templateKey: 'client_portfolio', actorUserId: staffId,
  });
  await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: staffId });
  await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: narrowedId, actorUserId: staffId });
  const setPortfolio = (clientIds: string[]) =>
    setUserClientPortfolio(db, { tenant, userId: narrowedId, clientIds });
  await setPortfolio([clientA]);

  const userFor = async (userId: string) => {
    const user = await getUserWithRoles(userId, tenant);
    if (!user) throw new Error(`Fixture user ${userId} not found`);
    return user;
  };

  return {
    tenant,
    clients: { a: clientA, b: clientB },
    invoices,
    ids: { staff: staffId, narrowed: narrowedId, noBilling: noBillingId, portal: portalId },
    setPortfolio,
    userFor,
  };
}

async function grantPortalBillingRead(db: Knex, tenant: string, userId: string) {
  const scoped = tenantDb(db, tenant);
  const roleId = uuidv4();
  const permissionId = uuidv4();
  await scoped.table('roles').insert({ tenant, role_id: roleId, role_name: 'Finance', msp: false, client: true });
  await scoped.table('permissions').insert({
    tenant, permission_id: permissionId, resource: 'billing', action: 'read', msp: false, client: true,
  });
  await scoped.table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  await scoped.table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
}
