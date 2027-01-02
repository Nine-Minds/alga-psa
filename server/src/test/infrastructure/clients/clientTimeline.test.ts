import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const mockedTenantConnection = vi.hoisted(() => ({
  db: null as any,
  tenant: null as string | null,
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

import { TestContext } from '../../../../test-utils/testContext';
import { createTestService } from '../../../../test-utils/billingTestHelpers';
import {
  createMockUser,
  setupCommonMocks,
} from '../../../../test-utils/testMocks';
import type { ClientTimelineEventType } from '../../../../../packages/clients/src/lib/commandCenterTypes';
import { listClientTimeline } from '../../../../../packages/clients/src/actions/clientTimelineActions';

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;

process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const BASE_TIME = Date.parse('2026-07-02T12:00:00.000Z');
const ALL_READ: Array<[string, string]> = [
  ['client', 'read'],
  ['ticket', 'read'],
  ['billing', 'read'],
  ['inventory', 'read'],
];

describe('Client timeline infrastructure', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    mockedTenantConnection.db = context.db;
    mockedTenantConnection.tenant = context.tenantId;
    setPermissions(ALL_READ);
  }, 30000);

  afterEach(async () => {
    mockedTenantConnection.db = null;
    mockedTenantConnection.tenant = null;
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 120000);

  function at(minutes: number): string {
    return new Date(BASE_TIME + minutes * 60_000).toISOString();
  }

  function setPermissions(
    permissions: Array<[string, string]>,
    userId: string = context.userId
  ): void {
    const allowed = new Set(permissions.map(([resource, action]) => `${resource}:${action}`));

    setupCommonMocks({
      tenantId: context.tenantId,
      userId,
      user: createMockUser('internal', {
        tenant: context.tenantId,
        user_id: userId,
      }),
      permissionCheck: (_user, resource, action) => {
        if (!resource || !action) return false;
        return allowed.has(`${resource}:${action}`);
      },
    });
  }

  async function insertExisting(table: string, data: Record<string, unknown>): Promise<void> {
    const columns = await context.db(table).columnInfo();
    const filtered = Object.fromEntries(
      Object.entries(data).filter(([column]) => column in columns)
    );

    if (table === 'assets') {
      await insertTestAssets(context.db, filtered as { tenant: string; asset_tag: string; asset_id: string });
    } else {
      await context.db(table).insert(filtered);
    }
  }

  async function seedTicket(input: {
    ticketNumber: string;
    title: string;
    enteredAt: string;
    closedAt?: string | null;
  }): Promise<string> {
    const ticketId = randomUUID();
    await insertExisting('tickets', {
      tenant: context.tenantId,
      ticket_id: ticketId,
      client_id: context.clientId,
      ticket_number: input.ticketNumber,
      title: input.title,
      entered_at: input.enteredAt,
      closed_at: input.closedAt ?? null,
      is_closed: Boolean(input.closedAt),
      updated_at: input.closedAt ?? input.enteredAt,
    });

    return ticketId;
  }

  async function seedInvoice(input: {
    invoiceNumber: string;
    createdAt: string;
    finalizedAt?: string | null;
    totalAmount?: number;
    status?: string;
  }): Promise<string> {
    const invoiceId = randomUUID();
    const totalAmount = input.totalAmount ?? 10000;
    await insertExisting('invoices', {
      tenant: context.tenantId,
      invoice_id: invoiceId,
      client_id: context.clientId,
      invoice_number: input.invoiceNumber,
      invoice_date: input.createdAt.slice(0, 10),
      due_date: input.createdAt.slice(0, 10),
      subtotal: totalAmount,
      tax: 0,
      total_amount: totalAmount,
      credit_applied: 0,
      status: input.status ?? 'draft',
      finalized_at: input.finalizedAt ?? null,
      currency_code: 'USD',
      is_manual: true,
      is_prepayment: false,
      tax_source: 'internal',
      created_at: input.createdAt,
      updated_at: input.finalizedAt ?? input.createdAt,
    });

    return invoiceId;
  }

  async function seedAsset(input: {
    name: string;
    serialNumber: string;
    clientId?: string;
  }): Promise<string> {
    const assetColumns = await context.db('assets').columnInfo();
    const needsLegacyType = 'type_id' in assetColumns;
    const hasLegacyAssetTypes = await context.db.schema.hasTable('asset_types');
    const typeId = needsLegacyType ? randomUUID() : null;
    const assetId = randomUUID();

    if (typeId && hasLegacyAssetTypes) {
      await insertExisting('asset_types', {
        tenant: context.tenantId,
        type_id: typeId,
        type_name: `Timeline asset type ${typeId.slice(0, 8)}`,
        attributes_schema: {},
      });
    }

    await insertExisting('assets', {
      tenant: context.tenantId,
      asset_id: assetId,
      type_id: typeId,
      asset_type: 'network_device',
      client_id: input.clientId ?? context.clientId,
      asset_tag: `AT-${assetId.slice(0, 8)}`,
      serial_number: input.serialNumber,
      name: input.name,
      status: 'active',
      attributes: {},
    });

    return assetId;
  }

  async function seedDeliveredUnit(input: {
    productName: string;
    serialNumber: string;
    deliveredAt: string;
    withAsset?: boolean;
  }): Promise<{ unitId: string; assetId: string | null }> {
    const unitId = randomUUID();
    const serviceId = await createTestService(context, {
      service_name: input.productName,
      service_id: randomUUID(),
      default_rate: 25000,
    });
    const assetId = input.withAsset
      ? await seedAsset({ name: input.productName, serialNumber: input.serialNumber })
      : null;

    await insertExisting('stock_units', {
      tenant: context.tenantId,
      unit_id: unitId,
      service_id: serviceId,
      serial_number: input.serialNumber,
      status: 'delivered',
      client_id: context.clientId,
      asset_id: assetId,
      delivered_at: input.deliveredAt,
      received_at: input.deliveredAt,
      unit_cost: 12000,
      cost_currency: 'USD',
      created_at: input.deliveredAt,
      updated_at: input.deliveredAt,
    });

    return { unitId, assetId };
  }

  async function seedInteraction(input: {
    typeName: string;
    title: string;
    occurredAt: string;
  }): Promise<string> {
    const typeId = randomUUID();
    const interactionId = randomUUID();

    await insertExisting('interaction_types', {
      tenant: context.tenantId,
      type_id: typeId,
      type_name: input.typeName,
    });

    await insertExisting('interactions', {
      tenant: context.tenantId,
      interaction_id: interactionId,
      type_id: typeId,
      client_id: context.clientId,
      user_id: context.userId,
      title: input.title,
      interaction_date: input.occurredAt,
      start_time: input.occurredAt,
      end_time: input.occurredAt,
      duration: 0,
    });

    return interactionId;
  }

  async function seedQuoteActivity(input: {
    quoteNumber: string;
    activityType: string;
    description: string;
    createdAt: string;
  }): Promise<{ quoteId: string; activityId: string }> {
    const quoteId = randomUUID();
    const activityId = randomUUID();

    await insertExisting('quotes', {
      tenant: context.tenantId,
      quote_id: quoteId,
      quote_number: input.quoteNumber,
      client_id: context.clientId,
      title: `Quote ${input.quoteNumber}`,
      description: 'Timeline quote fixture',
      quote_date: input.createdAt.slice(0, 10),
      valid_until: input.createdAt.slice(0, 10),
      status: 'sent',
      subtotal: 10000,
      discount_total: 0,
      tax: 0,
      total_amount: 10000,
      currency_code: 'USD',
      is_template: false,
      created_by: context.userId,
      updated_by: context.userId,
      created_at: input.createdAt,
      updated_at: input.createdAt,
    });

    await insertExisting('quote_activities', {
      tenant: context.tenantId,
      activity_id: activityId,
      quote_id: quoteId,
      activity_type: input.activityType,
      description: input.description,
      performed_by: context.userId,
      metadata: {},
      created_at: input.createdAt,
    });

    return { quoteId, activityId };
  }

  async function seedSalesOrder(input: {
    soNumber: string;
    createdAt: string;
    status?: string;
  }): Promise<string> {
    const soId = randomUUID();
    await insertExisting('sales_orders', {
      tenant: context.tenantId,
      so_id: soId,
      so_number: input.soNumber,
      client_id: context.clientId,
      status: input.status ?? 'confirmed',
      order_date: input.createdAt,
      currency_code: 'USD',
      invoice_mode: 'manual',
      allocation_mode: 'soft',
      created_by: context.userId,
      created_at: input.createdAt,
      updated_at: input.createdAt,
    });

    return soId;
  }

  async function seedRma(input: {
    rmaReference: string;
    openedAt: string;
    closedAt?: string | null;
    status?: string;
    assetId?: string | null;
    reason?: string;
    serviceName?: string;
    serviceId?: string;
  }): Promise<string> {
    const rmaId = randomUUID();
    const serviceId = input.serviceId ?? await createTestService(context, {
      service_name: input.serviceName ?? `RMA product ${rmaId.slice(0, 8)}`,
      service_id: randomUUID(),
      default_rate: 15000,
    });

    await insertExisting('rma_cases', {
      tenant: context.tenantId,
      rma_id: rmaId,
      rma_type: 'standard',
      rma_number: `RMA-T${rmaId.slice(0, 8)}`,
      service_id: serviceId,
      client_id: context.clientId,
      asset_id: input.assetId ?? null,
      rma_reference: input.rmaReference,
      reason: input.reason ?? 'Defective unit',
      status: input.status ?? (input.closedAt ? 'closed' : 'open'),
      opened_at: input.openedAt,
      closed_at: input.closedAt ?? null,
      created_by: context.userId,
      created_at: input.openedAt,
      updated_at: input.closedAt ?? input.openedAt,
    });

    return rmaId;
  }

  async function seedInternalUser(label: string): Promise<string> {
    const userId = randomUUID();
    await context.db('users').insert({
      tenant: context.tenantId,
      user_id: userId,
      username: `timeline-${label}-${userId.slice(0, 8)}`,
      email: `timeline-${label}-${userId.slice(0, 8)}@example.invalid`,
      hashed_password: 'x',
      user_type: 'internal',
      first_name: 'Timeline',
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
      bundle_key: `timeline-rma-${bundleId.slice(0, 8)}`,
      name: `Timeline RMA scope ${bundleId.slice(0, 8)}`,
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

  async function seedOtherClient(name: string): Promise<string> {
    const clientId = randomUUID();
    await context.db('clients').insert({
      tenant: context.tenantId,
      client_id: clientId,
      client_name: name,
      billing_cycle: 'monthly',
      is_tax_exempt: false,
      url: '',
      created_at: at(0),
      updated_at: at(0),
      is_inactive: false,
      properties: {},
    });
    return clientId;
  }

  it('T005: merges timeline sources in strict descending order with correct refs', async () => {
    const ticketId = await seedTicket({
      ticketNumber: 'T005-001',
      title: 'Router offline',
      enteredAt: at(10),
    });
    const invoiceId = await seedInvoice({
      invoiceNumber: 'INV-T005',
      createdAt: at(20),
      finalizedAt: at(40),
      totalAmount: 12345,
      status: 'draft',
    });
    const unit = await seedDeliveredUnit({
      productName: 'Firewall 1000',
      serialNumber: 'FW-T005',
      deliveredAt: at(30),
      withAsset: true,
    });
    const interactionId = await seedInteraction({
      typeName: 'Meeting',
      title: 'Quarterly business review',
      occurredAt: at(50),
    });
    const quote = await seedQuoteActivity({
      quoteNumber: 'Q-T005',
      activityType: 'accepted',
      description: 'Quote accepted by client',
      createdAt: at(60),
    });

    const page = await listClientTimeline(context.clientId, { limit: 20 });

    expect(page.nextCursor).toBeNull();
    expect(page.events.map((event) => event.type)).toEqual([
      'quote_activity',
      'interaction',
      'invoice_finalized',
      'unit_delivered',
      'invoice_created',
      'ticket_opened',
    ]);
    expect(page.events.map((event) => event.occurredAt)).toEqual([
      at(60),
      at(50),
      at(40),
      at(30),
      at(20),
      at(10),
    ]);

    const byType = new Map(page.events.map((event) => [event.type, event]));

    expect(byType.get('ticket_opened')).toMatchObject({
      refType: 'ticket',
      refId: ticketId,
      refLabel: '#T005-001',
      summary: 'Router offline',
      status: 'open',
    });
    expect(byType.get('invoice_finalized')).toMatchObject({
      refType: 'invoice',
      refId: invoiceId,
      refLabel: 'INV-T005',
      amountCents: 12345,
      status: 'finalized',
    });
    expect(byType.get('unit_delivered')).toMatchObject({
      refType: 'stock_unit',
      refId: unit.unitId,
      refLabel: 'FW-T005',
      summary: 'Firewall 1000',
      linkedAssetId: unit.assetId,
    });
    expect(byType.get('interaction')).toMatchObject({
      refType: 'interaction',
      refId: interactionId,
      refLabel: 'Quarterly business review',
      summary: 'Meeting: Quarterly business review',
    });
    expect(byType.get('quote_activity')).toMatchObject({
      refType: 'quote',
      refId: quote.quoteId,
      refLabel: 'Q-T005',
      summary: 'Quote accepted by client',
      status: 'accepted',
    });
  });

  it('T006: paginates without overlap or gaps and respects type filters', async () => {
    for (let i = 0; i < 8; i += 1) {
      await seedTicket({
        ticketNumber: `T006-${i}`,
        title: `Pagination ticket ${i}`,
        enteredAt: at(10 + i),
      });
    }
    await seedInvoice({
      invoiceNumber: 'INV-T006',
      createdAt: at(30),
      finalizedAt: at(31),
      totalAmount: 5000,
      status: 'draft',
    });

    const full = await listClientTimeline(context.clientId, { limit: 50 });
    const page1 = await listClientTimeline(context.clientId, { limit: 5 });
    const page2 = await listClientTimeline(context.clientId, {
      limit: 5,
      cursor: page1.nextCursor,
    });

    expect(full.events).toHaveLength(10);
    expect(page1.events).toHaveLength(5);
    expect(page1.nextCursor).toEqual(expect.any(String));
    expect(page2.events).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();

    const pagedIds = [...page1.events, ...page2.events].map((event) => event.id);
    expect(new Set(pagedIds).size).toBe(pagedIds.length);
    expect(pagedIds).toEqual(full.events.map((event) => event.id));

    const invoiceOnly = await listClientTimeline(context.clientId, {
      limit: 20,
      types: ['invoice_created', 'invoice_finalized'],
    });

    expect(invoiceOnly.events.map((event) => event.type)).toEqual([
      'invoice_finalized',
      'invoice_created',
    ] satisfies ClientTimelineEventType[]);
  });

  it('T007: hides billing and inventory sources by module permission while keeping tickets', async () => {
    await seedTicket({
      ticketNumber: 'T007-001',
      title: 'Permission-visible ticket',
      enteredAt: at(10),
    });
    await seedInvoice({
      invoiceNumber: 'INV-T007',
      createdAt: at(20),
      finalizedAt: at(21),
      totalAmount: 7000,
      status: 'draft',
    });
    await seedQuoteActivity({
      quoteNumber: 'Q-T007',
      activityType: 'sent',
      description: 'Quote sent to client',
      createdAt: at(30),
    });
    await seedDeliveredUnit({
      productName: 'Access point',
      serialNumber: 'AP-T007',
      deliveredAt: at(40),
    });
    await seedSalesOrder({
      soNumber: 'SO-T007',
      createdAt: at(50),
    });
    await seedRma({
      rmaReference: 'RMA-T007',
      openedAt: at(60),
      closedAt: at(61),
      status: 'closed',
    });

    setPermissions([
      ['client', 'read'],
      ['ticket', 'read'],
      ['inventory', 'read'],
    ]);
    const noBilling = await listClientTimeline(context.clientId, { limit: 50 });
    const noBillingTypes = new Set(noBilling.events.map((event) => event.type));
    expect(noBillingTypes).toContain('ticket_opened');
    expect(noBillingTypes).toContain('unit_delivered');
    expect(noBillingTypes).toContain('so_created');
    expect(noBillingTypes).toContain('rma_opened');
    expect(noBillingTypes).toContain('rma_closed');
    expect(noBillingTypes).not.toContain('invoice_created');
    expect(noBillingTypes).not.toContain('invoice_finalized');
    expect(noBillingTypes).not.toContain('quote_activity');

    setPermissions([
      ['client', 'read'],
      ['ticket', 'read'],
      ['billing', 'read'],
    ]);
    const noInventory = await listClientTimeline(context.clientId, { limit: 50 });
    const noInventoryTypes = new Set(noInventory.events.map((event) => event.type));
    expect(noInventoryTypes).toContain('ticket_opened');
    expect(noInventoryTypes).toContain('invoice_created');
    expect(noInventoryTypes).toContain('invoice_finalized');
    expect(noInventoryTypes).toContain('quote_activity');
    expect(noInventoryTypes).not.toContain('unit_delivered');
    expect(noInventoryTypes).not.toContain('so_created');
    expect(noInventoryTypes).not.toContain('rma_opened');
    expect(noInventoryTypes).not.toContain('rma_closed');
  });

  it('T008: suppresses invoice_created for invoices still in draft (W5/D-t1)', async () => {
    // Still-draft invoice: covered by the strip + money card, so it must emit
    // no timeline event. A finalized invoice keeps both its created and
    // finalized events (its creation is history once it leaves draft).
    const draftId = await seedInvoice({
      invoiceNumber: 'INV-T008-DRAFT',
      createdAt: at(10),
      status: 'draft',
      finalizedAt: null,
    });
    const finalizedId = await seedInvoice({
      invoiceNumber: 'INV-T008-FINAL',
      createdAt: at(20),
      status: 'sent',
      finalizedAt: at(40),
    });

    const page = await listClientTimeline(context.clientId, { limit: 50 });
    const invoiceEvents = page.events.filter((event) => event.refType === 'invoice');

    expect(invoiceEvents.some((event) => event.refId === draftId)).toBe(false);
    const finalizedEvents = invoiceEvents.filter((event) => event.refId === finalizedId);
    expect(finalizedEvents.map((event) => event.type).sort()).toEqual(['invoice_created', 'invoice_finalized']);
  });

  it('T009: scopes rma_opened and rma_closed timeline events to readable assets', async () => {
    const fullPermissions: Array<[string, string]> = [...ALL_READ, ['asset', 'read']];
    const restrictedUserId = await seedInternalUser('own-assets');
    await publishAssetBundle(restrictedUserId, [
      { resource_type: 'asset', action: 'read', template_key: 'own' },
    ]);

    const visibleAssetId = await seedAsset({
      name: 'Visible Switch Asset',
      serialNumber: 'SN-TL-VIS-1',
    });
    const hiddenAssetId = await seedAsset({
      name: 'Hidden Appliance Asset',
      serialNumber: 'SN-TL-HID-2',
    });
    await context.db('asset_associations').insert({
      tenant: context.tenantId,
      asset_id: visibleAssetId,
      entity_id: restrictedUserId,
      entity_type: 'user',
      created_by: context.userId,
    });

    const visibleRmaId = await seedRma({
      assetId: visibleAssetId,
      rmaReference: 'REF-VISIBLE-A1',
      reason: 'Visible asset failure',
      serviceName: 'Visible Switch',
      openedAt: at(10),
      closedAt: at(20),
      status: 'closed',
    });
    const hiddenOpenRmaId = await seedRma({
      assetId: hiddenAssetId,
      rmaReference: 'REF-SECRET-A2',
      reason: 'Hidden asset open reason',
      serviceName: 'Secret Appliance',
      openedAt: at(30),
      status: 'open',
    });
    const hiddenClosedRmaId = await seedRma({
      assetId: hiddenAssetId,
      rmaReference: 'REF-SECRET-A2-CLOSED',
      reason: 'Hidden asset closed reason',
      serviceName: 'Secret Firewall',
      openedAt: at(40),
      closedAt: at(50),
      status: 'closed',
    });

    // Unrestricted user sees all RMA opened and closed events for both assets.
    setPermissions(fullPermissions, context.userId);
    const unrestricted = await listClientTimeline(context.clientId, { limit: 50 });
    expect('events' in unrestricted).toBe(true);
    if ('events' in unrestricted) {
      const rmaEventIds = unrestricted.events.map((event) => event.id);
      expect(rmaEventIds).toEqual([
        `rma_cases:${hiddenClosedRmaId}:closed`,
        `rma_cases:${hiddenClosedRmaId}`,
        `rma_cases:${hiddenOpenRmaId}`,
        `rma_cases:${visibleRmaId}:closed`,
        `rma_cases:${visibleRmaId}`,
      ]);
    }

    // Restricted user sees only the visible asset's RMA events and none of the hidden details.
    setPermissions(fullPermissions, restrictedUserId);
    const restricted = await listClientTimeline(context.clientId, { limit: 50 });
    expect('events' in restricted).toBe(true);
    const restrictedJson = JSON.stringify(restricted);
    for (const hiddenValue of [
      hiddenOpenRmaId,
      hiddenClosedRmaId,
      'REF-SECRET-A2',
      'REF-SECRET-A2-CLOSED',
      'Hidden asset open reason',
      'Hidden asset closed reason',
      'Secret Appliance',
      'Secret Firewall',
    ]) {
      expect(restrictedJson, hiddenValue).not.toContain(hiddenValue);
    }
    if ('events' in restricted) {
      expect(restricted.events.map((event) => event.id)).toEqual([
        `rma_cases:${visibleRmaId}:closed`,
        `rma_cases:${visibleRmaId}`,
      ]);
      expect(restricted.events[0]).toMatchObject({
        type: 'rma_closed',
        refId: visibleRmaId,
        refLabel: 'REF-VISIBLE-A1',
        summary: 'Visible asset failure',
      });
    }
  });

  it('T010: refills timeline pages across dropped hidden RMA rows without holes or premature truncation', async () => {
    const fullPermissions: Array<[string, string]> = [...ALL_READ, ['asset', 'read']];
    const restrictedUserId = await seedInternalUser('refill-user');
    await publishAssetBundle(restrictedUserId, [
      { resource_type: 'asset', action: 'read', template_key: 'own' },
    ]);

    const visibleAssetId = await seedAsset({
      name: 'Refill Visible Asset',
      serialNumber: 'SN-REFILL-VIS',
    });
    const hiddenAssetId = await seedAsset({
      name: 'Refill Hidden Asset',
      serialNumber: 'SN-REFILL-HID',
    });
    await context.db('asset_associations').insert({
      tenant: context.tenantId,
      asset_id: visibleAssetId,
      entity_id: restrictedUserId,
      entity_type: 'user',
      created_by: context.userId,
    });

    const sharedServiceId = await createTestService(context, {
      service_name: 'Refill Hardware',
      service_id: randomUUID(),
      default_rate: 15000,
    });

    // Older visible non-RMA events (tickets).
    const ticket1Id = await seedTicket({
      ticketNumber: 'T010-1',
      title: 'Older visible ticket 1',
      enteredAt: at(10),
    });
    const ticket2Id = await seedTicket({
      ticketNumber: 'T010-2',
      title: 'Older visible ticket 2',
      enteredAt: at(20),
    });

    // Older visible RMA events on A_visible (2 RMAs => 4 events: 2 opened, 2 closed).
    const visRma1Id = await seedRma({
      assetId: visibleAssetId,
      serviceId: sharedServiceId,
      rmaReference: 'REF-VIS-PAGE-1',
      openedAt: at(30),
      closedAt: at(40),
      status: 'closed',
    });
    const visRma2Id = await seedRma({
      assetId: visibleAssetId,
      serviceId: sharedServiceId,
      rmaReference: 'REF-VIS-PAGE-2',
      openedAt: at(50),
      closedAt: at(60),
      status: 'closed',
    });

    // Seed 55 newer hidden RMAs (exceeding the 50-row batch size to exercise multi-batch cursor advancement,
    // including shared timestamps to exercise tie-breaking on event ID).
    const hiddenRmaIds: string[] = [];
    const hiddenRows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 55; i += 1) {
      const rmaId = randomUUID();
      hiddenRmaIds.push(rmaId);
      const openedAt = at(100 + Math.floor(i / 2));
      const closedAt = at(200 + Math.floor(i / 2));
      hiddenRows.push({
        tenant: context.tenantId,
        rma_id: rmaId,
        rma_type: 'standard',
        rma_number: `RMA-H${rmaId.slice(0, 8)}`,
        service_id: sharedServiceId,
        client_id: context.clientId,
        asset_id: hiddenAssetId,
        rma_reference: `REF-HID-BATCH-${i}`,
        reason: `Hidden batch reason ${i}`,
        status: 'closed',
        opened_at: openedAt,
        closed_at: closedAt,
        created_by: context.userId,
        created_at: openedAt,
        updated_at: closedAt,
      });
    }
    await context.db('rma_cases').insert(hiddenRows);

    setPermissions(fullPermissions, restrictedUserId);

    // 1. Unfiltered pagination with limit = 3 across 6 total visible events (4 RMA + 2 ticket).
    const expectedAllIds = [
      `rma_cases:${visRma2Id}:closed`,
      `rma_cases:${visRma2Id}`,
      `rma_cases:${visRma1Id}:closed`,
      `rma_cases:${visRma1Id}`,
      `tickets:${ticket2Id}`,
      `tickets:${ticket1Id}`,
    ];

    const page1 = await listClientTimeline(context.clientId, { limit: 3 });
    expect('events' in page1).toBe(true);
    if (!('events' in page1)) return;
    expect(page1.events).toHaveLength(3);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await listClientTimeline(context.clientId, { limit: 3, cursor: page1.nextCursor });
    expect('events' in page2).toBe(true);
    if (!('events' in page2)) return;
    expect(page2.events).toHaveLength(3);
    expect(page2.nextCursor).toBeNull();

    const combinedIds = [...page1.events, ...page2.events].map((event) => event.id);
    expect(new Set(combinedIds).size).toBe(combinedIds.length);
    expect(combinedIds).toEqual(expectedAllIds);

    const combinedJson = JSON.stringify([page1, page2]);
    expect(combinedJson).not.toContain('REF-HID-BATCH-');
    expect(combinedJson).not.toContain(hiddenRmaIds[0]);

    // 2. RMA-only filter pagination with limit = 3 across 4 visible RMA events.
    const rmaPage1 = await listClientTimeline(context.clientId, {
      limit: 3,
      types: ['rma_opened', 'rma_closed'],
    });
    expect('events' in rmaPage1).toBe(true);
    if (!('events' in rmaPage1)) return;
    expect(rmaPage1.events).toHaveLength(3);
    expect(rmaPage1.nextCursor).toEqual(expect.any(String));

    const rmaPage2 = await listClientTimeline(context.clientId, {
      limit: 3,
      cursor: rmaPage1.nextCursor,
      types: ['rma_opened', 'rma_closed'],
    });
    expect('events' in rmaPage2).toBe(true);
    if (!('events' in rmaPage2)) return;
    expect(rmaPage2.events).toHaveLength(1);
    expect(rmaPage2.nextCursor).toBeNull();

    const combinedRmaIds = [...rmaPage1.events, ...rmaPage2.events].map((event) => event.id);
    expect(new Set(combinedRmaIds).size).toBe(combinedRmaIds.length);
    expect(combinedRmaIds).toEqual(expectedAllIds.slice(0, 4));
  });

  it('T011: handles unlinked RMAs, reassigned assets, and missing inventory:read in client timeline', async () => {
    const fullPermissions: Array<[string, string]> = [...ALL_READ, ['asset', 'read']];
    const otherClientId = await seedOtherClient('Timeline Other Client');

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

    await seedTicket({
      ticketNumber: 'T011-TICKET',
      title: 'Visible non-inventory ticket',
      enteredAt: at(5),
    });

    // 1. Unlinked RMA (asset_id = null).
    const unlinkedRmaId = await seedRma({
      assetId: null,
      rmaReference: 'REF-TL-UNLINKED',
      openedAt: at(10),
      closedAt: at(15),
      status: 'closed',
    });

    setPermissions(fullPermissions, ownRestrictedUserId);
    const ownUnlinked = await listClientTimeline(context.clientId, {
      limit: 20,
      types: ['rma_opened', 'rma_closed'],
    });
    expect('events' in ownUnlinked).toBe(true);
    if ('events' in ownUnlinked) {
      expect(ownUnlinked.events.map((event) => event.id)).toEqual([
        `rma_cases:${unlinkedRmaId}:closed`,
        `rma_cases:${unlinkedRmaId}`,
      ]);
    }

    setPermissions(fullPermissions, otherClientAssetsUserId);
    const otherClientUnlinked = await listClientTimeline(context.clientId, {
      limit: 20,
      types: ['rma_opened', 'rma_closed'],
    });
    expect(JSON.stringify(otherClientUnlinked)).not.toContain(unlinkedRmaId);
    expect(JSON.stringify(otherClientUnlinked)).not.toContain('REF-TL-UNLINKED');
    if ('events' in otherClientUnlinked) {
      expect(otherClientUnlinked.events).toEqual([]);
    }

    // 2. Reassigned asset (assets.client_id moved to otherClientId while rma_cases.client_id stays C1).
    const movableAssetId = await seedAsset({
      name: 'Timeline Movable Asset',
      serialNumber: 'SN-TL-MOVE',
    });
    const movedRmaId = await seedRma({
      assetId: movableAssetId,
      rmaReference: 'REF-TL-MOVED',
      openedAt: at(20),
      closedAt: at(25),
      status: 'closed',
    });

    setPermissions(fullPermissions, c1AssetOperatorUserId);
    const beforeMove = await listClientTimeline(context.clientId, {
      limit: 20,
      types: ['rma_opened', 'rma_closed'],
    });
    if ('events' in beforeMove) {
      expect(beforeMove.events.map((event) => event.refId)).toContain(movedRmaId);
    }

    await context.db('assets')
      .where({ tenant: context.tenantId, asset_id: movableAssetId })
      .update({ client_id: otherClientId });

    const afterMove = await listClientTimeline(context.clientId, {
      limit: 20,
      types: ['rma_opened', 'rma_closed'],
    });
    expect(JSON.stringify(afterMove)).not.toContain(movedRmaId);
    expect(JSON.stringify(afterMove)).not.toContain('REF-TL-MOVED');
    if ('events' in afterMove) {
      expect(afterMove.events.map((event) => event.refId)).not.toContain(movedRmaId);
    }

    // 3. Missing inventory:read hides rma_opened and rma_closed while keeping tickets.
    setPermissions([
      ['client', 'read'],
      ['ticket', 'read'],
      ['asset', 'read'],
    ], context.userId);
    const noInventory = await listClientTimeline(context.clientId, { limit: 20 });
    if ('events' in noInventory) {
      expect(noInventory.events.some((event) => event.type === 'ticket_opened')).toBe(true);
      expect(noInventory.events.some((event) => event.type === 'rma_opened' || event.type === 'rma_closed')).toBe(false);
    }
  });
});
