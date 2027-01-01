import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { coManagedSeatParticipants } from '@alga-psa/co-managed/seatCapability';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { contactGroupIds, setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';
import {
  assignServiceTaxRate,
  createFixedPlanAssignment,
  createTestService,
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
  setupClientTaxConfiguration,
  unwrapInvoiceResult,
  generateInvoiceForCycle,
} from '../../../test-utils/billingTestHelpers';
import {
  createBillingProfile,
  ensureDefaultBillingProfile,
  seedBillingCycle,
} from '../../../test-utils/billingProfileTestHelpers';

/**
 * Merging a client into a parent as a billing profile — against a real database.
 *
 * The engine's unit tests prove which tables it writes. What only a real
 * database can prove is the part the feature exists for: that absorbing a client
 * does not disturb the parent's money, that the absorbed client's own billing
 * keeps producing the same invoice from the other side of the merge, and that
 * the portal grant a site manager holds means the same thing before and after.
 * Those are TM010, TM011 and TM012. TM016 covers the other thing only a real
 * database has: the partial unique indexes a merge collides with — two clients
 * that each have a logo.
 *
 * The nullable-profile history case is here rather than only in the unit tests
 * on purpose: `invoices`, `transactions` and `credit_tracking` allow a null
 * `billing_profile_id` by design (20260818050000, 20260818060000) and live write
 * paths still produce one, so the fixture inserts exactly what a sales-order
 * invoice and a credit transfer leave behind and the real schema accepts it.
 */

// The billing engine resolves its own knex and tenant; the fixture's connection
// has to be what it finds.
vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    // A *real* transaction when handed the root connection, unlike the
    // pass-through most billing suites use: the one-default-profile-per-client
    // guard is a DEFERRABLE INITIALLY DEFERRED constraint trigger
    // (20260817000000), so a merge that auto-commits statement by statement
    // trips it halfway through on a state production never commits.
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => {
      const candidate = knexOrTrx as unknown as Knex.Transaction;
      if (typeof (candidate as { isCompleted?: unknown }).isCompleted === 'function') {
        return callback(candidate);
      }
      return knexOrTrx.transaction((trx) => callback(trx));
    }),
    requireTenantId: vi.fn(async () => tenantId),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        { user_id: userId, tenant: tenantId, roles: [{ role_name: 'Admin' }] } as any,
        { tenant: tenantId },
        ...args,
      ),
}));

// The merge server action is wrapped in the real withAuth; this keeps its
// permission gate and its user/tenant resolution wired to setupCommonMocks.
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => {}),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

/** The workflow events published so far, read off the mock itself. */
async function publishedWorkflowEvents(): Promise<Array<{ eventType: string; payload: any }>> {
  const { publishWorkflowEvent } = await import('@alga-psa/event-bus/publishers');
  return vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event as any);
}

const HOOK_TIMEOUT = 300_000;

// The lines bill in arrears, so the January cycle bills December and the
// February cycle bills January.
const DECEMBER_START = '2024-12-01';
const JANUARY_START = '2025-01-01';
const FEBRUARY_START = '2025-02-01';
const MARCH_START = '2025-03-01';
const FIXED_RATE_CENTS = 25000;

let db: Knex;
let tenantId: string;
let userId: string;

let finalizeInvoice: typeof import('@alga-psa/billing/actions/invoiceModification')['finalizeInvoice'];
let syncRecurringServicePeriodsForContractLine:
  typeof import('@alga-psa/billing/actions/recurringServicePeriodSync')['syncRecurringServicePeriodsForContractLine'];
let executeClientMerge: typeof import('@alga-psa/clients/lib/clientMergeEngine')['executeClientMerge'];
let previewClientMerge: typeof import('@alga-psa/clients/lib/clientMergeEngine')['previewClientMerge'];
let mergeClientIntoParent: typeof import('@alga-psa/clients/actions/clientMergeActions')['mergeClientIntoParent'];
let getClientContactVisibilityContext:
  typeof import('@alga-psa/tickets/lib/clientPortalVisibility.server')['getClientContactVisibilityContext'];
let applyTicketVisibilityFilter:
  typeof import('@alga-psa/tickets/lib/clientPortalVisibility')['applyTicketVisibilityFilter'];

function table(name: string) {
  return tenantDb(db, tenantId).table(name);
}

function tenantsUnscoped() {
  return tenantDb(db, tenantId).unscoped('tenants', 'test fixture creates tenant rows');
}

async function seedClient(name: string): Promise<string> {
  const clientId = uuidv4();
  await table('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: name,
    billing_cycle: 'monthly',
    is_tax_exempt: false,
    billing_email: `billing-${clientId.slice(0, 8)}@merge.test`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await table('client_locations').insert({
    location_id: uuidv4(),
    tenant: tenantId,
    client_id: clientId,
    location_name: 'Billing',
    address_line1: '1 Merge Way',
    city: 'Testville',
    state_province: 'NY',
    postal_code: '10001',
    country_code: 'US',
    country_name: 'United States',
    email: `billing-${clientId.slice(0, 8)}@merge.test`,
    is_default: true,
    is_billing_address: true,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await setupClientTaxConfiguration({ db, tenantId, clientId } as any, {
    regionCode: 'US-NY',
    regionName: 'New York',
    description: 'New York Tax',
    startDate: '2024-01-01T00:00:00.000Z',
    taxPercentage: 8.875,
  });
  return clientId;
}

/** A fixed monthly line, with its recurring service periods materialized. */
async function seedFixedLine(
  clientId: string,
  serviceName: string,
  options: { startDate?: string; endDate?: string | null } = {},
): Promise<{ contractLineId: string; clientContractId: string }> {
  const context = { db, tenantId, clientId } as any;
  const serviceId = await createTestService(context, {
    service_name: serviceName,
    billing_method: 'fixed',
    default_rate: FIXED_RATE_CENTS,
    unit_of_measure: 'month',
    tax_region: 'US-NY',
  });
  await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });

  const line = await createFixedPlanAssignment(context, serviceId, {
    planName: serviceName,
    billingFrequency: 'monthly',
    baseRateCents: FIXED_RATE_CENTS,
    startDate: options.startDate ?? DECEMBER_START,
    endDate: options.endDate ?? null,
    billingTiming: 'arrears',
    clientId,
    enableProration: false,
  });
  // Generation refuses to bill a window with no materialized service periods.
  await db.transaction(async (trx) => {
    await syncRecurringServicePeriodsForContractLine(trx, {
      tenant: tenantId,
      contractLineId: line.contractLineId,
      sourceRunPrefix: 'client-merge',
    });
  });
  return { contractLineId: line.contractLineId, clientContractId: line.clientContractId };
}

async function seedCycle(clientId: string, start: string, end: string, billingProfileId?: string): Promise<string> {
  const cycleId = uuidv4();
  await seedBillingCycle(db, tenantId, {
    billing_cycle_id: cycleId,
    tenant: tenantId,
    client_id: clientId,
    ...(billingProfileId ? { billing_profile_id: billingProfileId } : {}),
    billing_cycle: 'monthly',
    effective_date: `${start}T00:00:00Z`,
    period_start_date: `${start}T00:00:00Z`,
    period_end_date: `${end}T00:00:00Z`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return cycleId;
}

/**
 * The money an invoice represents, with everything nondeterministic removed:
 * ids, invoice numbers and now()-derived dates are excluded rather than pinned,
 * so a diff is always a change in what was billed.
 */
async function invoiceMoneyProjection(invoiceId: string): Promise<string> {
  const invoice = await table('invoices').where({ invoice_id: invoiceId }).first();
  if (!invoice) throw new Error(`invoice ${invoiceId} not found`);
  const charges = await table('invoice_charges').where({ invoice_id: invoiceId });
  return JSON.stringify(
    {
      status: String(invoice.status),
      invoice_type: String(invoice.invoice_type),
      currency_code: String(invoice.currency_code),
      subtotal: Number(invoice.subtotal ?? 0),
      tax: Number(invoice.tax ?? 0),
      total_amount: Number(invoice.total_amount ?? 0),
      credit_applied: Number(invoice.credit_applied ?? 0),
      charges: [...charges]
        .sort((left, right) => String(left.description).localeCompare(String(right.description), 'en'))
        .map((charge) => ({
          description: String(charge.description),
          quantity: String(charge.quantity),
          unit_price: Number(charge.unit_price ?? 0),
          net_amount: Number(charge.net_amount ?? 0),
          tax_amount: Number(charge.tax_amount ?? 0),
          tax_rate: String(charge.tax_rate),
          tax_region: charge.tax_region ?? null,
        })),
    },
    null,
    2,
  );
}

/** A client avatar, as entityImageService files one: a document plus a flagged association. */
async function seedLogo(clientId: string, fileName: string, variant: string): Promise<string> {
  const documentId = uuidv4();
  await table('documents').insert({
    tenant: tenantId,
    document_id: documentId,
    document_name: fileName,
    user_id: userId,
    created_by: userId,
    mime_type: 'image/png',
    entered_at: db.fn.now(),
  });
  await table('document_associations').insert({
    tenant: tenantId,
    association_id: uuidv4(),
    document_id: documentId,
    entity_id: clientId,
    entity_type: 'client',
    is_entity_logo: true,
    entity_logo_variant: variant,
  });
  return documentId;
}

async function visibleTicketIds(contactId: string): Promise<string[]> {
  return db.transaction(async (trx) => {
    const visibility = await getClientContactVisibilityContext(trx, tenantId, contactId);
    const query = tenantDb(trx, tenantId).table('tickets as t')
      .where({ 't.client_id': visibility.clientId })
      .select('t.ticket_id');
    applyTicketVisibilityFilter(query, visibility, {
      boardColumn: 't.board_id',
      contactColumn: 't.contact_name_id',
      billingProfileColumn: 't.billing_profile_id',
    });
    const rows = await query;
    return rows.map((row: { ticket_id: string }) => row.ticket_id).sort();
  });
}

describe('client merge into a billing profile (TM010, TM011, TM012, TM016)', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    // A dedicated database: the shared `test_database` is recreated by every
    // other integration suite, which would drop this suite's connection.
    db = await createTestDbConnection({ databaseName: 'test_db_client_merge' });
    // The seat-arrangement merge guard asks the co-managed-seat capability first, as the server
    // registers it at boot. Point its resolver at this suite's database and cache no verdict, so a
    // tenant that gains its first arrangement mid-suite is served from that step on.
    registerCapabilityParticipation('co-managed-seat', ({ tenantIds }) => coManagedSeatParticipants(tenantIds, db));
    process.env.CAPABILITY_CACHE_TTL_MS = '0';

    tenantId = uuidv4();
    await tenantsUnscoped().insert({
      tenant: tenantId,
      client_name: 'Client Merge Fixture',
      email: `merge-${tenantId.slice(0, 8)}@merge.test`,
    });

    userId = uuidv4();
    await table('users').insert({
      user_id: userId,
      tenant: tenantId,
      username: 'client-merge-tester',
      email: 'client-merge@merge.test',
      hashed_password: 'test_hash',
      first_name: 'Merge',
      last_name: 'Tester',
      user_type: 'internal',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
    await ensureDefaultBillingSettings({ db, tenantId } as any);
    await ensureClientPlanBundlesTable({ db, tenantId } as any);

    ({ finalizeInvoice } = await import('@alga-psa/billing/actions/invoiceModification'));
    ({ syncRecurringServicePeriodsForContractLine } = await import(
      '@alga-psa/billing/actions/recurringServicePeriodSync'
    ));
    ({ executeClientMerge, previewClientMerge } = await import('@alga-psa/clients/lib/clientMergeEngine'));
    ({ mergeClientIntoParent } = await import('@alga-psa/clients/actions/clientMergeActions'));
    ({ getClientContactVisibilityContext } = await import(
      '@alga-psa/tickets/lib/clientPortalVisibility.server'
    ));
    ({ applyTicketVisibilityFilter } = await import('@alga-psa/tickets/lib/clientPortalVisibility'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    delete process.env.CAPABILITY_CACHE_TTL_MS;
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('TM010: carries the whole billing history across, including rows that never had a profile', async () => {
    const target = await seedClient('History Group');
    const source = await seedClient('History North');
    const targetDefault = await ensureDefaultBillingProfile({ db, tenantId }, target);
    const sourceDefault = await ensureDefaultBillingProfile({ db, tenantId }, source);
    const sourceSite = await createBillingProfile({ db, tenantId }, source, 'North Plant');

    // A profile-attributed invoice, produced by the real engine.
    await seedFixedLine(source, 'History Monitoring');
    const attributedCycle = await seedCycle(source, JANUARY_START, FEBRUARY_START, sourceDefault);
    const attributed = unwrapInvoiceResult<{ invoice_id: string }>(await generateInvoiceForCycle(attributedCycle));

    // What a sales order leaves behind: an invoice and its ledger transaction
    // with no profile at all (salesOrderInvoicingActions), plus a transferred
    // credit (creditActions). Nullable by design on these three tables.
    const orphanInvoiceId = uuidv4();
    await table('invoices').insert({
      tenant: tenantId,
      invoice_id: orphanInvoiceId,
      client_id: source,
      invoice_number: `MERGE-SO-${orphanInvoiceId.slice(0, 8)}`,
      invoice_date: `${JANUARY_START}T00:00:00Z`,
      due_date: `${FEBRUARY_START}T00:00:00Z`,
      subtotal: 10000,
      tax: 0,
      total_amount: 10000,
      status: 'draft',
      billing_profile_id: null,
    });
    const transferTransactionId = uuidv4();
    await table('transactions').insert({
      tenant: tenantId,
      transaction_id: transferTransactionId,
      client_id: source,
      type: 'credit_transfer',
      amount: 5000,
      billing_profile_id: null,
    });
    const transferCreditId = uuidv4();
    await table('credit_tracking').insert({
      tenant: tenantId,
      credit_id: transferCreditId,
      client_id: source,
      transaction_id: transferTransactionId,
      amount: 5000,
      remaining_amount: 5000,
      billing_profile_id: null,
    });

    // An unattributed ticket and a domain, to show the operational side moves.
    const ticketId = uuidv4();
    await table('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `MERGE-T-${ticketId.slice(0, 8)}`,
      title: 'Unattributed work',
      client_id: source,
      billing_profile_id: null,
      entered_at: db.fn.now(),
    });
    await table('client_inbound_email_domains').insert({
      tenant: tenantId,
      id: uuidv4(),
      client_id: source,
      domain: `north-${source.slice(0, 8)}.test`,
    });

    const preview = await db.transaction((trx) =>
      previewClientMerge(trx, tenantId, { sourceClientId: source, targetClientId: target }));
    expect(preview.blockers).toEqual([]);
    expect(preview.counts.invoice).toBe(2);
    expect(preview.counts.credit).toBe(1);

    // Driven through the server action rather than the engine, so the
    // permission gate, the CLIENT_MERGED publish and the audit row are all on
    // the path this asserts.
    const actionResult = await mergeClientIntoParent({ sourceClientId: source, targetClientId: target });
    if (!actionResult || !('mergeId' in (actionResult as Record<string, unknown>))) {
      throw new Error(`merge refused: ${JSON.stringify(actionResult)}`);
    }
    const result = actionResult as Awaited<ReturnType<typeof executeClientMerge>>;

    // The dry run and the merge agree — the preview counted by client, and with
    // the nulls stamped that is exactly what moved.
    expect(result.counts.invoice).toBe(preview.counts.invoice);
    expect(result.counts.credit).toBe(preview.counts.credit);

    // Profiles keep their ids, lose their default status, and the source's
    // default takes the source client's name.
    const movedProfiles = await table('client_billing_profiles')
      .whereIn('billing_profile_id', [sourceDefault, sourceSite]);
    expect(movedProfiles.map((row: any) => row.client_id)).toEqual([target, target]);
    expect(movedProfiles.every((row: any) => row.is_default === false)).toBe(true);
    expect(movedProfiles.find((row: any) => row.billing_profile_id === sourceDefault)?.name)
      .toBe('History North');

    // Nothing billing-related is left pointing at the tombstone, and the rows
    // that had no profile now name the moved default rather than the parent's.
    expect(await table('invoices').where({ client_id: source })).toEqual([]);
    expect(await table('transactions').where({ client_id: source })).toEqual([]);
    expect(await table('credit_tracking').where({ client_id: source })).toEqual([]);
    for (const [tableName, column, id] of [
      ['invoices', 'invoice_id', orphanInvoiceId],
      ['transactions', 'transaction_id', transferTransactionId],
      ['credit_tracking', 'credit_id', transferCreditId],
    ] as const) {
      expect(await table(tableName).where({ [column]: id }).first()).toMatchObject({
        client_id: target,
        billing_profile_id: sourceDefault,
      });
    }
    // The attributed invoice keeps the profile it was produced against.
    expect(await table('invoices').where({ invoice_id: attributed.invoice_id }).first()).toMatchObject({
      client_id: target,
      billing_profile_id: sourceDefault,
    });
    // And the target's own default profile was not the destination of any of it.
    expect(await table('invoices').where({ billing_profile_id: targetDefault })).toEqual([]);

    expect(await table('tickets').where({ ticket_id: ticketId }).first()).toMatchObject({
      client_id: target,
      billing_profile_id: sourceDefault,
    });
    expect(await table('client_inbound_email_domains').where({ client_id: source })).toEqual([]);

    // The archived shell keeps exactly one default profile (F002) and points at
    // its target; the audit row and the workflow event record the merge.
    const shellProfiles = await table('client_billing_profiles').where({ client_id: source });
    expect(shellProfiles).toHaveLength(1);
    expect(shellProfiles[0]).toMatchObject({ is_default: true, is_system_managed_default: true });
    expect(await table('clients').where({ client_id: source }).first()).toMatchObject({
      is_inactive: true,
      merged_into_client_id: target,
    });
    const audit = await table('client_merges').where({ merge_id: result.mergeId }).first();
    expect(audit).toMatchObject({
      source_client_id: source,
      target_client_id: target,
      source_client_name: 'History North',
      strategy: 'merge_into_billing_profile',
      merged_by: userId,
    });
    const events = await publishedWorkflowEvents();
    expect(events.map((event) => event.eventType)).toContain('CLIENT_MERGED');
    expect(events.find((event) => event.eventType === 'CLIENT_MERGED')?.payload).toMatchObject({
      sourceClientId: source,
      targetClientId: target,
    });

    // Re-merging the tombstone is refused.
    await expect(db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target })))
      .rejects.toThrow(/already been merged/);
  }, HOOK_TIMEOUT);

  it('TM011: the parent\'s invoice is unchanged and a moved cycle regenerates the same invoice', async () => {
    const target = await seedClient('Billing Group');
    const source = await seedClient('Billing North');
    const sourceDefault = await ensureDefaultBillingProfile({ db, tenantId }, source);
    await ensureDefaultBillingProfile({ db, tenantId }, target);

    // The parent's line ends with January, so it is active for the January
    // cycle below and has nothing left for the February one. Per-profile
    // invoicing is off by default, so a parent charge leaking into the moved
    // cycle's invoice would surface both as a projection diff and as a charge
    // carrying the parent's profile.
    await seedFixedLine(target, 'Group Oversight', { endDate: '2025-01-31' });
    await seedFixedLine(source, 'North Monitoring');

    const parentCycle = await seedCycle(target, JANUARY_START, FEBRUARY_START);
    const parentInvoice = unwrapInvoiceResult<{ invoice_id: string }>(await generateInvoiceForCycle(parentCycle));
    expect(await finalizeInvoice(parentInvoice.invoice_id)).toEqual({ success: true });
    const parentBefore = await invoiceMoneyProjection(parentInvoice.invoice_id);

    // The absorbed client's own January invoice, produced before the merge.
    const sourceJanuaryCycle = await seedCycle(source, JANUARY_START, FEBRUARY_START, sourceDefault);
    const sourceInvoice = unwrapInvoiceResult<{ invoice_id: string }>(await generateInvoiceForCycle(sourceJanuaryCycle));
    const sourceBefore = await invoiceMoneyProjection(sourceInvoice.invoice_id);

    // An open cycle, which the merge moves intact rather than refusing.
    const sourceFebruaryCycle = await seedCycle(source, FEBRUARY_START, MARCH_START, sourceDefault);

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    // T013-shaped invariant: absorbing a client rewrites none of the parent's
    // money.
    expect(await invoiceMoneyProjection(parentInvoice.invoice_id)).toBe(parentBefore);

    // The moved cycle still belongs to the profile it was created for, and
    // billing it produces the same invoice the pre-merge cycle produced.
    expect(await table('client_billing_cycles').where({ billing_cycle_id: sourceFebruaryCycle }).first())
      .toMatchObject({ client_id: target, billing_profile_id: sourceDefault });

    const regenerated = unwrapInvoiceResult<{ invoice_id: string }>(await generateInvoiceForCycle(sourceFebruaryCycle));
    expect(await invoiceMoneyProjection(regenerated.invoice_id)).toBe(sourceBefore);
    expect(await table('invoices').where({ invoice_id: regenerated.invoice_id }).first()).toMatchObject({
      client_id: target,
      billing_profile_id: sourceDefault,
    });
    // Every charge on it is attributed to the absorbed client's segment, not to
    // the parent's default profile.
    const charges = await table('invoice_charges').where({ invoice_id: regenerated.invoice_id });
    expect(charges.length).toBeGreaterThan(0);
    expect(charges.every((charge: any) => charge.billing_profile_id === sourceDefault)).toBe(true);
  }, HOOK_TIMEOUT);

  it('TM012: a granted profile manager keeps the profile\'s tickets, and no more, across the merge', async () => {
    const target = await seedClient('Portal Group');
    const source = await seedClient('Portal North');
    const sourceDefault = await ensureDefaultBillingProfile({ db, tenantId }, source);
    const targetDefault = await ensureDefaultBillingProfile({ db, tenantId }, target);
    const sourceSite = await createBillingProfile({ db, tenantId }, source, 'Portal Plant');

    const boardId = uuidv4();
    await table('boards').insert({
      tenant: tenantId,
      board_id: boardId,
      board_name: 'Portal Support',
      client_portal_visible: true,
    });

    // Own-tickets scope: what almost every portal user has.
    const groupId = uuidv4();
    await table('client_portal_visibility_groups').insert({
      tenant: tenantId,
      group_id: groupId,
      client_id: source,
      name: 'Site staff',
      ticket_scope: 'contact',
    });
    await table('client_portal_visibility_group_boards').insert({
      tenant: tenantId,
      group_id: groupId,
      board_id: boardId,
    });

    const manager = uuidv4();
    const colleague = uuidv4();
    await table('contacts').insert([
      {
        tenant: tenantId,
        contact_name_id: manager,
        client_id: source,
        full_name: 'Dana Manager',
        email: `dana-${manager.slice(0, 8)}@merge.test`,
        is_client_admin: false,
      },
      {
        tenant: tenantId,
        contact_name_id: colleague,
        client_id: source,
        full_name: 'Eli Colleague',
        email: `eli-${colleague.slice(0, 8)}@merge.test`,
        is_client_admin: false,
      },
    ]);

    // The manager is in a second, non-limiting group whose name the target already uses.
    const approversId = uuidv4();
    await table('client_portal_visibility_groups').insert([
      { tenant: tenantId, group_id: approversId, client_id: source, name: 'Approvers', limits_portal_visibility: false },
      { tenant: tenantId, group_id: uuidv4(), client_id: target, name: 'Approvers', limits_portal_visibility: false },
    ]);
    await setContactGroups(db, tenantId, manager, groupId, approversId);
    await setContactGroups(db, tenantId, colleague, groupId);

    const ownTicket = uuidv4();
    const profileTicket = uuidv4();
    const otherProfileTicket = uuidv4();
    const parentTicket = uuidv4();
    await table('tickets').insert([
      {
        tenant: tenantId,
        ticket_id: ownTicket,
        ticket_number: `PORTAL-OWN-${ownTicket.slice(0, 8)}`,
        title: 'Dana own ticket',
        client_id: source,
        contact_name_id: manager,
        contact_group_id: approversId,
        board_id: boardId,
        billing_profile_id: sourceDefault,
        entered_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        ticket_id: profileTicket,
        ticket_number: `PORTAL-SEG-${profileTicket.slice(0, 8)}`,
        title: 'Colleague ticket on the managed profile',
        client_id: source,
        contact_name_id: colleague,
        board_id: boardId,
        billing_profile_id: sourceDefault,
        entered_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        ticket_id: otherProfileTicket,
        ticket_number: `PORTAL-OTH-${otherProfileTicket.slice(0, 8)}`,
        title: 'Colleague ticket on another profile',
        client_id: source,
        contact_name_id: colleague,
        board_id: boardId,
        billing_profile_id: sourceSite,
        entered_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        ticket_id: parentTicket,
        ticket_number: `PORTAL-PAR-${parentTicket.slice(0, 8)}`,
        title: 'Parent client ticket',
        client_id: target,
        board_id: boardId,
        billing_profile_id: targetDefault,
        entered_at: db.fn.now(),
      },
    ]);

    // The grant: opt-in, and only for one profile.
    await table('billing_profile_contacts').insert({
      tenant: tenantId,
      billing_profile_id: sourceDefault,
      contact_name_id: manager,
      is_manager: true,
      can_view_profile_tickets: true,
    });

    expect(await visibleTicketIds(manager)).toEqual([ownTicket, profileTicket].sort());
    // No grant: own tickets only, which is every other portal user.
    expect(await visibleTicketIds(colleague)).toEqual([profileTicket, otherProfileTicket].sort());

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    // Same two tickets after the merge: the grant follows the profile, and it
    // does not widen to the parent's own ticket.
    expect(await visibleTicketIds(manager)).toEqual([ownTicket, profileTicket].sort());
    expect(await visibleTicketIds(manager)).not.toContain(parentTicket);
    // Both groups moved with their members, the colliding one under a new name.
    expect(await contactGroupIds(db, tenantId, manager)).toEqual([groupId, approversId].sort());
    const moved = await table('client_portal_visibility_groups').where({ client_id: target }).pluck('group_id');
    expect(moved).toEqual(expect.arrayContaining([groupId, approversId]));
    expect(await table('client_portal_visibility_groups').where({ client_id: source })).toEqual([]);
    // The ticket stays shared with the group that moved.
    expect(await table('tickets').where({ ticket_id: ownTicket }).first('client_id', 'contact_group_id'))
      .toEqual({ client_id: target, contact_group_id: approversId });
    expect(await visibleTicketIds(colleague)).toEqual([profileTicket, otherProfileTicket].sort());
  }, HOOK_TIMEOUT);

  it('moves the call ledger with its client so future elements use the surviving client', async () => {
    const target = await seedClient('Phone Group');
    const source = await seedClient('Phone North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);
    await table('telephony_call_records').insert({
      tenant: tenantId, provider: 'zoom-phone', provider_call_id: source,
      direction: 'inbound', match_status: 'matched', matched_client_id: source,
    });
    const input = { sourceClientId: source, targetClientId: target };
    const { counts } = await db.transaction(trx => previewClientMerge(trx, tenantId, input));
    expect(Object.entries(counts).filter(([label]) => label.endsWith('call record')))
      .toEqual([['telephony call record', 1]]);
    await db.transaction(trx => executeClientMerge(trx, tenantId, userId, input));
    expect(await table('telephony_call_records').where({ provider_call_id: source }).first())
      .toMatchObject({ matched_client_id: target });
  }, HOOK_TIMEOUT);

  it('TM016: merges two clients that both have a logo, and the target keeps its own', async () => {
    const target = await seedClient('Logo Group');
    const source = await seedClient('Logo North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const sourceLogo = await seedLogo(source, 'north-logo.png', 'default');
    const targetLogo = await seedLogo(target, 'group-logo.png', 'default');
    // A wide variant only the absorbed client has: a different slot in
    // uq_document_associations_single_true_logo, so it is free to arrive.
    const sourceWideLogo = await seedLogo(source, 'north-wide.png', 'wide');

    // Both logos are `is_entity_logo` rows on their own client, which is the
    // state that used to abort the merge with "duplicate key value violates
    // unique constraint uq_document_associations_single_true_logo".
    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    const associations = await table('document_associations').where({ entity_id: target });
    expect(associations.map((row: any) => row.document_id).sort())
      .toEqual([sourceLogo, targetLogo, sourceWideLogo].sort());
    // The target's branding is untouched and the absorbed one arrives as a
    // plain document that can be re-flagged from the UI.
    expect(associations.find((row: any) => row.document_id === targetLogo))
      .toMatchObject({ is_entity_logo: true, entity_logo_variant: 'default' });
    expect(associations.find((row: any) => row.document_id === sourceLogo))
      .toMatchObject({ is_entity_logo: false });
    expect(associations.find((row: any) => row.document_id === sourceWideLogo))
      .toMatchObject({ is_entity_logo: true, entity_logo_variant: 'wide' });
  }, HOOK_TIMEOUT);

  it('TM020: moves recurring ticket enrolments and run history; a shared definition keeps the target\'s enrolment', async () => {
    const target = await seedClient('Recurring Group');
    const source = await seedClient('Recurring North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const seedDefinition = async (name: string): Promise<string> => {
      const definitionId = uuidv4();
      await table('recurring_ticket_definitions').insert({
        tenant: tenantId,
        definition_id: definitionId,
        name,
        title_template: `${name} — {{month}}`,
        board_id: uuidv4(),
        priority_id: uuidv4(),
        recurrence: JSON.stringify({ frequency: 'monthly', interval: 1, on: { type: 'dayOfMonth', day: 1 }, end: { type: 'never' } }),
        start_date: '2026-01-01',
      });
      return definitionId;
    };
    const enrol = async (definitionId: string, clientId: string): Promise<string> => {
      const definitionClientId = uuidv4();
      await table('recurring_ticket_definition_clients').insert({
        tenant: tenantId,
        definition_client_id: definitionClientId,
        definition_id: definitionId,
        client_id: clientId,
        evaluated_through: new Date('2026-01-01T00:00:00Z'),
      });
      return definitionClientId;
    };

    // Only the source is enrolled in `patching`; both are enrolled in `backups`.
    const patching = await seedDefinition('Patching');
    const backups = await seedDefinition('Backups');
    const sourcePatching = await enrol(patching, source);
    const sourceBackups = await enrol(backups, source);
    const targetBackups = await enrol(backups, target);

    const assetId = uuidv4();
    await insertTestAssets(db, {
      tenant: tenantId, asset_id: assetId, asset_type: 'workstation', client_id: source,
      asset_tag: 'RT-1', name: 'RT-1', status: 'active',
    });
    await table('recurring_ticket_client_assets').insert([
      { tenant: tenantId, definition_client_id: sourcePatching, asset_id: assetId },
      { tenant: tenantId, definition_client_id: sourceBackups, asset_id: assetId },
    ]);
    for (const [definitionId, definitionClientId] of [[patching, sourcePatching], [backups, sourceBackups]]) {
      await table('recurring_ticket_occurrences').insert({
        tenant: tenantId, definition_id: definitionId, definition_client_id: definitionClientId,
        client_id: source, occurrence_date: '2026-02-01', due_date: '2026-02-01', status: 'created',
      });
    }

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    // Nothing is left generating tickets for the archived client.
    expect(await table('recurring_ticket_definition_clients').where({ client_id: source })).toEqual([]);
    const enrolments = await table('recurring_ticket_definition_clients')
      .where({ client_id: target })
      .select('definition_id', 'definition_client_id');
    expect(enrolments.map((row: any) => [row.definition_id, row.definition_client_id]).sort())
      .toEqual([[patching, sourcePatching], [backups, targetBackups]].sort());

    // The moved enrolment keeps its id, so its asset links and idempotency ledger
    // come with it; the superseded one takes its asset links with it.
    expect((await table('recurring_ticket_client_assets').where({ asset_id: assetId }))
      .map((row: any) => row.definition_client_id)).toEqual([sourcePatching]);

    // Run history follows the tickets, including the superseded enrolment's.
    const runs = await table('recurring_ticket_occurrences')
      .whereIn('definition_client_id', [sourcePatching, sourceBackups]);
    expect(runs).toHaveLength(2);
    expect(runs.every((row: any) => row.client_id === target)).toBe(true);
  }, HOOK_TIMEOUT);

  it('moves pending mid-period quantity true-ups so they can still settle on the parent', async () => {
    const target = await seedClient('True-up Group');
    const source = await seedClient('True-up North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    // Settlement refuses a ledger row whose client differs from the draft's
    // (reconcileContractChangeAdjustments), and every draft the absorbed client
    // had is about to belong to the parent.
    const adjustmentId = uuidv4();
    await table('contract_recurring_unit_adjustments').insert({
      tenant: tenantId,
      adjustment_id: adjustmentId,
      contract_line_id: uuidv4(),
      service_id: uuidv4(),
      config_id: uuidv4(),
      client_id: source,
      revision_id: uuidv4(),
      revision_version: 1,
      adjustment_period_start: JANUARY_START,
      adjustment_period_end: FEBRUARY_START,
      mid_period_effective_date: '2025-01-16',
      previous_quantity: 2,
      new_quantity: 5,
      quantity_delta: 3,
      unit_rate_cents: 1000,
      covered_days: 16,
      full_period_days: 31,
      amount_cents: 1548,
      reason: 'Mid-period quantity increase',
      status: 'pending',
    });

    const result = await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(result.counts['recurring quantity true-up']).toBe(1);
    expect(await table('contract_recurring_unit_adjustments').where({ client_id: source })).toEqual([]);
    expect(await table('contract_recurring_unit_adjustments').where({ adjustment_id: adjustmentId }).first())
      .toMatchObject({ client_id: target, status: 'pending' });
  }, HOOK_TIMEOUT);

  it('TM021 (T141-T143): the billing choice decides what unprofiled work carries over', async () => {
    // FR-F5: one strategy applied uniformly to tickets, projects, assets and
    // RMM mappings — the rows the merge moves that have no profile of their
    // own. Billing history keeps today's stamping either way (TM010).

    // `projects.status` is a real FK; the fixture tenant has no statuses.
    const projectStatusId = async (): Promise<string> => {
      const existing = await table('statuses').where({ status_type: 'project' }).first();
      if (existing) return existing.status_id;
      const [status] = await table('statuses')
        .insert({
          tenant: tenantId,
          name: 'Open',
          status_type: 'project',
          order_number: 1,
          created_by: userId,
          is_closed: false,
          is_default: true,
        })
        .returning('status_id');
      return status.status_id;
    };

    const seedUnprofiledWork = async (clientId: string, label: string) => {
      const ticketId = uuidv4();
      await table('tickets').insert({
        tenant: tenantId,
        ticket_id: ticketId,
        ticket_number: `BILLCHOICE-${ticketId.slice(0, 8)}`,
        title: `${label} ticket with no profile`,
        client_id: clientId,
        billing_profile_id: null,
        entered_at: db.fn.now(),
      });

      const assetId = uuidv4();
      await insertTestAssets(db, {
        tenant: tenantId,
        asset_id: assetId,
        asset_type: 'unknown',
        client_id: clientId,
        asset_tag: `BC-${assetId.slice(0, 8)}`,
        name: `${label} laptop`,
        status: 'active',
        billing_profile_id: null,
      });

      const projectId = uuidv4();
      await table('projects').insert({
        tenant: tenantId,
        project_id: projectId,
        project_name: `${label} project with no profile`,
        client_id: clientId,
        status: await projectStatusId(),
        wbs_code: `BC-${projectId}`,
        project_number: `BC-${projectId.slice(0, 8)}`,
        billing_profile_id: null,
      });

      const integrationId = uuidv4();
      await table('rmm_integrations').insert({
        tenant: tenantId,
        integration_id: integrationId,
        provider: `tacticalrmm-${integrationId.slice(0, 8)}`,
        is_active: true,
      });
      const mappingId = uuidv4();
      await table('rmm_organization_mappings').insert({
        tenant: tenantId,
        mapping_id: mappingId,
        integration_id: integrationId,
        external_organization_id: `org-${mappingId.slice(0, 8)}`,
        client_id: clientId,
        billing_profile_id: null,
      });

      return { ticketId, projectId, assetId, mappingId };
    };

    const profilesOf = async (work: { ticketId: string; projectId: string; assetId: string; mappingId: string }) => ({
      ticket: (await table('tickets').where({ ticket_id: work.ticketId }).first())?.billing_profile_id ?? null,
      project: (await table('projects').where({ project_id: work.projectId }).first())?.billing_profile_id ?? null,
      asset: (await table('assets').where({ asset_id: work.assetId }).first())?.billing_profile_id ?? null,
      mapping: (await table('rmm_organization_mappings').where({ mapping_id: work.mappingId }).first())
        ?.billing_profile_id ?? null,
    });

    // Default strategy: the absorbed client's own default follows its work, so
    // nothing silently re-prices onto the parent's profile.
    const keepTarget = await seedClient('Billing Choice Group');
    const keepSource = await seedClient('Billing Choice North');
    await ensureDefaultBillingProfile({ db, tenantId }, keepTarget);
    const keepSourceDefault = await ensureDefaultBillingProfile({ db, tenantId }, keepSource);
    const kept = await seedUnprofiledWork(keepSource, 'Kept');

    const keepPreview = await db.transaction((trx) =>
      previewClientMerge(trx, tenantId, { sourceClientId: keepSource, targetClientId: keepTarget }));
    expect(keepPreview.billingChoice).toMatchObject({
      unstampedTickets: 1,
      unstampedProjects: 1,
      unstampedAssets: 1,
      unstampedRmmMappings: 1,
    });
    expect(keepPreview.assets.total).toBe(1);

    const keepResult = await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, {
        sourceClientId: keepSource,
        targetClientId: keepTarget,
        billingStrategy: 'source_profile',
      }));

    expect(await profilesOf(kept)).toEqual({
      ticket: keepSourceDefault,
      project: keepSourceDefault,
      asset: keepSourceDefault,
      mapping: keepSourceDefault,
    });
    expect(await table('client_merges').where({ merge_id: keepResult.mergeId }).first())
      .toMatchObject({ billing_strategy: 'source_profile' });

    // The other choice: the NULLs stay NULL so the attribution chain resolves
    // them against the parent's default from now on.
    const adoptTarget = await seedClient('Billing Adopt Group');
    const adoptSource = await seedClient('Billing Adopt North');
    await ensureDefaultBillingProfile({ db, tenantId }, adoptTarget);
    await ensureDefaultBillingProfile({ db, tenantId }, adoptSource);
    const adopted = await seedUnprofiledWork(adoptSource, 'Adopted');
    const assignedProfile = await createBillingProfile({ db, tenantId }, adoptSource, 'Explicit billing');
    const assigned = await seedUnprofiledWork(adoptSource, 'Assigned');
    await table('tickets').where({ ticket_id: assigned.ticketId }).update({ billing_profile_id: assignedProfile });
    await table('projects').where({ project_id: assigned.projectId }).update({ billing_profile_id: assignedProfile });

    const adoptResult = await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, {
        sourceClientId: adoptSource,
        targetClientId: adoptTarget,
        billingStrategy: 'target_default',
      }));

    expect(await profilesOf(adopted)).toEqual({ ticket: null, project: null, asset: null, mapping: null });
    expect(await table('tickets').where({ ticket_id: adopted.ticketId }).first())
      .toMatchObject({ client_id: adoptTarget });
    expect(await table('tickets').where({ ticket_id: assigned.ticketId }).first())
      .toMatchObject({ client_id: adoptTarget, billing_profile_id: assignedProfile });
    expect(await table('projects').where({ project_id: assigned.projectId }).first())
      .toMatchObject({ client_id: adoptTarget, billing_profile_id: assignedProfile });
    expect(await table('assets').where({ asset_id: adopted.assetId }).first())
      .toMatchObject({ client_id: adoptTarget });
    expect(await table('client_merges').where({ merge_id: adoptResult.mergeId }).first())
      .toMatchObject({ billing_strategy: 'target_default' });
  }, HOOK_TIMEOUT);

  it('re-stamps the autopay authorization of a moved profile onto the parent (edition-optional)', async () => {
    // The autopay table exists only where the enterprise migrations ran. It hangs
    // off the profile, which moves, so its redundant client_id has to follow.
    // A CE database gets the real enterprise migration for the length of this
    // case, so the re-stamp is exercised in every edition rather than skipped.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const autopayMigration = require('../../../../ee/server/migrations/20260926091000_create_autopay_tables.cjs');
    const installedHere = !(await db.schema.hasTable('billing_profile_autopay'));
    if (installedHere) await autopayMigration.up(db);
    try {
      const target = await seedClient('Autopay Group');
      const source = await seedClient('Autopay North');
      await ensureDefaultBillingProfile({ db, tenantId }, target);
      await ensureDefaultBillingProfile({ db, tenantId }, source);
      const profile = await table('client_billing_profiles').where({ client_id: source, is_default: true }).first();

      await table('billing_profile_autopay').insert({
        tenant: tenantId,
        billing_profile_id: profile.billing_profile_id,
        client_id: source,
        is_enabled: false,
      });

      const result = await db.transaction((trx) =>
        executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

      expect(result.counts['autopay authorization']).toBe(1);
      expect(await table('billing_profile_autopay').where({ billing_profile_id: profile.billing_profile_id }).first())
        .toMatchObject({ client_id: target });
    } finally {
      if (installedHere) await autopayMigration.down(db);
    }
  }, HOOK_TIMEOUT);

  it('leaves shared project task references pinned to the client their relationship names', async () => {
    // The reference's client_id copies the customer relationship's
    // sponsor_client_id, which this merge cannot reach; re-pointing it would
    // stop participation lookups from matching the reference to its relationship.
    const target = await seedClient('Shared Work Group');
    const source = await seedClient('Shared Work North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const referenceId = uuidv4();
    await table('co_managed_project_task_references').insert({
      tenant: tenantId,
      reference_id: referenceId,
      customer_tenant: uuidv4(),
      relationship_id: uuidv4(),
      task_id: uuidv4(),
      client_id: source,
      assigned_to: userId,
      active: false,
      task_name: 'Firewall refresh',
      project_name: 'Network upgrade',
    });

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(await table('co_managed_project_task_references').where({ reference_id: referenceId }).first())
      .toMatchObject({ client_id: source, task_name: 'Firewall refresh', revision: 1 });
  }, HOOK_TIMEOUT);

  it.each(['pending', 'ready'] as const)('preserves %s retained archive files and their original client provenance across a merge', async (status) => {
    const target = await seedClient(`Archive Group ${status}`);
    const source = await seedClient(`Archive North ${status}`);
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const customerTenant = uuidv4();
    const archiveFileId = uuidv4();
    const content = Buffer.from('Retained customer attachment');
    await table('co_managed_archive_files').insert({
      tenant: tenantId,
      archive_file_id: archiveFileId,
      customer_tenant: customerTenant,
      relationship_id: uuidv4(),
      client_id: source,
      source_tenant: customerTenant,
      attachment_id: uuidv4(),
      thread_id: uuidv4(),
      comment_id: uuidv4(),
      ticket_id: uuidv4(),
      audience: 'shared_it',
      file_name: 'retained.txt',
      mime_type: 'text/plain',
      file_size: content.length,
      content_hash: createHash('sha256').update(content).digest('hex'),
      status,
      staged_bytes: status === 'pending' ? content : null,
      stored_at: status === 'ready' ? db.fn.now() : null,
    });
    const before = await table('co_managed_archive_files').where({ archive_file_id: archiveFileId }).first();

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(await table('co_managed_archive_files').where({ archive_file_id: archiveFileId }).first())
      .toEqual(before);
  }, HOOK_TIMEOUT);

  it('T001: re-points a drop-ship purchase order with its sales order and counts it', async () => {
    const target = await seedClient('Drop Ship Group');
    const source = await seedClient('Drop Ship North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const vendorId = uuidv4();
    await table('vendors').insert({ tenant: tenantId, vendor_id: vendorId, vendor_name: 'Drop Ship Vendor' });
    const soId = uuidv4();
    await table('sales_orders').insert({
      tenant: tenantId, so_id: soId, so_number: `SO-${soId.slice(0, 8)}`, client_id: source,
    });
    const poId = uuidv4();
    const snapshot = { line1: '1 Original Way' };
    await table('purchase_orders').insert({
      tenant: tenantId, po_id: poId, po_number: `PO-${poId.slice(0, 8)}`, vendor_id: vendorId,
      is_drop_ship: true, drop_ship_client_id: source, drop_ship_address: JSON.stringify(snapshot),
    });
    // An unrelated order for the target must be untouched.
    const otherPoId = uuidv4();
    await table('purchase_orders').insert({
      tenant: tenantId, po_id: otherPoId, po_number: `PO-${otherPoId.slice(0, 8)}`, vendor_id: vendorId,
      is_drop_ship: true, drop_ship_client_id: target,
    });

    const preview = await db.transaction((trx) =>
      previewClientMerge(trx, tenantId, { sourceClientId: source, targetClientId: target }));
    expect((preview as any).counts['drop-ship purchase order']).toBe(1);

    const result = await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(result.counts['drop-ship purchase order']).toBe(1);
    expect((await table('sales_orders').where({ so_id: soId }).first()).client_id).toBe(target);
    const po = await table('purchase_orders').where({ po_id: poId }).first();
    expect(po.drop_ship_client_id).toBe(target);
    expect(po.drop_ship_address).toEqual(snapshot);
    expect((await table('purchase_orders').where({ po_id: otherPoId }).first()).drop_ship_client_id).toBe(target);
    expect(await table('purchase_orders').where({ drop_ship_client_id: source })).toEqual([]);
  }, HOOK_TIMEOUT);

  it.each([
    ['with', true],
    ['without', false],
  ])('T002: moves owned contracts into a target %s its own system-managed default contract', async (_label, targetHasDefault) => {
    const target = await seedClient(`Contract Group ${_label}`);
    const source = await seedClient(`Contract North ${_label}`);
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const seedContract = async (owner: string, name: string, isDefault: boolean) => {
      const contractId = uuidv4();
      await table('contracts').insert({
        tenant: tenantId, contract_id: contractId, contract_name: name, billing_frequency: 'monthly',
        owner_client_id: owner, is_system_managed_default: isDefault,
      });
      return contractId;
    };
    const sourceDefault = await seedContract(source, 'Source default', true);
    const sourceOwned = await seedContract(source, 'Source owned', false);
    const targetDefault = targetHasDefault ? await seedContract(target, 'Target default', true) : null;

    const result = await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(result.counts['owned contract']).toBe(2);
    expect(await table('contracts').where({ owner_client_id: source })).toEqual([]);
    const after = async (id: string) => table('contracts').where({ contract_id: id }).first();
    expect((await after(sourceOwned))).toMatchObject({ owner_client_id: target, is_system_managed_default: false });
    // The target keeps exactly one default: its own if it had one, else the source's moves in as the default.
    expect((await after(sourceDefault))).toMatchObject({
      owner_client_id: target,
      is_system_managed_default: !targetHasDefault,
    });
    if (targetDefault) expect(await after(targetDefault)).toMatchObject({ owner_client_id: target, is_system_managed_default: true });
  }, HOOK_TIMEOUT);

  it('T005: moves telephony records and search scope with the client', async () => {
    const target = await seedClient('Telephony Group');
    const source = await seedClient('Telephony North');
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    const callId = uuidv4();
    await table('telephony_call_records').insert({
      tenant: tenantId, call_record_id: callId, provider: 'test', provider_call_id: callId,
      direction: 'inbound', matched_client_id: source,
    });
    const chatId = uuidv4();
    await table('telephony_chat_records').insert({
      tenant: tenantId, chat_record_id: chatId, provider: 'test', provider_chat_id: chatId,
      matched_client_id: source,
    });
    const objectId = uuidv4();
    await table('app_search_index').insert({
      tenant: tenantId, object_type: 'ticket', object_id: objectId, title: 'T', url: '/t',
      client_scope_id: source, search_vector: db.raw(`to_tsvector('english', 'T')`),
      source_updated_at: db.fn.now(),
    });

    await db.transaction((trx) =>
      executeClientMerge(trx, tenantId, userId, { sourceClientId: source, targetClientId: target }));

    expect(await table('telephony_call_records').where({ matched_client_id: source })).toEqual([]);
    expect(await table('telephony_chat_records').where({ matched_client_id: source })).toEqual([]);
    expect(await table('app_search_index').where({ client_scope_id: source })).toEqual([]);
    expect((await table('telephony_call_records').where({ call_record_id: callId }).first()).matched_client_id).toBe(target);
    expect((await table('app_search_index').where({ object_id: objectId }).first()).client_scope_id).toBe(target);

    // Anything deliberately left behind has to say why.
    const { CLIENT_KEYED_TABLES_LEFT_BEHIND } = await import('@alga-psa/clients/lib/clientMergePlan');
    for (const entry of CLIENT_KEYED_TABLES_LEFT_BEHIND) expect(entry.reason.trim().length, entry.table).toBeGreaterThan(0);
  }, HOOK_TIMEOUT);

  it.each(['active', 'ended'] as const)('handles a %s seat arrangement without transferring its client identity', async (state) => {
    const target = await seedClient(`Seat Group ${state}`);
    const source = await seedClient(`Seat North ${state}`);
    await ensureDefaultBillingProfile({ db, tenantId }, target);
    await ensureDefaultBillingProfile({ db, tenantId }, source);

    // Both clients have their own arrangement. A merge must neither transfer
    // seat access nor collide with the target's one-live-arrangement index.
    const arrangementId = uuidv4();
    await table('co_managed_seat_arrangements').insert([
      { tenant: tenantId, arrangement_id: arrangementId, client_id: source,
        allocation_id: uuidv4(), state, ended_at: state === 'ended' ? new Date() : null },
      { tenant: tenantId, arrangement_id: uuidv4(), client_id: target,
        allocation_id: uuidv4(), state: 'active', ended_at: null },
    ]);
    const before = await table('co_managed_seat_arrangements').orderBy('arrangement_id');
    const input = { sourceClientId: source, targetClientId: target };
    const preview = await db.transaction((trx) => previewClientMerge(trx, tenantId, input));

    if (state === 'active') {
      expect(preview.blockers).toEqual([expect.objectContaining({ code: 'SOURCE_HAS_CO_MANAGEMENT' })]);
      await expect(db.transaction((trx) => executeClientMerge(trx, tenantId, userId, input)))
        .rejects.toMatchObject({ blockers: [expect.objectContaining({ code: 'SOURCE_HAS_CO_MANAGEMENT' })] });
      expect(await table('clients').where({ client_id: source }).first())
        .toMatchObject({ merged_into_client_id: null, is_inactive: false });
    } else {
      expect(preview.blockers).toEqual([]);
      await db.transaction((trx) => executeClientMerge(trx, tenantId, userId, input));
      expect(await table('clients').where({ client_id: source }).first())
        .toMatchObject({ merged_into_client_id: target, is_inactive: true });
    }
    expect(await table('co_managed_seat_arrangements').orderBy('arrangement_id')).toEqual(before);
  }, HOOK_TIMEOUT);

  it('TM019: accounts for every client-keyed table in the schema', async () => {
    // A table nobody thought about does not fail loudly — its rows just stay on
    // the archived client, keeping a live write path aimed at a tombstone. The
    // schema is the only honest source for that list, so it is read rather than
    // remembered, and a new client-keyed table has to be classified before this
    // passes again.
    const {
      CLIENT_OWNED_MOVE_TABLES,
      CLIENT_MERGE_ROSTER,
      CLIENT_REFERENCE_COLUMNS_WITHOUT_FK,
      classifiedClientColumns,
    } = await import('@alga-psa/clients/lib/clientMergePlan');

    // T004: every column that is a foreign key to clients, whatever its name, plus
    // every plain `client_id` column (some have no foreign key), plus the declared
    // no-FK client references (which must exist, or the roster is stale).
    const { rows } = await db.raw(`
      SELECT DISTINCT c.relname AS table_name, a.attname AS column_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind = 'r'
        AND (
          a.attname = 'client_id'
          OR EXISTS (
            SELECT 1 FROM pg_constraint k
            WHERE k.conrelid = c.oid
              AND k.contype = 'f'
              AND k.confrelid = 'clients'::regclass
              AND a.attnum = ANY (k.conkey)
              AND a.attname <> 'tenant'
          )
        )
      ORDER BY 1, 2
    `);
    const found = rows as Array<{ table_name: string; column_name: string }>;
    const classified = classifiedClientColumns(CLIENT_MERGE_ROSTER);

    // `clients` itself carries self-references (merged_into_client_id and similar).
    const unaccounted = found
      .filter((row) => row.table_name !== 'clients')
      .map((row) => `${row.table_name}.${row.column_name}`)
      .filter((pair) => !classified.has(pair));
    expect(unaccounted).toEqual([]);

    // The snapshot cannot see a column with no foreign key, so those are declared and verified here.
    for (const { table: t, column } of CLIENT_REFERENCE_COLUMNS_WITHOUT_FK) {
      expect(found.some((row) => row.table_name === t && row.column_name === column)
        || (await db.schema.hasColumn(t, column)), `${t}.${column} exists`).toBe(true);
      expect(classified.has(`${t}.${column}`), `${t}.${column} classified`).toBe(true);
    }

    // Every table the merge claims to move has to still be there, or the merge
    // aborts the transaction on a missing relation. The edition-optional ones
    // are exempt: that is what the flag means.
    const required = CLIENT_OWNED_MOVE_TABLES.filter((entry) => !entry.editionOptional).map((entry) => entry.table);
    const present = new Set(found.map((row) => row.table_name));
    for (const { table: t } of CLIENT_OWNED_MOVE_TABLES) if (await db.schema.hasTable(t)) present.add(t);
    expect(required.filter((name) => !present.has(name))).toEqual([]);
  }, HOOK_TIMEOUT);
});
