import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { currentUserRef } from '../../../../test-utils/authModuleMock';
import { createClientUser, createTestTenant, type TenantTestData } from '../../e2e/helpers/testSetup';
import { chargeRmaForUnreturned } from '@alga-psa/billing/actions/rmaChargeActions';
import { restockReturnWithFee } from '@alga-psa/billing/actions/restockingFeeActions';
import { generateTicketInvoice } from '@alga-psa/billing/actions/ticketInvoiceActions';
import { getInvoiceAnnotations } from '@alga-psa/billing/actions/invoiceTemplates';
import * as manualInvoices from '@alga-psa/billing/actions/manualInvoiceActions';

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  const { hasPermission } = await import('@alga-psa/auth/rbac');
  return { ...createAuthModuleMock(), hasPermission };
});

describe('invoice action ownership against the database', () => {
  let db: Knex;
  let fixture: TenantTestData;
  let tenant: string;
  let portal: Awaited<ReturnType<typeof createClientUser>>;
  let ownInvoice: string;
  let otherInvoice: string;
  let mspRoleId: string;

  const table = (name: string) => tenantDb(db, tenant).table(name);

  async function grant(roleId: string, resource: string, action: string, client: boolean) {
    const existing = await table('permissions').where({ resource, action, client, msp: !client }).first('permission_id');
    const permissionId = existing?.permission_id ?? randomUUID();
    if (!existing) {
      await table('permissions').insert({ tenant, permission_id: permissionId, resource, action, client, msp: !client });
    }
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId })
      .onConflict(['tenant', 'role_id', 'permission_id']).ignore();
  }

  function actAs(userId: string, type: 'client' | 'internal', contactId: string | null = null) {
    Object.assign(currentUserRef.user, { tenant, user_id: userId, user_type: type, contact_id: contactId });
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ recreate: false });
    fixture = await createTestTenant(db);
    tenant = fixture.tenant.tenantId;
    const ownClient = fixture.client!.clientId;
    const otherClient = randomUUID();
    await table('clients').insert({ tenant, client_id: otherClient, client_name: 'Other billing account' });
    portal = await createClientUser(db, tenant, ownClient);
    const portalRoleId = (await table('user_roles').where({ user_id: portal.userId }).first('role_id'))!.role_id;
    mspRoleId = (await table('user_roles').where({ user_id: fixture.adminUser.userId }).first('role_id'))!.role_id;
    await grant(portalRoleId, 'invoice', 'read', true);
    await grant(portalRoleId, 'billing', 'create', true);
    await grant(portalRoleId, 'billing', 'read', true);
    await grant(portalRoleId, 'billing', 'update', true);

    ownInvoice = randomUUID();
    otherInvoice = randomUUID();
    for (const [client_id, invoice_id] of [[ownClient, ownInvoice], [otherClient, otherInvoice]]) {
      await table('invoices').insert({
        tenant, client_id, invoice_id, invoice_number: `SCOPE-${invoice_id.slice(0, 8)}`,
        invoice_date: '2026-01-01', due_date: '2026-02-01', status: 'sent',
        subtotal: 100, tax: 0, total_amount: 100, finalized_at: '2026-01-01',
      });
      await table('invoice_annotations').insert([false, true].map((is_internal) => ({
        tenant, invoice_id, user_id: fixture.adminUser.userId,
        content: is_internal ? 'Staff note' : 'Customer note', is_internal,
      })));
    }
  }, 240_000);

  afterAll(async () => { await db?.destroy(); });

  it('T002 enforces permission, contact ownership and annotation visibility', async () => {
    actAs(fixture.adminUser.userId, 'internal');
    expect(await getInvoiceAnnotations(ownInvoice)).toEqual([]);
    await grant(mspRoleId, 'invoice', 'read', false);
    expect(await getInvoiceAnnotations(ownInvoice)).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'Customer note', is_internal: false }),
      expect.objectContaining({ content: 'Staff note', is_internal: true }),
    ]));

    actAs(portal.userId, 'client', portal.contactId);
    expect(await getInvoiceAnnotations(ownInvoice)).toEqual([
      expect.objectContaining({ content: 'Customer note', is_internal: false }),
    ]);
    expect(await getInvoiceAnnotations(otherInvoice)).toEqual([]);
    actAs(portal.userId, 'client');
    expect(await getInvoiceAnnotations(ownInvoice)).toEqual([]);
  });

  it('T006/T007 prevent client-admin ledger changes and expose no wholesale editor', async () => {
    const clientId = fixture.client!.clientId;
    actAs(portal.userId, 'client', portal.contactId);
    const tables = ['invoices', 'invoice_charges', 'transactions', 'credit_tracking', 'clients'];
    const snapshot = () => Promise.all(tables.map((name) => table(name).select('*')));
    const before = await snapshot();
    const result = await manualInvoices.generateManualInvoice({
      clientId, invoiceNumber: 'PORTAL-SCOPE-DENIAL', items: [{ description: 'Manual credit', service_id: '', quantity: 1, rate: -100 }],
    });
    expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
    expect(await snapshot()).toEqual(before);
    expect(manualInvoices).not.toHaveProperty('updateManualInvoice');
  });
  it('T006 preserves MSP finance, RMA, restocking and ticket invoice creation', async () => {
    const clientId = fixture.client!.clientId;
    actAs(fixture.adminUser.userId, 'internal');
    for (const [resource, action] of [['billing', 'create'], ['billing', 'read'], ['invoice', 'create'], ['inventory', 'update'], ['ticket', 'update']]) {
      await grant(mspRoleId, resource, action, false);
    }
    const typeId = randomUUID();
    await table('service_types').insert({ tenant, id: typeId, name: 'Invoice scope fixtures', is_active: true, order_number: 1 });
    const productId = randomUUID();
    const serviceId = randomUUID();
    await table('service_catalog').insert([
      { tenant, service_id: productId, custom_service_type_id: typeId, service_name: 'Returned product',
        item_kind: 'product', billing_method: 'fixed', default_rate: 100, unit_of_measure: 'unit' },
      { tenant, service_id: serviceId, custom_service_type_id: typeId, service_name: 'One-time service',
        item_kind: 'service', billing_method: 'fixed', default_rate: 100, unit_of_measure: 'unit' },
    ]);
    const manual = await manualInvoices.generateManualInvoice({
      clientId, items: [{ service_id: serviceId, description: 'Manual service', quantity: 1, rate: 100 }],
    });
    expect(manual).toMatchObject({ success: true });

    const unitId = randomUUID();
    await table('stock_units').insert({
      tenant, unit_id: unitId, serial_number: 'RETURN-1', client_id: clientId, service_id: productId, status: 'delivered',
    });
    const rmaId = randomUUID();
    await table('rma_cases').insert({
      tenant, rma_id: rmaId, rma_number: 'RMA-00001', client_id: clientId, service_id: productId,
      returned_unit_id: unitId,
      rma_type: 'advance_replacement', status: 'dead_unit_owed',
    });
    const rma = await chargeRmaForUnreturned(rmaId);
    expect(rma).toMatchObject({ status: 'charged', invoiceId: expect.any(String) });
    expect(await table('rma_cases').where({ rma_id: rmaId }).first()).toMatchObject({
      charge_invoice_id: 'invoiceId' in rma ? rma.invoiceId : undefined,
    });

    const locationId = randomUUID();
    await table('stock_locations').insert({ tenant, location_id: locationId, name: 'Returns warehouse' });
    const restock = await restockReturnWithFee({
      client_id: clientId, service_id: productId, location_id: locationId, quantity: 1, restocking_fee_cents: 25,
    });
    expect(restock).toMatchObject({ fee_invoice: { invoice_id: expect.any(String) } });

    const boardId = randomUUID();
    await table('boards').insert({ tenant, board_id: boardId, board_name: 'Invoice scope board' });
    const ticketId = randomUUID();
    await table('tickets').insert({
      tenant, ticket_id: ticketId, board_id: boardId, client_id: clientId,
      assigned_to: fixture.adminUser.userId, entered_by: fixture.adminUser.userId,
      title: 'Billable fixed fee', ticket_number: 'FIXED-1',
    });
    const entryId = randomUUID();
    await table('ticket_fixed_fee_services').insert({
      tenant, entry_id: entryId, service_id: serviceId, ticket_id: ticketId, client_id: clientId,
      quantity: 1, rate: 100, currency_code: 'USD',
    });
    const version = await table('ticket_fixed_fee_services').where({ entry_id: entryId })
      .first(db.raw('updated_at::text as version'));
    const ticketInvoice = await generateTicketInvoice({
      ticketId, fixedFeeIds: [entryId], sourceVersions: { [entryId]: version!.version },
      timeEntryIds: [], materialIds: [],
    });
    expect(ticketInvoice, JSON.stringify(ticketInvoice)).toMatchObject({ success: true, invoice: { invoice_id: expect.any(String) } });
    expect(await table('ticket_fixed_fee_services').where({ entry_id: entryId }).first()).toMatchObject({
      is_billed: true, billed_invoice_id: expect.any(String),
    });
  });

});
