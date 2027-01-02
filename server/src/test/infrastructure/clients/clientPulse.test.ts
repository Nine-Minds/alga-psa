import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { getCurrentUser } from '@alga-psa/auth';

const mockedTenantConnection = vi.hoisted(() => ({
  db: null as any,
  tenant: null as string | null,
}));

const permissionState = vi.hoisted(() => ({
  values: new Set<string>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      if (!mockedTenantConnection.db || !mockedTenantConnection.tenant) {
        throw new Error('Mock tenant connection not initialized');
      }

      return {
        knex: mockedTenantConnection.db,
        tenant: mockedTenantConnection.tenant,
      };
    }),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    permissionState.values.has(`${resource}:${action}`)
  ),
}));

import { TestContext } from '../../../../test-utils/testContext';
import { createTestService } from '../../../../test-utils/billingTestHelpers';
import { getClientPulse } from '../../../../../packages/clients/src/actions/clientPulseActions';

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;

process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const NOW = new Date('2026-07-02T12:00:00.000Z');
const DAY_MS = 86_400_000;
const ALL_READ_PERMISSIONS = [
  'client:read',
  'ticket:read',
  'billing:read',
  'inventory:read',
  'asset:read',
  'document:read',
];

function setPermissions(values: string[] = ALL_READ_PERMISSIONS) {
  permissionState.values.clear();
  for (const value of values) {
    permissionState.values.add(value);
  }
}

function setPermissionsWithout(...omitted: string[]) {
  setPermissions(ALL_READ_PERMISSIONS.filter((value) => !omitted.includes(value)));
}

function suffix() {
  return randomUUID().slice(0, 8);
}

function isoOffset(days: number) {
  return new Date(NOW.getTime() + days * DAY_MS).toISOString();
}

function dateOffset(days: number) {
  return isoOffset(days).slice(0, 10);
}

async function ensureInvoicePaymentsTable(context: TestContext) {
  if (await context.db.schema.hasTable('invoice_payments')) {
    return;
  }

  await context.db.schema.createTable('invoice_payments', (table) => {
    table.uuid('payment_id').defaultTo(context.db.raw('gen_random_uuid()')).primary();
    table.uuid('tenant').notNullable();
    table.uuid('invoice_id').notNullable();
    table.bigInteger('amount').notNullable();
    table.string('payment_method', 100);
    table.timestamp('payment_date', { useTz: true }).defaultTo(context.db.fn.now());
    table.string('reference_number', 255);
    table.text('notes');
    table.string('status', 50).defaultTo('completed');
    table.jsonb('metadata').defaultTo('{}');
    table.timestamp('created_at', { useTz: true }).defaultTo(context.db.fn.now());
    table.timestamp('updated_at', { useTz: true }).defaultTo(context.db.fn.now());

    table.foreign('tenant').references('tenant').inTable('tenants').onDelete('CASCADE');
    table.foreign(['tenant', 'invoice_id']).references(['tenant', 'invoice_id']).inTable('invoices').onDelete('CASCADE');
  });
}

async function seedPriority(context: TestContext, name: string, orderNumber: number) {
  const priorityId = randomUUID();
  await context.db('priorities').insert({
    tenant: context.tenantId,
    priority_id: priorityId,
    priority_name: name,
    created_by: context.userId,
    order_number: orderNumber,
    color: orderNumber > 2 ? '#EF4444' : '#10B981',
    item_type: 'ticket',
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });
  return priorityId;
}

async function seedTicket(
  context: TestContext,
  input: {
    ticketNumber: string;
    title: string;
    enteredOffsetDays: number;
    dueOffsetDays?: number | null;
    priorityId?: string | null;
    isClosed?: boolean;
    assignedTo?: string | null;
    slaPolicyId?: string | null;
    slaStartedOffsetDays?: number | null;
    slaPausedOffsetDays?: number | null;
    slaResponseOffsetDays?: number | null;
    slaResponseDueOffsetDays?: number | null;
    slaResolutionOffsetDays?: number | null;
    slaResolutionDueOffsetDays?: number | null;
  },
) {
  const ticketId = randomUUID();
  const isClosed = input.isClosed ?? false;
  const statusId = randomUUID();
  await context.db('statuses').insert({
    tenant: context.tenantId, status_id: statusId,
    name: isClosed ? 'Closed' : 'Open', status_type: 'ticket', item_type: 'ticket',
    order_number: 0, is_closed: isClosed,
  });
  await context.db('tickets').insert({
    tenant: context.tenantId,
    ticket_id: ticketId,
    ticket_number: input.ticketNumber,
    title: input.title,
    client_id: context.clientId,
    priority_id: input.priorityId ?? null,
    assigned_to: input.assignedTo ?? null,
    entered_at: isoOffset(input.enteredOffsetDays),
    due_date: input.dueOffsetDays == null ? null : isoOffset(input.dueOffsetDays),
    status_id: statusId,
    is_closed: isClosed,
    closed_at: isClosed ? isoOffset(-1) : null,
    sla_policy_id: input.slaPolicyId ?? null,
    sla_started_at: input.slaStartedOffsetDays == null ? null : isoOffset(input.slaStartedOffsetDays),
    sla_paused_at: input.slaPausedOffsetDays == null ? null : isoOffset(input.slaPausedOffsetDays),
    sla_response_at: input.slaResponseOffsetDays == null ? null : isoOffset(input.slaResponseOffsetDays),
    sla_response_due_at: input.slaResponseDueOffsetDays == null ? null : isoOffset(input.slaResponseDueOffsetDays),
    sla_resolution_at: input.slaResolutionOffsetDays == null ? null : isoOffset(input.slaResolutionOffsetDays),
    sla_resolution_due_at: input.slaResolutionDueOffsetDays == null ? null : isoOffset(input.slaResolutionDueOffsetDays),
    updated_at: NOW.toISOString(),
  });
  return ticketId;
}

async function seedSlaPolicy(context: TestContext, name: string) {
  const slaPolicyId = randomUUID();
  await context.db('sla_policies').insert({
    tenant: context.tenantId,
    sla_policy_id: slaPolicyId,
    policy_name: name,
    description: 'Client pulse SLA fixture',
    is_default: false,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });
  return slaPolicyId;
}

async function seedTicketComment(
  context: TestContext,
  ticketId: string,
  authorType: 'internal' | 'client',
  createdOffsetDays: number,
) {
  const commentId = randomUUID();
  const threadId = randomUUID();
  const createdAt = isoOffset(createdOffsetDays);

  await context.db('comment_threads').insert({
    tenant: context.tenantId,
    thread_id: threadId,
    ticket_id: ticketId,
    project_task_id: null,
    root_comment_id: commentId,
    is_internal: authorType === 'internal',
    reply_count: 0,
    last_activity_at: createdAt,
    created_at: createdAt,
    created_by: authorType === 'internal' ? context.userId : null,
  });

  await context.db('comments').insert({
    tenant: context.tenantId,
    comment_id: commentId,
    ticket_id: ticketId,
    thread_id: threadId,
    user_id: authorType === 'internal' ? context.userId : null,
    note: `${authorType} pulse fixture comment`,
    is_internal: authorType === 'internal',
    is_resolution: false,
    is_system_generated: false,
    author_type: authorType,
    created_at: createdAt,
    updated_at: createdAt,
  });
}

async function seedContact(context: TestContext, fullName: string, email: string, role: string, isInactive = false) {
  const contactId = randomUUID();
  await context.db('contacts').insert({
    tenant: context.tenantId,
    contact_name_id: contactId,
    client_id: context.clientId,
    full_name: fullName,
    email,
    role,
    is_inactive: isInactive,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });
  return contactId;
}

async function seedLocation(context: TestContext, name: string, isDefault: boolean) {
  const locationId = randomUUID();
  // createClient seeds its own default billing location. Drop it when this test
  // supplies the default: ux_client_locations_default_per_client allows only one
  // per client, and the location-count assertions expect just what is seeded here.
  if (isDefault) {
    await context.db('client_locations')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .del();
  }
  await context.db('client_locations').insert({
    tenant: context.tenantId,
    location_id: locationId,
    client_id: context.clientId,
    location_name: name,
    address_line1: `${name} Street`,
    city: 'New York',
    country_code: 'US',
    country_name: 'United States',
    is_default: isDefault,
    is_billing_address: isDefault,
    is_shipping_address: !isDefault,
    is_active: true,
    phone: '555-0100',
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });
  return locationId;
}

async function setDefaultContact(context: TestContext, contactId: string) {
  await context.db('clients')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .update({
      properties: { primary_contact_id: contactId },
      account_manager_id: context.userId,
      created_at: isoOffset(-365),
      updated_at: NOW.toISOString(),
    });
}

async function seedInvoice(
  context: TestContext,
  input: {
    invoiceNumber: string;
    totalCents: number;
    dueOffsetDays: number;
    createdOffsetDays: number;
    status?: string;
    finalized?: boolean;
    creditApplied?: number;
  },
) {
  const invoiceId = randomUUID();
  const finalized = input.finalized ?? false;
  await context.db('invoices').insert({
    tenant: context.tenantId,
    invoice_id: invoiceId,
    client_id: context.clientId,
    invoice_number: input.invoiceNumber,
    invoice_date: dateOffset(-30),
    due_date: dateOffset(input.dueOffsetDays),
    total_amount: input.totalCents,
    credit_applied: input.creditApplied ?? 0,
    status: input.status ?? (finalized ? 'sent' : 'draft'),
    finalized_at: finalized ? isoOffset(input.createdOffsetDays) : null,
    currency_code: 'USD',
    is_prepayment: false,
    created_at: isoOffset(input.createdOffsetDays),
    updated_at: NOW.toISOString(),
  });
  return invoiceId;
}

async function seedPayment(context: TestContext, invoiceId: string, amount: number, status = 'completed') {
  await context.db('invoice_payments').insert({
    tenant: context.tenantId,
    invoice_id: invoiceId,
    amount,
    payment_method: 'check',
    payment_date: isoOffset(-1),
    reference_number: `PAY-${suffix()}`,
    status,
  });
}

async function seedDeliveredUnit(
  context: TestContext,
  serviceId: string,
  serialNumber: string,
  warrantyOffsetDays?: number | null,
) {
  const unitId = randomUUID();
  await context.db('stock_units').insert({
    tenant: context.tenantId,
    unit_id: unitId,
    service_id: serviceId,
    serial_number: serialNumber,
    status: 'delivered',
    client_id: context.clientId,
    delivered_at: isoOffset(-2),
    warranty_expires_at: warrantyOffsetDays == null ? null : isoOffset(warrantyOffsetDays),
    unit_cost: 2500,
    cost_currency: 'USD',
    created_at: isoOffset(-3),
    updated_at: NOW.toISOString(),
  });
  return unitId;
}

async function seedPartialSalesOrder(context: TestContext, serviceId: string, soNumber: string) {
  const soId = randomUUID();
  await context.db('sales_orders').insert({
    tenant: context.tenantId,
    so_id: soId,
    so_number: soNumber,
    client_id: context.clientId,
    status: 'partially_fulfilled',
    order_date: dateOffset(-5),
    currency_code: 'USD',
    created_by: context.userId,
    created_at: isoOffset(-5),
    updated_at: NOW.toISOString(),
  });

  await context.db('sales_order_lines').insert([
    {
      tenant: context.tenantId,
      so_line_id: randomUUID(),
      so_id: soId,
      service_id: serviceId,
      quantity_ordered: 1,
      quantity_fulfilled: 1,
      quantity_invoiced: 0,
      unit_price: 1000,
      fulfillment_type: 'from_stock',
      created_at: isoOffset(-5),
      updated_at: NOW.toISOString(),
    },
    {
      tenant: context.tenantId,
      so_line_id: randomUUID(),
      so_id: soId,
      service_id: serviceId,
      quantity_ordered: 1,
      quantity_fulfilled: 0,
      quantity_invoiced: 0,
      unit_price: 1000,
      fulfillment_type: 'from_stock',
      created_at: isoOffset(-5),
      updated_at: NOW.toISOString(),
    },
  ]);

  return soId;
}

async function seedOpenRma(context: TestContext, serviceId: string, reference: string) {
  const rmaId = randomUUID();
  await context.db('rma_cases').insert({
    tenant: context.tenantId,
    rma_id: rmaId,
    rma_type: 'standard',
    rma_number: `RMA-T${rmaId.slice(0, 8)}`,
    service_id: serviceId,
    client_id: context.clientId,
    rma_reference: reference,
    reason: 'Pulse fixture RMA',
    status: 'open',
    opened_at: isoOffset(-8),
    created_by: context.userId,
    created_at: isoOffset(-8),
    updated_at: NOW.toISOString(),
  });
  return rmaId;
}

async function seedClientNote(context: TestContext, blocks: unknown, updatedOffsetDays: number) {
  const documentId = randomUUID();
  await context.db('documents').insert({
    tenant: context.tenantId,
    document_id: documentId,
    document_name: 'Client notes',
    user_id: context.userId,
    created_by: context.userId,
    entered_at: isoOffset(updatedOffsetDays),
    updated_at: isoOffset(updatedOffsetDays),
  });
  await context.db('document_block_content').insert({
    tenant: context.tenantId,
    document_id: documentId,
    block_data: JSON.stringify(blocks),
    created_at: isoOffset(updatedOffsetDays),
    updated_at: isoOffset(updatedOffsetDays),
  });
  await context.db('clients')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .update({ notes_document_id: documentId });
  return documentId;
}

describe('client pulse infrastructure', () => {
  let context: TestContext;
  let dateNowSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    mockedTenantConnection.db = context.db;
    mockedTenantConnection.tenant = context.tenantId;
    setPermissions();
    dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    await ensureInvoicePaymentsTable(context);
    vi.mocked(getCurrentUser).mockResolvedValue({
      ...context.user,
      user_id: context.userId,
      tenant: context.tenantId,
      roles: [],
    } as any);
  }, 30000);

  afterEach(async () => {
    dateNowSpy?.mockRestore();
    dateNowSpy = null;
    mockedTenantConnection.db = null;
    mockedTenantConnection.tenant = null;
    permissionState.values.clear();
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 120000);

  it('T001: aggregates happy-path service, billing, inventory, people, locations, and flags', async () => {
    const id = suffix();
    const defaultContactId = await seedContact(context, 'Alice Default', `alice-${id}@example.com`, 'Owner');
    await seedContact(context, 'Bob Active', `bob-${id}@example.com`, 'Operations');
    await seedContact(context, 'Inactive Contact', `inactive-${id}@example.com`, 'Former', true);
    await setDefaultContact(context, defaultContactId);

    const defaultLocationId = await seedLocation(context, `HQ ${id}`, true);
    await seedLocation(context, `Warehouse ${id}`, false);

    const highPriorityId = await seedPriority(context, `Pulse High ${id}`, 4);
    const lowPriorityId = await seedPriority(context, `Pulse Low ${id}`, 1);
    const overdueTicketNumber = `T001-${id}`;
    const overdueTicketId = await seedTicket(context, {
      ticketNumber: overdueTicketNumber,
      title: 'Overdue network outage',
      enteredOffsetDays: -7,
      dueOffsetDays: -3,
      priorityId: highPriorityId,
    });
    await seedTicket(context, {
      ticketNumber: `T001-LOW-${id}`,
      title: 'Future low priority',
      enteredOffsetDays: -10,
      dueOffsetDays: 2,
      priorityId: lowPriorityId,
    });

    const draftInvoiceId = await seedInvoice(context, {
      invoiceNumber: `INV-T001-${id}`,
      totalCents: 12345,
      dueOffsetDays: 15,
      createdOffsetDays: -1,
      status: 'draft',
      finalized: false,
    });

    const serviceId = await createTestService(context, {
      service_name: `Pulse Router ${id}`,
      default_rate: 25000,
      unit_of_measure: 'each',
    });
    await seedDeliveredUnit(context, serviceId, `SN-T001-${id}`);

    const pulse = await getClientPulse(context.clientId);

    expect(pulse.permissions).toEqual({
      tickets: true,
      billing: true,
      inventory: true,
      assets: true,
      documents: true,
    });
    expect(pulse.service?.openCount).toBe(2);
    expect(pulse.service?.oldestOpenDays).toBe(10);
    expect(pulse.service?.overdueCount).toBe(1);
    expect(pulse.service?.topOpen[0]).toMatchObject({
      ticket_id: overdueTicketId,
      ticket_number: overdueTicketNumber,
      priority_name: `Pulse High ${id}`,
      is_overdue: true,
    });
    expect(pulse.money?.draftInvoices).toHaveLength(1);
    expect(pulse.money?.draftInvoices[0]).toMatchObject({
      invoice_id: draftInvoiceId,
      invoice_number: `INV-T001-${id}`,
      totalCents: 12345,
    });
    expect(pulse.installBase?.soldUnitCount).toBe(1);
    expect(pulse.installBase?.recentUnits[0]).toMatchObject({
      product_name: `Pulse Router ${id}`,
      serial_number: `SN-T001-${id}`,
    });
    expect(pulse.people.totalCount).toBe(2);
    expect(pulse.people.top[0]).toMatchObject({
      contact_name_id: defaultContactId,
      full_name: 'Alice Default',
      is_default: true,
    });
    expect(pulse.locations).toHaveLength(2);
    expect(pulse.locations[0]).toMatchObject({
      location_id: defaultLocationId,
      is_default: true,
      is_billing: true,
    });

    const draftFlag = pulse.attention.find((flag) => flag.kind === 'draft_invoices');
    expect(draftFlag).toMatchObject({
      severity: 'amber',
      count: 1,
      amountCents: 12345,
      refType: 'invoice',
      refId: draftInvoiceId,
      refLabel: `INV-T001-${id}`,
    });

    const overdueFlag = pulse.attention.find((flag) => flag.kind === 'ticket_overdue');
    expect(overdueFlag).toMatchObject({
      severity: 'blue',
      count: 1,
      refType: 'ticket',
      refId: overdueTicketId,
      refLabel: `#${overdueTicketNumber}`,
      daysAgo: 3,
    });
  });

  it('T002: computes aging buckets from finalized invoice balances, credits, and net payments', async () => {
    const id = suffix();
    const currentInvoiceId = await seedInvoice(context, {
      invoiceNumber: `INV-CUR-${id}`,
      totalCents: 10000,
      dueOffsetDays: 10,
      createdOffsetDays: -4,
      finalized: true,
    });
    const d30InvoiceId = await seedInvoice(context, {
      invoiceNumber: `INV-D30-${id}`,
      totalCents: 20000,
      dueOffsetDays: -10,
      createdOffsetDays: -3,
      finalized: true,
    });
    await seedInvoice(context, {
      invoiceNumber: `INV-D60-${id}`,
      totalCents: 30000,
      creditApplied: 5000,
      dueOffsetDays: -45,
      createdOffsetDays: -2,
      finalized: true,
    });
    await seedInvoice(context, {
      invoiceNumber: `INV-D90-${id}`,
      totalCents: 40000,
      dueOffsetDays: -100,
      createdOffsetDays: -1,
      finalized: true,
    });
    // Voided: it keeps finalized_at and its gross total, so it must be left
    // out here exactly as the AR aging report leaves it out. One client cannot
    // be shown two different balances by two surfaces.
    await seedInvoice(context, {
      invoiceNumber: `INV-VOID-${id}`,
      totalCents: 60000,
      dueOffsetDays: -20,
      createdOffsetDays: -1,
      finalized: true,
      status: 'cancelled',
    });
    // Marked paid by webhook, which records no payment row: nothing is owed.
    await seedInvoice(context, {
      invoiceNumber: `INV-WEBHOOK-${id}`,
      totalCents: 70000,
      dueOffsetDays: -20,
      createdOffsetDays: -1,
      finalized: true,
      status: 'paid',
    });
    await seedPayment(context, d30InvoiceId, 5000, 'completed');
    // Paid in full, then refunded in full: the refund is a negative row stamped
    // 'refunded' beside the original, so the money is owed again and this
    // invoice stays at its full 10000. Filtering payments to 'completed' used
    // to report the refunded money as still paid.
    await seedPayment(context, currentInvoiceId, 10000, 'completed');
    await seedPayment(context, currentInvoiceId, -10000, 'refunded');

    const pulse = await getClientPulse(context.clientId);

    expect(pulse.money?.aging).toEqual({
      currentCents: 10000,
      d30Cents: 15000,
      d60Cents: 25000,
      d90PlusCents: 40000,
    });
    expect(pulse.money?.outstandingTotalCents).toBe(90000);
    expect(pulse.money?.unpaidInvoiceCount).toBe(4);
    expect(pulse.money?.currencyCode).toBe('USD');
  });

  it('T003: omits restricted sections and their flags when optional read permissions are absent', async () => {
    const id = suffix();
    await seedInvoice(context, {
      invoiceNumber: `INV-RBAC-${id}`,
      totalCents: 45000,
      dueOffsetDays: 7,
      createdOffsetDays: -1,
      status: 'draft',
      finalized: false,
    });

    const serviceId = await createTestService(context, {
      service_name: `Pulse Firewall ${id}`,
      default_rate: 50000,
      unit_of_measure: 'each',
    });
    await seedPartialSalesOrder(context, serviceId, `SO-RBAC-${id}`);
    await seedOpenRma(context, serviceId, `RMA-RBAC-${id}`);

    setPermissionsWithout('billing:read');
    const noBilling = await getClientPulse(context.clientId);
    expect(noBilling.permissions.billing).toBe(false);
    expect(noBilling.money).toBeUndefined();
    expect(noBilling.installBase).toBeDefined();
    expect(noBilling.attention.some((flag) => flag.kind === 'draft_invoices')).toBe(false);
    expect(noBilling.attention.some((flag) => flag.kind === 'so_partial')).toBe(true);
    expect(noBilling.attention.some((flag) => flag.kind === 'rma_open')).toBe(true);

    setPermissionsWithout('inventory:read');
    const noInventory = await getClientPulse(context.clientId);
    expect(noInventory.permissions.inventory).toBe(false);
    expect(noInventory.money).toBeDefined();
    expect(noInventory.installBase).toBeUndefined();
    expect(noInventory.attention.some((flag) => flag.kind === 'draft_invoices')).toBe(true);
    expect(noInventory.attention.some((flag) => flag.kind === 'so_partial')).toBe(false);
    expect(noInventory.attention.some((flag) => flag.kind === 'rma_open')).toBe(false);
  });

  it('T004: emits client_waiting only for open tickets whose latest comment is from the client', async () => {
    const id = suffix();
    const waitingTicketNumber = `T004-WAIT-${id}`;
    const waitingTicketId = await seedTicket(context, {
      ticketNumber: waitingTicketNumber,
      title: 'Waiting on client reply',
      enteredOffsetDays: -9,
      dueOffsetDays: 4,
    });
    await seedTicketComment(context, waitingTicketId, 'internal', -5);
    await seedTicketComment(context, waitingTicketId, 'client', -2);

    const internalLatestTicketId = await seedTicket(context, {
      ticketNumber: `T004-INTERNAL-${id}`,
      title: 'Internal latest comment',
      enteredOffsetDays: -8,
      dueOffsetDays: 4,
    });
    await seedTicketComment(context, internalLatestTicketId, 'client', -6);
    await seedTicketComment(context, internalLatestTicketId, 'internal', -1);

    const closedTicketId = await seedTicket(context, {
      ticketNumber: `T004-CLOSED-${id}`,
      title: 'Closed with client comment',
      enteredOffsetDays: -10,
      dueOffsetDays: -4,
      isClosed: true,
    });
    await seedTicketComment(context, closedTicketId, 'client', -3);

    const pulse = await getClientPulse(context.clientId);
    const waitingFlag = pulse.attention.find((flag) => flag.kind === 'client_waiting');

    expect(waitingFlag).toMatchObject({
      severity: 'blue',
      count: 1,
      refType: 'ticket',
      refId: waitingTicketId,
      refLabel: `#${waitingTicketNumber}`,
      daysAgo: 2,
    });
  });

  it('T005: previews document notes first and falls back to meaningful legacy notes', async () => {
    // Empty stores stay empty.
    const withoutDoc = await getClientPulse(context.clientId);
    expect(withoutDoc.notes).toEqual({ hasNotes: false, previewLines: [], lastEditedAt: null });

    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ notes: '  REST-only note\nSecond legacy line\nThird legacy line  ' });
    const legacyOnly = await getClientPulse(context.clientId);
    expect(legacyOnly.notes).toEqual({
      hasNotes: true,
      previewLines: ['REST-only note', 'Second legacy line'],
      lastEditedAt: null,
    });

    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ notes: null });
    // Real BlockNote content: empty paragraph skipped, heading text flattened,
    // preview capped at two lines even though three blocks carry text.
    await seedClientNote(context, [
      { type: 'paragraph', content: [] },
      { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Renewal call July 15' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Dorothy wants the ' }, { type: 'text', text: 'Q3 refresh scoped first.' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third line beyond the preview cap.' }] },
    ], -6);

    const withNotes = await getClientPulse(context.clientId);
    expect(withNotes.notes.hasNotes).toBe(true);
    expect(withNotes.notes.previewLines).toEqual([
      'Renewal call July 15',
      'Dorothy wants the Q3 refresh scoped first.',
    ]);
    expect(withNotes.notes.lastEditedAt).toBe(isoOffset(-6));

    // Document text wins when both stores contain content.
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ notes: 'Legacy text must not replace the document preview.' });
    const bothStores = await getClientPulse(context.clientId);
    expect(bothStores.notes.previewLines).toEqual([
      'Renewal call July 15',
      'Dorothy wants the Q3 refresh scoped first.',
    ]);
    expect(bothStores.notes.lastEditedAt).toBe(isoOffset(-6));

    // A saved-but-blank doc must read as "no notes" (D6) — not an empty
    // preview with a timestamp implying content; meaningful legacy text is
    // used when the document itself has no meaningful content.
    await seedClientNote(context, [
      { type: 'paragraph', content: [] },
      { type: 'paragraph', content: [{ type: 'text', text: '   ' }] },
    ], -1);

    const blankDocWithLegacy = await getClientPulse(context.clientId);
    expect(blankDocWithLegacy.notes).toEqual({
      hasNotes: true,
      previewLines: ['Legacy text must not replace the document preview.'],
      lastEditedAt: null,
    });

    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ notes: null });
    const blankDoc = await getClientPulse(context.clientId);
    expect(blankDoc.notes).toEqual({ hasNotes: false, previewLines: [], lastEditedAt: null });

    // Whitespace-only content in both stores remains the empty state.
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ notes: ' \n  \t ' });
    const whitespaceOnly = await getClientPulse(context.clientId);
    expect(whitespaceOnly.notes).toEqual({ hasNotes: false, previewLines: [], lastEditedAt: null });
  });

  it('T006: reports SLA posture and ticket ownership facts', async () => {
    const id = suffix();
    const slaPolicyId = await seedSlaPolicy(context, `Pulse SLA ${id}`);
    const priorityId = await seedPriority(context, `Pulse SLA Priority ${id}`, 3);

    const breachedTicketNumber = `T006-BREACH-${id}`;
    const breachedTicketId = await seedTicket(context, {
      ticketNumber: breachedTicketNumber,
      title: 'Resolution SLA breached',
      enteredOffsetDays: -8,
      dueOffsetDays: null,
      priorityId,
      assignedTo: context.userId,
      slaPolicyId,
      slaStartedOffsetDays: -10,
      slaResolutionDueOffsetDays: -2,
    });

    const atRiskTicketNumber = `T006-RISK-${id}`;
    const atRiskTicketId = await seedTicket(context, {
      ticketNumber: atRiskTicketNumber,
      title: 'Resolution SLA at risk',
      enteredOffsetDays: -7,
      dueOffsetDays: null,
      priorityId,
      assignedTo: context.userId,
      slaPolicyId,
      slaStartedOffsetDays: -9,
      slaResolutionDueOffsetDays: 1,
    });

    const assignedTicketId = await seedTicket(context, {
      ticketNumber: `T006-ASSIGNED-${id}`,
      title: 'Assigned without SLA',
      enteredOffsetDays: -6,
      dueOffsetDays: null,
      priorityId,
      assignedTo: context.userId,
    });

    const unassignedTicketNumber = `T006-UNASSIGNED-${id}`;
    const unassignedTicketId = await seedTicket(context, {
      ticketNumber: unassignedTicketNumber,
      title: 'Unassigned without SLA',
      enteredOffsetDays: -5,
      dueOffsetDays: null,
      priorityId,
      assignedTo: null,
    });

    const pulse = await getClientPulse(context.clientId);

    expect(pulse.service?.unassignedCount).toBe(1);

    const breachedFlag = pulse.attention.find((flag) => flag.kind === 'sla_breached');
    expect(breachedFlag).toMatchObject({
      severity: 'amber',
      count: 1,
      refType: 'ticket',
      refId: breachedTicketId,
      refLabel: `#${breachedTicketNumber}`,
      daysAgo: 2,
    });

    const atRiskFlag = pulse.attention.find((flag) => flag.kind === 'sla_at_risk');
    expect(atRiskFlag).toMatchObject({
      severity: 'blue',
      count: 1,
      refType: 'ticket',
      refId: atRiskTicketId,
      refLabel: `#${atRiskTicketNumber}`,
    });

    const unassignedFlag = pulse.attention.find((flag) => flag.kind === 'ticket_unassigned');
    expect(unassignedFlag).toMatchObject({
      severity: 'blue',
      count: 1,
      refType: 'ticket',
      refId: unassignedTicketId,
      refLabel: `#${unassignedTicketNumber}`,
      daysAgo: 5,
    });

    const breachedTop = pulse.service?.topOpen.find((ticket) => ticket.ticket_id === breachedTicketId);
    expect(breachedTop).toMatchObject({
      assigned_to_name: 'Test internal User',
      sla: {
        status: 'resolution_breached',
        remainingMinutes: -2880,
      },
    });

    const atRiskTop = pulse.service?.topOpen.find((ticket) => ticket.ticket_id === atRiskTicketId);
    expect(atRiskTop).toMatchObject({
      assigned_to_name: 'Test internal User',
      sla: {
        status: 'at_risk',
        remainingMinutes: 1440,
      },
    });

    const assignedTop = pulse.service?.topOpen.find((ticket) => ticket.ticket_id === assignedTicketId);
    expect(assignedTop).toMatchObject({
      assigned_to_name: 'Test internal User',
      sla: null,
    });
  });

  it('T007: reports unbilled WIP time and materials without inventing time dollars', async () => {
    const id = suffix();
    const ticketId = await seedTicket(context, {
      ticketNumber: `T007-WIP-${id}`,
      title: 'WIP ticket',
      enteredOffsetDays: -21,
      dueOffsetDays: null,
      assignedTo: context.userId,
    });
    const serviceId = await createTestService(context, {
      service_name: `Pulse WIP Material ${id}`,
      default_rate: 5000,
      unit_of_measure: 'each',
    });

    const workStart = isoOffset(-20);
    await context.db('time_entries').insert([
      {
        tenant: context.tenantId,
        entry_id: randomUUID(),
        user_id: context.userId,
        start_time: workStart,
        end_time: new Date(new Date(workStart).getTime() + 90 * 60_000).toISOString(),
        notes: 'Unbilled pulse WIP',
        work_item_id: ticketId,
        billable_duration: 90,
        work_item_type: 'ticket',
        approval_status: 'APPROVED',
        invoiced: false,
        work_date: dateOffset(-20),
        work_timezone: 'UTC',
        created_at: workStart,
        updated_at: NOW.toISOString(),
      },
      {
        tenant: context.tenantId,
        entry_id: randomUUID(),
        user_id: context.userId,
        start_time: isoOffset(-25),
        end_time: new Date(new Date(isoOffset(-25)).getTime() + 60 * 60_000).toISOString(),
        notes: 'Already invoiced pulse WIP',
        work_item_id: ticketId,
        billable_duration: 60,
        work_item_type: 'ticket',
        approval_status: 'APPROVED',
        invoiced: true,
        work_date: dateOffset(-25),
        work_timezone: 'UTC',
        created_at: isoOffset(-25),
        updated_at: NOW.toISOString(),
      },
      {
        // S28: an operational (seat technician) entry is never unbilled work, even one carrying billable minutes
        // (adversarial: a real operational write stores 0) and older than every commercial row.
        tenant: context.tenantId,
        entry_id: randomUUID(),
        user_id: context.userId,
        start_time: isoOffset(-40),
        end_time: new Date(new Date(isoOffset(-40)).getTime() + 120 * 60_000).toISOString(),
        notes: 'Operational seat technician time',
        work_item_id: ticketId,
        billable_duration: 120,
        billing_mode: 'operational',
        work_item_type: 'ticket',
        approval_status: 'APPROVED',
        invoiced: false,
        work_date: dateOffset(-40),
        work_timezone: 'UTC',
        created_at: isoOffset(-40),
        updated_at: NOW.toISOString(),
      },
    ]);

    await context.db('ticket_materials').insert([
      {
        tenant: context.tenantId,
        ticket_material_id: randomUUID(),
        ticket_id: ticketId,
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 2,
        rate: 5000,
        currency_code: 'USD',
        description: 'Unbilled WIP material',
        is_billed: false,
        created_at: isoOffset(-10),
        updated_at: NOW.toISOString(),
      },
      {
        tenant: context.tenantId,
        ticket_material_id: randomUUID(),
        ticket_id: ticketId,
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 3,
        rate: 5000,
        currency_code: 'USD',
        description: 'Billed WIP material',
        is_billed: true,
        created_at: isoOffset(-30),
        updated_at: NOW.toISOString(),
      },
    ]);

    const pulse = await getClientPulse(context.clientId);

    expect(pulse.money?.wip).toEqual({
      unbilledHours: 1.5,
      unbilledEntryCount: 1,
      unbilledMaterialsCents: 10000,
      materialsByCurrency: [{ currencyCode: 'USD', amountCents: 10000 }],
      unbilledMaterialCount: 1,
      oldestUnbilledDays: 20,
    });

    const wipFlag = pulse.attention.find((flag) => flag.kind === 'wip_aging');
    expect(wipFlag).toMatchObject({
      severity: 'amber',
      count: 2,
      amountCents: 10000,
      daysAgo: 20,
    });
  });

  it('T008: reports warranty posture and returns null when warranties are untracked', async () => {
    const id = suffix();
    const serviceId = await createTestService(context, {
      service_name: `Pulse Warranty Device ${id}`,
      default_rate: 25000,
      unit_of_measure: 'each',
    });

    await seedDeliveredUnit(context, serviceId, `SN-T008-EXP-${id}`, -30);
    await seedDeliveredUnit(context, serviceId, `SN-T008-SOON-${id}`, 30);
    await seedDeliveredUnit(context, serviceId, `SN-T008-NONE-${id}`, null);

    await insertTestAssets(context.db, {
      tenant: context.tenantId,
      asset_tag: `AST-T008-${id}`,
      client_id: context.clientId,
      asset_type: 'workstation',
      name: 'Warranty tracked workstation',
      status: 'active',
      warranty_end_date: isoOffset(200),
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });

    const pulse = await getClientPulse(context.clientId);
    expect(pulse.installBase?.warranty).toEqual({
      expiredCount: 1,
      expiringSoonCount: 1,
      trackedCount: 3,
    });

    const clientWithoutWarrantyId = randomUUID();
    await context.db('clients').insert({
      tenant: context.tenantId,
      client_id: clientWithoutWarrantyId,
      client_name: `No Warranty ${id}`,
      billing_cycle: 'monthly',
      is_tax_exempt: false,
      url: '',
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      is_inactive: false,
      properties: {},
    });

    await context.db('stock_units').insert({
      tenant: context.tenantId,
      unit_id: randomUUID(),
      service_id: serviceId,
      serial_number: `SN-T008-OTHER-${id}`,
      status: 'delivered',
      client_id: clientWithoutWarrantyId,
      delivered_at: isoOffset(-1),
      warranty_expires_at: null,
      unit_cost: 2500,
      cost_currency: 'USD',
      created_at: isoOffset(-2),
      updated_at: NOW.toISOString(),
    });

    await insertTestAssets(context.db, {
      tenant: context.tenantId,
      asset_tag: `AST-T008-NONE-${id}`,
      client_id: clientWithoutWarrantyId,
      asset_type: 'workstation',
      name: 'Warranty untracked workstation',
      status: 'active',
      warranty_end_date: null,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });

    const noWarrantyPulse = await getClientPulse(clientWithoutWarrantyId);
    expect(noWarrantyPulse.installBase?.warranty).toBeNull();
  });

  async function seedInternalUser(label: string): Promise<string> {
    const userId = randomUUID();
    await context.db('users').insert({
      tenant: context.tenantId,
      user_id: userId,
      username: `pulse-${label}-${userId.slice(0, 8)}`,
      email: `pulse-${label}-${userId.slice(0, 8)}@example.invalid`,
      hashed_password: 'x',
      user_type: 'internal',
      first_name: 'Pulse',
      last_name: label,
    });
    return userId;
  }

  async function publishAssetBundle(
    userId: string,
    rules: Array<{ resource_type: string; action: string; template_key: string; config?: unknown }>,
    baseline: 'open' | 'closed' = 'open',
  ): Promise<void> {
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    const tenant = context.tenantId;
    await context.db('authorization_bundles').insert({
      tenant,
      bundle_id: bundleId,
      bundle_key: `pulse-rma-${bundleId.slice(0, 8)}`,
      name: `Pulse RMA scope ${bundleId.slice(0, 8)}`,
      is_system: false,
      status: 'active',
    });
    await context.db('authorization_bundle_revisions').insert({
      tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
      baseline,
    });
    await context.db('authorization_bundles')
      .where({ tenant, bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await context.db('authorization_bundle_rules').insert(
      rules.map((rule, position) => ({
        tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: rule.resource_type,
        action: rule.action,
        template_key: rule.template_key,
        effect: 'narrow',
        config: JSON.stringify(rule.config ?? {}),
        position,
      })),
    );
    await context.db('authorization_bundle_assignments').insert({
      tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: userId,
      status: 'active',
    });
  }

  async function seedClient(name: string): Promise<string> {
    const clientId = randomUUID();
    await context.db('clients').insert({
      tenant: context.tenantId,
      client_id: clientId,
      client_name: name,
      billing_cycle: 'monthly',
      is_tax_exempt: false,
      url: '',
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      is_inactive: false,
      properties: {},
    });
    return clientId;
  }

  async function seedScopedAsset(input: {
    clientId: string;
    name: string;
    serialNumber: string;
  }): Promise<string> {
    const assetId = randomUUID();
    await insertTestAssets(context.db, {
      tenant: context.tenantId,
      asset_id: assetId,
      asset_tag: `AST-RMA-${assetId.slice(0, 8)}`,
      client_id: input.clientId,
      asset_type: 'network_device',
      name: input.name,
      serial_number: input.serialNumber,
      status: 'active',
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });
    return assetId;
  }

  async function seedScopedRma(input: {
    clientId: string;
    serviceId: string;
    assetId?: string | null;
    rmaReference: string;
    reason?: string;
    status?: string;
    openedOffsetDays: number;
    closedOffsetDays?: number | null;
  }): Promise<string> {
    const rmaId = randomUUID();
    await context.db('rma_cases').insert({
      tenant: context.tenantId,
      rma_id: rmaId,
      rma_type: 'standard',
      rma_number: `RMA-P${rmaId.slice(0, 8)}`,
      service_id: input.serviceId,
      client_id: input.clientId,
      asset_id: input.assetId ?? null,
      rma_reference: input.rmaReference,
      reason: input.reason ?? 'Pulse scoped RMA',
      status: input.status ?? 'open',
      opened_at: isoOffset(input.openedOffsetDays),
      closed_at: input.closedOffsetDays == null ? null : isoOffset(input.closedOffsetDays),
      created_by: context.userId,
      created_at: isoOffset(input.openedOffsetDays),
      updated_at: NOW.toISOString(),
    });
    return rmaId;
  }

  function actAsUser(userId: string): void {
    vi.mocked(getCurrentUser).mockResolvedValue({
      ...context.user,
      user_id: userId,
      tenant: context.tenantId,
      user_type: 'internal',
      roles: [],
    } as any);
  }

  it('T009: scopes openRmaCount and rma_open attention flag to readable assets', async () => {
    const id = suffix();
    const serviceVisible = await createTestService(context, {
      service_name: `Visible Switch ${id}`,
      default_rate: 15000,
      unit_of_measure: 'each',
    });
    const serviceHidden = await createTestService(context, {
      service_name: `Hidden Appliance ${id}`,
      default_rate: 25000,
      unit_of_measure: 'each',
    });

    const restrictedUserId = await seedInternalUser('own-assets');
    await publishAssetBundle(restrictedUserId, [
      { resource_type: 'asset', action: 'read', template_key: 'own' },
    ]);

    const visibleAssetId = await seedScopedAsset({
      clientId: context.clientId,
      name: `Visible Asset ${id}`,
      serialNumber: `SN-VIS-${id}`,
    });
    const hiddenAssetId = await seedScopedAsset({
      clientId: context.clientId,
      name: `Hidden Asset ${id}`,
      serialNumber: `SN-HID-${id}`,
    });
    await context.db('asset_associations').insert({
      tenant: context.tenantId,
      asset_id: visibleAssetId,
      entity_id: restrictedUserId,
      entity_type: 'user',
      created_by: context.userId,
    });

    const hiddenRmaId = await seedScopedRma({
      clientId: context.clientId,
      serviceId: serviceHidden,
      assetId: hiddenAssetId,
      rmaReference: 'REF-SECRET-A2',
      reason: 'Hidden asset failure',
      status: 'open',
      openedOffsetDays: -12,
    });
    const visibleRmaId = await seedScopedRma({
      clientId: context.clientId,
      serviceId: serviceVisible,
      assetId: visibleAssetId,
      rmaReference: 'REF-VISIBLE-A1',
      reason: 'Visible asset failure',
      status: 'open',
      openedOffsetDays: -5,
    });

    // Unrestricted user sees both open RMAs and the oldest open RMA in attention.
    actAsUser(context.userId);
    const unrestrictedPulse = await getClientPulse(context.clientId);
    expect('actionError' in unrestrictedPulse || 'permissionError' in unrestrictedPulse).toBe(false);
    if ('installBase' in unrestrictedPulse) {
      expect(unrestrictedPulse.installBase?.openRmaCount).toBe(2);
      const unrestrictedFlag = unrestrictedPulse.attention.find((flag) => flag.kind === 'rma_open');
      expect(unrestrictedFlag).toMatchObject({
        kind: 'rma_open',
        count: 2,
        refType: 'rma',
        refId: hiddenRmaId,
        refLabel: 'REF-SECRET-A2',
        daysAgo: 12,
      });
    }

    // Restricted user sees only the visible asset's RMA.
    actAsUser(restrictedUserId);
    const restrictedPulse = await getClientPulse(context.clientId);
    expect('actionError' in restrictedPulse || 'permissionError' in restrictedPulse).toBe(false);
    const restrictedJson = JSON.stringify(restrictedPulse);
    expect(restrictedJson).not.toContain(hiddenRmaId);
    expect(restrictedJson).not.toContain('REF-SECRET-A2');
    if ('installBase' in restrictedPulse) {
      expect(restrictedPulse.installBase?.openRmaCount).toBe(1);
      const restrictedFlag = restrictedPulse.attention.find((flag) => flag.kind === 'rma_open');
      expect(restrictedFlag).toMatchObject({
        kind: 'rma_open',
        count: 1,
        refType: 'rma',
        refId: visibleRmaId,
        refLabel: 'REF-VISIBLE-A1',
        daysAgo: 5,
      });
    }

    // Closing the visible RMA leaves only the hidden RMA open: count drops to 0 and no rma_open flag is emitted.
    await context.db('rma_cases')
      .where({ tenant: context.tenantId, rma_id: visibleRmaId })
      .update({ status: 'closed', closed_at: isoOffset(-1) });

    const onlyHiddenOpenPulse = await getClientPulse(context.clientId);
    const onlyHiddenJson = JSON.stringify(onlyHiddenOpenPulse);
    expect(onlyHiddenJson).not.toContain(hiddenRmaId);
    expect(onlyHiddenJson).not.toContain('REF-SECRET-A2');
    if ('installBase' in onlyHiddenOpenPulse) {
      expect(onlyHiddenOpenPulse.installBase?.openRmaCount).toBe(0);
      expect(onlyHiddenOpenPulse.attention.some((flag) => flag.kind === 'rma_open')).toBe(false);
    }
  });

  it('T010: handles unlinked RMAs, reassigned assets, and missing inventory:read in client pulse', async () => {
    const id = suffix();
    const serviceId = await createTestService(context, {
      service_name: `Scoped Edge Device ${id}`,
      default_rate: 12000,
      unit_of_measure: 'each',
    });
    const otherClientId = await seedClient(`Other Client ${id}`);

    const ownRestrictedUserId = await seedInternalUser('own-edge');
    await publishAssetBundle(ownRestrictedUserId, [
      { resource_type: 'asset', action: 'read', template_key: 'own' },
    ]);

    const otherClientAssetsUserId = await seedInternalUser('other-client-assets');
    await publishAssetBundle(otherClientAssetsUserId, [
      {
        resource_type: 'asset',
        action: 'read',
        template_key: 'selected_clients',
        config: { selectedClientIds: [otherClientId] },
      },
    ]);

    const c1AssetOperatorUserId = await seedInternalUser('c1-asset-operator');
    await publishAssetBundle(c1AssetOperatorUserId, [
      {
        resource_type: 'asset',
        action: 'read',
        template_key: 'selected_clients',
        config: { selectedClientIds: [context.clientId] },
      },
    ]);

    // 1. Unlinked RMA (asset_id = null): visible to `own`-restricted user, hidden from user scoped to otherClientId assets.
    const unlinkedRmaId = await seedScopedRma({
      clientId: context.clientId,
      serviceId,
      assetId: null,
      rmaReference: 'REF-UNLINKED-C1',
      status: 'open',
      openedOffsetDays: -4,
    });

    actAsUser(ownRestrictedUserId);
    const ownUnlinkedPulse = await getClientPulse(context.clientId);
    if ('installBase' in ownUnlinkedPulse) {
      expect(ownUnlinkedPulse.installBase?.openRmaCount).toBe(1);
      expect(ownUnlinkedPulse.attention.find((flag) => flag.kind === 'rma_open')).toMatchObject({
        count: 1,
        refId: unlinkedRmaId,
        refLabel: 'REF-UNLINKED-C1',
      });
    }

    actAsUser(otherClientAssetsUserId);
    const otherClientPulse = await getClientPulse(context.clientId);
    expect(JSON.stringify(otherClientPulse)).not.toContain(unlinkedRmaId);
    expect(JSON.stringify(otherClientPulse)).not.toContain('REF-UNLINKED-C1');
    if ('installBase' in otherClientPulse) {
      expect(otherClientPulse.installBase?.openRmaCount).toBe(0);
      expect(otherClientPulse.attention.some((flag) => flag.kind === 'rma_open')).toBe(false);
    }

    // Close the unlinked RMA before testing asset reassignment in isolation.
    await context.db('rma_cases')
      .where({ tenant: context.tenantId, rma_id: unlinkedRmaId })
      .update({ status: 'closed', closed_at: isoOffset(-1) });

    // 2. Reassigned asset (assets.client_id moved to otherClientId while rma_cases.client_id stays C1).
    const movableAssetId = await seedScopedAsset({
      clientId: context.clientId,
      name: `Movable Asset ${id}`,
      serialNumber: `SN-MOVE-${id}`,
    });
    const movedRmaId = await seedScopedRma({
      clientId: context.clientId,
      serviceId,
      assetId: movableAssetId,
      rmaReference: 'REF-MOVED-ASSET',
      status: 'open',
      openedOffsetDays: -6,
    });

    actAsUser(c1AssetOperatorUserId);
    const beforeMovePulse = await getClientPulse(context.clientId);
    if ('installBase' in beforeMovePulse) {
      expect(beforeMovePulse.installBase?.openRmaCount).toBe(1);
      expect(beforeMovePulse.attention.find((flag) => flag.kind === 'rma_open')?.refId).toBe(movedRmaId);
    }

    await context.db('assets')
      .where({ tenant: context.tenantId, asset_id: movableAssetId })
      .update({ client_id: otherClientId });

    const afterMovePulse = await getClientPulse(context.clientId);
    expect(JSON.stringify(afterMovePulse)).not.toContain(movedRmaId);
    expect(JSON.stringify(afterMovePulse)).not.toContain('REF-MOVED-ASSET');
    if ('installBase' in afterMovePulse) {
      expect(afterMovePulse.installBase?.openRmaCount).toBe(0);
      expect(afterMovePulse.attention.some((flag) => flag.kind === 'rma_open')).toBe(false);
    }

    // 3. Missing inventory:read omits installBase and rma_open even for an unrestricted user.
    actAsUser(context.userId);
    setPermissionsWithout('inventory:read');
    const noInventoryPulse = await getClientPulse(context.clientId);
    if ('permissions' in noInventoryPulse) {
      expect(noInventoryPulse.permissions.inventory).toBe(false);
      expect(noInventoryPulse.installBase).toBeUndefined();
      expect(noInventoryPulse.attention.some((flag) => flag.kind === 'rma_open')).toBe(false);
    }
  });
});
