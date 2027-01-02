/**
 * Real-Postgres integration tests for Accounting Exception Drilldown & Lifecycle Sync:
 *  1. 1 exported/synced invoice + 4 unmatched QBO payments → exported invoice stays synced,
 *     getAccountingSyncHealth returns openExceptions === 4, 1 MSP-admin notification with
 *     provider='QuickBooks' and canonical scoped link, and fetchUserActivitiesForApi returns
 *     the exact 4 tasks with all required structured fields & client resolution.
 *  2. Repeated sync deduplication (including SyncToken bump on an open task and overlap-window
 *     re-poll after manual dismissal with unchanged vs changed SyncToken).
 *  3. Claim, complete/dismiss, and sync auto-resolve keep getAccountingSyncHealth.openExceptions
 *     and fetchUserActivitiesForApi synchronized immediately.
 *  4. Two QBO organisations (with colliding external payment ID "1") + Xero organisation (with
 *     historical tenant-id realm alias) + restricted catalog_read user + directly assigned
 *     restricted user + client portal user.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';
import { createActor, createRole } from '../../helpers/workflowTaskAccessFixtures';

const dbRef = vi.hoisted(() => ({
  db: null as any,
  tenant: '',
  qboCredentials: {} as Record<string, any>,
  xeroConnections: {} as Record<string, any>,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: dbRef.db, tenant: dbRef.tenant })),
    writeAccountingAudit: vi.fn(async () => undefined),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/user-activities/server/workflow-tasks', async () => {
  return await import('../../../../../ee/server/src/user-activities/workflowTasks.server');
});

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/integrations/lib/qbo/qboClientService')>();
  return {
    ...actual,
    getStoredQboCredentialsMap: vi.fn(async () => dbRef.qboCredentials),
    QboClientService: {
      create: vi.fn(async () => ({ getPreferences: vi.fn(async () => ({})) })),
    },
  };
});

vi.mock('@alga-psa/integrations/lib/xero/xeroClientService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/integrations/lib/xero/xeroClientService')>();
  return {
    ...actual,
    getStoredXeroConnections: vi.fn(async () => dbRef.xeroConnections),
  };
});

import { getCurrentUser } from '@alga-psa/auth';
import { ActivityType, type AccountingExportAdapter, type AccountingExternalChange } from '@alga-psa/types';
import {
  claimTask,
  dismissTask,
  submitTaskForm,
} from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';
import { fetchUserActivitiesForApi } from '../../../../../packages/user-activities/src/actions/activityAggregationActions';
import { getAccountingSyncHealth } from '../../../../../packages/billing/src/actions/accountingSyncActions';
import { runAccountingSyncCycle } from '../../../../../packages/billing/src/services/accountingSync/accountingSyncCycleService';
import { WorkflowTaskSyncExceptionService } from '../../../../../packages/billing/src/services/accountingSync/syncExceptionService';
import { SyncMappingLedger } from '../../../../../packages/billing/src/services/accountingSync/syncMappingLedger';

function makePollingAdapter(
  adapterType: 'quickbooks_online' | 'xero',
  getChanges: () => AccountingExternalChange[],
): AccountingExportAdapter {
  return {
    type: adapterType,
    capabilities: () => ({
      deliveryMode: 'api',
      supportedExportTypes: ['invoice'],
      supportsPartialRetry: false,
      supportsInvoiceUpdates: false,
      supportsChangePolling: true,
    }),
    transform: vi.fn(async () => ({ documents: [] })),
    deliver: vi.fn(async () => ({ deliveredLines: [] })),
    fetchChanges: vi.fn(async () => ({
      changes: getChanges(),
      truncated: false,
      fetchedAt: new Date().toISOString(),
    })),
  };
}

async function grantPermission(db: any, tenant: string, roleId: string, resource: string, action: string) {
  let perm = await db('permissions').where({ resource, action }).first('permission_id');
  if (!perm) {
    const permissionId = uuidv4();
    await db('permissions').insert({
      permission_id: permissionId,
      resource,
      action,
      description: `${resource}:${action}`,
    });
    perm = { permission_id: permissionId };
  }
  await db('role_permissions')
    .insert({ tenant, role_id: roleId, permission_id: perm.permission_id })
    .onConflict()
    .ignore();
}

describe('accounting exception drilldown & lifecycle sync (real Postgres)', () => {
  const testHelpers = TestContext.createHelpers();
  let ctx: TestContext;
  let tenantId = '';
  let mspAdminRole = '';
  let portalAdminRole = '';
  let catalogOnlyRole = '';
  let adminUser: any;
  let portalAdminUser: any;
  let catalogOnlyUser: any;
  let clientUser: any;

  beforeAll(async () => {
    ctx = await testHelpers.beforeAll({
      cleanupTables: [
        'internal_notifications',
        'workflow_task_history',
        'workflow_tasks',
        'accounting_sync_cycles',
        'accounting_sync_operations',
        'tenant_external_entity_mappings',
        'invoice_payments',
        'invoices',
        'clients',
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await testHelpers.afterAll();
  });

  beforeEach(async () => {
    vi.stubEnv('EDITION', 'ee');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    ctx = await testHelpers.beforeEach();
    tenantId = ctx.tenantId;
    dbRef.db = ctx.db;
    dbRef.tenant = tenantId;
    dbRef.qboCredentials = {
      'qbo-realm-1': { realmId: 'qbo-realm-1', companyName: 'Acme QBO One' },
      'qbo-realm-2': { realmId: 'qbo-realm-2', companyName: 'Acme QBO Two' },
    };
    dbRef.xeroConnections = {
      'xero-conn-3': {
        connectionId: 'xero-conn-3',
        xeroTenantId: 'xero-org-3',
        tenantName: 'Northwind Xero Three',
      },
    };

    // Rename any seeded Admin roles and clear system_role_key so our controlled roles are deterministic.
    await ctx.db('roles')
      .where({ tenant: tenantId })
      .where(function () {
        this.whereRaw("LOWER(role_name) = 'admin'").orWhere({ system_role_key: 'msp_admin' });
      })
      .update({
        role_name: ctx.db.raw("role_name || ' (seeded)'"),
        system_role_key: null,
      });

    portalAdminRole = await createRole(ctx.db, tenantId, 'Admin', true);
    mspAdminRole = await createRole(ctx.db, tenantId, 'Admin', false, 'msp_admin');
    catalogOnlyRole = await createRole(ctx.db, tenantId, 'Accounting Viewer', false);

    await grantPermission(ctx.db, tenantId, mspAdminRole, 'accounting_integrations', 'catalog_read');
    await grantPermission(ctx.db, tenantId, catalogOnlyRole, 'accounting_integrations', 'catalog_read');

    adminUser = await createActor(ctx.db, tenantId, { userType: 'internal', roleIds: [mspAdminRole] });
    portalAdminUser = await createActor(ctx.db, tenantId, { userType: 'client', roleIds: [portalAdminRole] });
    catalogOnlyUser = await createActor(ctx.db, tenantId, { userType: 'internal', roleIds: [catalogOnlyRole] });
    clientUser = await createActor(ctx.db, tenantId, { userType: 'client', roleIds: [] });

    await ctx.db('users')
      .where({ tenant: tenantId, user_id: adminUser.user_id })
      .update({ first_name: 'Alice', last_name: 'Admin' });
    await ctx.db('users')
      .where({ tenant: tenantId, user_id: catalogOnlyUser.user_id })
      .update({ first_name: 'Bob', last_name: 'Viewer' });

    vi.mocked(getCurrentUser).mockResolvedValue(adminUser);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await testHelpers.afterEach();
  });

  async function seedClientAndSyncedInvoice(realm: string, adapterType: 'quickbooks_online' | 'xero' = 'quickbooks_online') {
    const clientId = uuidv4();
    await ctx.db('clients').insert({
      client_id: clientId,
      tenant: tenantId,
      client_name: 'Acme Managed Corp',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const invoiceId = uuidv4();
    await ctx.db('invoices').insert({
      invoice_id: invoiceId,
      tenant: tenantId,
      client_id: clientId,
      invoice_number: 'INV-2027-001',
      status: 'sent',
      subtotal: 50000,
      tax: 0,
      total_amount: 50000,
      currency_code: 'USD',
      invoice_date: '2027-01-01',
      due_date: '2027-01-31',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const ledger = new SyncMappingLedger(ctx.db, tenantId, adapterType);
    await ledger.insert({
      algaEntityType: 'client',
      algaEntityId: clientId,
      externalEntityId: 'qbo-cust-acme',
      targetRealm: realm,
      syncStatus: 'synced',
      metadata: { display_name: 'Acme Managed Corp' },
    });
    const invoiceMapping = await ledger.insert({
      algaEntityType: 'invoice',
      algaEntityId: invoiceId,
      externalEntityId: 'qbo-inv-synced-1',
      targetRealm: realm,
      syncStatus: 'synced',
      metadata: { doc_number: 'INV-2027-001', exported_total: 500, sync_token: '0' },
    });

    return { clientId, invoiceId, invoiceMapping };
  }

  function buildFourUnmappedQboPayments(syncTokenOverrides: Record<string, string> = {}): AccountingExternalChange[] {
    return [
      {
        entityType: 'Payment',
        externalId: 'qbo-pay-1',
        syncToken: syncTokenOverrides['qbo-pay-1'] ?? '0',
        deleted: false,
        updatedAt: '2027-01-01T10:00:00.000Z',
        payload: {
          PaymentRefNum: 'REF-1001',
          TotalAmt: 120.5,
          CurrencyRef: { value: 'USD' },
          TxnDate: '2027-01-01',
          CustomerRef: { value: 'qbo-cust-acme', name: 'Acme Managed Corp' },
          Line: [{ Amount: 120.5, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'qbo-unmapped-inv-1', TxnNum: 'EXT-101' }] }],
        },
      },
      {
        entityType: 'Payment',
        externalId: 'qbo-pay-2',
        syncToken: syncTokenOverrides['qbo-pay-2'] ?? '0',
        deleted: false,
        updatedAt: '2027-01-01T10:05:00.000Z',
        payload: {
          PaymentRefNum: 'REF-1002',
          TotalAmt: 250.0,
          CurrencyRef: { value: 'CAD' },
          TxnDate: '2027-01-01',
          CustomerRef: { value: 'qbo-cust-unknown-2', name: 'External Buyer Two' },
          Line: [{ Amount: 250.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'qbo-unmapped-inv-2', TxnNum: 'EXT-102' }] }],
        },
      },
      {
        entityType: 'Payment',
        externalId: 'qbo-pay-3',
        syncToken: syncTokenOverrides['qbo-pay-3'] ?? '0',
        deleted: false,
        updatedAt: '2027-01-01T10:10:00.000Z',
        payload: {
          PaymentRefNum: 'REF-1003',
          TotalAmt: 75.0,
          CurrencyRef: { value: 'USD' },
          TxnDate: '2027-01-01',
          CustomerRef: { value: 'qbo-cust-acme', name: 'Acme Managed Corp' },
          Line: [{ Amount: 75.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'qbo-unmapped-inv-3' }] }],
        },
      },
      {
        entityType: 'Payment',
        externalId: 'qbo-pay-4',
        syncToken: syncTokenOverrides['qbo-pay-4'] ?? '0',
        deleted: false,
        updatedAt: '2027-01-01T10:15:00.000Z',
        payload: {
          PaymentRefNum: 'REF-1004',
          TotalAmt: 310.0,
          CurrencyRef: { value: 'USD' },
          TxnDate: '2027-01-01',
          CustomerRef: { value: 'qbo-cust-unknown-4', name: 'External Buyer Four' },
          Line: [{ Amount: 310.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'qbo-unmapped-inv-4', TxnNum: 'EXT-104' }] }],
        },
      },
    ];
  }

  it('1 exported invoice + 4 unmatched QBO payments: count, notification, and scoped User Activities match identically', async () => {
    const { clientId, invoiceId } = await seedClientAndSyncedInvoice('qbo-realm-1');
    const adapter = makePollingAdapter('quickbooks_online', () => buildFourUnmappedQboPayments());

    const cycle = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });

    expect(cycle.status).toBe('succeeded');
    expect(cycle.stats?.exceptionsCreated).toBe(4);
    expect(cycle.stats?.unmappedIgnored).toBe(4);

    // Exported invoice mapping remains untouched ('synced').
    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: tenantId, alga_entity_type: 'invoice', alga_entity_id: invoiceId })
      .first();
    expect(mapping?.sync_status).toBe('synced');

    // Health panel reports exact count 4 for MSP Admin.
    vi.mocked(getCurrentUser).mockResolvedValue(adminUser);
    const health = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    expect(health.openExceptions).toBe(4);

    // Exactly 1 notification created for MSP Admin (0 for portal admin / viewer).
    const notifications = await ctx.db('internal_notifications').where({ tenant: tenantId });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].user_id).toBe(adminUser.user_id);
    expect(notifications[0].user_id).not.toBe(portalAdminUser.user_id);
    expect(notifications[0].link).toBe(
      '/msp/user-activities?scope=accounting-exceptions&provider=quickbooks_online&realm=qbo-realm-1'
    );
    expect(`${notifications[0].title} ${notifications[0].message}`).toContain('QuickBooks');

    // Scoped User Activities returns the exact 4 tasks with structured fields & resolved client.
    const activitiesRes = await fetchUserActivitiesForApi(
      adminUser,
      tenantId,
      {
        types: [ActivityType.WORKFLOW_TASK],
        isClosed: false,
        taskScope: 'accounting_exceptions',
        accountingProvider: 'quickbooks_online',
        accountingRealm: 'qbo-realm-1',
        includeAssigneeNames: true,
      },
      1,
      20,
    );
    expect(activitiesRes.totalCount).toBe(4);
    expect(activitiesRes.activities).toHaveLength(4);

    const pay1 = activitiesRes.activities.find((a: any) => a.contextData?.external_payment_id === 'qbo-pay-1') as any;
    expect(pay1).toBeDefined();
    expect(pay1.clientId).toBe(clientId);
    expect(pay1.clientName).toBe('Acme Managed Corp');
    expect(pay1.systemTaskType).toBe('accounting_sync_unmapped_payment');
    expect(pay1.contextData).toMatchObject({
      adapter_type: 'quickbooks_online',
      provider_label: 'QuickBooks',
      realm: 'qbo-realm-1',
      organisation_name: 'Acme QBO One',
      direction: 'inbound',
      summary_code: 'unmapped_invoice',
      external_payment_id: 'qbo-pay-1',
      payment_reference: 'REF-1001',
      amount_cents: 12050,
      currency_code: 'USD',
      unmapped_external_invoices: [
        { external_invoice_id: 'qbo-unmapped-inv-1', external_invoice_number: 'EXT-101' },
      ],
    });
    expect(String(pay1.contextData.details)).not.toMatch(/^\s*\{/);

    const pay2 = activitiesRes.activities.find((a: any) => a.contextData?.external_payment_id === 'qbo-pay-2') as any;
    expect(pay2.clientId).toBeUndefined();
    expect(pay2.contextData.provider_customer_name).toBe('External Buyer Two');
    expect(pay2.contextData.currency_code).toBe('CAD');
  });

  it('deduplicates repeated syncs (including SyncToken bumps) and suppresses overlap-window re-filing after dismissal', async () => {
    await seedClientAndSyncedInvoice('qbo-realm-1');
    let changes = buildFourUnmappedQboPayments();
    const adapter = makePollingAdapter('quickbooks_online', () => changes);

    // Initial run creates 4 tasks + 1 notification.
    const first = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    expect(first.stats?.exceptionsCreated).toBe(4);

    // Second run (identical) & third run (SyncToken bump on qbo-pay-1) create 0 new tasks and 0 new notifications.
    const second = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    expect(second.stats?.exceptionsCreated).toBe(0);

    changes = buildFourUnmappedQboPayments({ 'qbo-pay-1': '1' });
    const third = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    expect(third.stats?.exceptionsCreated).toBe(0);

    const allRows = await ctx.db('workflow_tasks').where({ tenant: tenantId });
    expect(allRows).toHaveLength(4);
    const notifications = await ctx.db('internal_notifications').where({ tenant: tenantId });
    expect(notifications).toHaveLength(1);

    // Dismiss qbo-pay-2 task.
    const task2 = allRows.find((r: any) => r.context_data?.external_payment_id === 'qbo-pay-2');
    vi.mocked(getCurrentUser).mockResolvedValue(adminUser);
    await dismissTask(task2.task_id);

    // Re-running within overlap window with unchanged SyncToken ('0') keeps open count at 3.
    const afterDismissSameToken = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    expect(afterDismissSameToken.stats?.exceptionsCreated).toBe(0);

    const healthAfterDismiss = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    expect(healthAfterDismiss.openExceptions).toBe(3);

    // If QBO genuinely edits qbo-pay-2 later (SyncToken '0' -> '2'), a new exception task IS opened.
    changes = buildFourUnmappedQboPayments({ 'qbo-pay-1': '1', 'qbo-pay-2': '2' });
    const afterGenuineEdit = await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    expect(afterGenuineEdit.stats?.exceptionsCreated).toBe(1);
    const healthAfterEdit = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    expect(healthAfterEdit.openExceptions).toBe(4);
  });

  it('keeps claim, completion, and sync auto-resolution synchronized between health count and User Activities', async () => {
    await seedClientAndSyncedInvoice('qbo-realm-1');
    let changes = buildFourUnmappedQboPayments();
    const adapter = makePollingAdapter('quickbooks_online', () => changes);

    await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });

    const scopeFilters = {
      types: [ActivityType.WORKFLOW_TASK],
      isClosed: false,
      taskScope: 'accounting_exceptions' as const,
      accountingProvider: 'quickbooks_online' as const,
      accountingRealm: 'qbo-realm-1',
      includeAssigneeNames: true,
    };

    const initialList = await fetchUserActivitiesForApi(adminUser, tenantId, scopeFilters, 1, 20);
    expect(initialList.totalCount).toBe(4);

    const task1 = initialList.activities.find((a: any) => a.contextData?.external_payment_id === 'qbo-pay-1')!;
    const task2 = initialList.activities.find((a: any) => a.contextData?.external_payment_id === 'qbo-pay-2')!;
    const task3 = initialList.activities.find((a: any) => a.contextData?.external_payment_id === 'qbo-pay-3')!;

    // Claim task #1 -> open count stays 4, User Activities reflects claimed status and claimant name.
    await claimTask(task1.id);
    const healthAfterClaim = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    expect(healthAfterClaim.openExceptions).toBe(4);

    const listAfterClaim = await fetchUserActivitiesForApi(adminUser, tenantId, scopeFilters, 1, 20);
    expect(listAfterClaim.totalCount).toBe(4);
    const claimedRow = listAfterClaim.activities.find((a) => a.id === task1.id) as any;
    expect(claimedRow.status).toBe('claimed');
    expect(claimedRow.claimedBy).toBe(adminUser.user_id);
    expect(claimedRow.claimedByName).toBe('Alice Admin');

    // Re-running sync must preserve the claim on task #1.
    await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });
    const persistedTask1 = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: task1.id }).first();
    expect(persistedTask1.status).toBe('claimed');
    expect(persistedTask1.claimed_by).toBe(adminUser.user_id);

    // Complete task #2 -> count and list drop from 4 to 3.
    await submitTaskForm({
      taskId: task2.id,
      formData: { message: 'Reviewed and confirmed QBO-only' },
    });
    const healthAfterComplete = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    const listAfterComplete = await fetchUserActivitiesForApi(adminUser, tenantId, scopeFilters, 1, 20);
    expect(healthAfterComplete.openExceptions).toBe(3);
    expect(listAfterComplete.totalCount).toBe(3);
    expect(listAfterComplete.activities.some((a) => a.id === task2.id)).toBe(false);

    // Provider deletes payment #3 -> sync auto-resolves task #3, count and list drop from 3 to 2.
    changes = [
      {
        entityType: 'Payment',
        externalId: 'qbo-pay-3',
        syncToken: '1',
        deleted: true,
      },
    ];
    await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      organisationName: 'Acme QBO One',
      adapter,
      force: true,
    });

    const healthAfterSyncResolve = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    const listAfterSyncResolve = await fetchUserActivitiesForApi(adminUser, tenantId, scopeFilters, 1, 20);
    expect(healthAfterSyncResolve.openExceptions).toBe(2);
    expect(listAfterSyncResolve.totalCount).toBe(2);
    expect(listAfterSyncResolve.activities.some((a) => a.id === task3.id)).toBe(false);
  });

  it('isolates two QBO orgs (with colliding external ID "1"), Xero org (with alias), restricted users, and client users', async () => {
    const svc = new WorkflowTaskSyncExceptionService(ctx.db, tenantId);

    // QBO Org 1: 4 exceptions, including external ID "1"
    for (const extId of ['1', '2', '3', '4']) {
      await svc.createOrUpdate({
        type: 'accounting_sync_unmapped_payment',
        entityType: 'external_payment',
        entityId: extId,
        title: `QBO Org 1 payment ${extId} unmapped`,
        context: { adapter_type: 'quickbooks_online', realm: 'qbo-realm-1', external_payment_id: extId },
      });
    }

    // QBO Org 2: 1 exception using the EXACT SAME colliding external ID "1"
    const org2Create = await svc.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: '1',
      title: 'QBO Org 2 payment 1 unmapped',
      context: { adapter_type: 'quickbooks_online', realm: 'qbo-realm-2', external_payment_id: '1' },
    });
    expect(org2Create.created).toBe(true);

    // Xero Org 3: 2 exceptions (one under connectionId 'xero-conn-3', one historical row under xeroTenantId 'xero-org-3')
    await svc.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: 'xero-pay-a',
      title: 'Xero Org 3 payment A unmapped',
      context: { adapter_type: 'xero', realm: 'xero-conn-3', external_payment_id: 'xero-pay-a' },
    });
    await svc.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: 'xero-pay-b',
      title: 'Xero Org 3 payment B unmapped (historical tenant alias)',
      context: { adapter_type: 'xero', realm: 'xero-org-3', external_payment_id: 'xero-pay-b' },
    });

    // Admin sees exact isolated counts and lists: 4, 1, 2
    vi.mocked(getCurrentUser).mockResolvedValue(adminUser);
    const [hQbo1, hQbo2, hXero3] = await Promise.all([
      getAccountingSyncHealth({ preferredAdapterType: 'quickbooks_online', preferredTargetRealm: 'qbo-realm-1' }),
      getAccountingSyncHealth({ preferredAdapterType: 'quickbooks_online', preferredTargetRealm: 'qbo-realm-2' }),
      getAccountingSyncHealth({ preferredAdapterType: 'xero', preferredTargetRealm: 'xero-conn-3' }),
    ]);
    expect(hQbo1.openExceptions).toBe(4);
    expect(hQbo2.openExceptions).toBe(1);
    expect(hXero3.openExceptions).toBe(2);

    const [lQbo1, lQbo2, lXero3] = await Promise.all([
      fetchUserActivitiesForApi(adminUser, tenantId, {
        types: [ActivityType.WORKFLOW_TASK], isClosed: false,
        taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-1',
      }, 1, 20),
      fetchUserActivitiesForApi(adminUser, tenantId, {
        types: [ActivityType.WORKFLOW_TASK], isClosed: false,
        taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-2',
      }, 1, 20),
      fetchUserActivitiesForApi(adminUser, tenantId, {
        types: [ActivityType.WORKFLOW_TASK], isClosed: false,
        taskScope: 'accounting_exceptions', accountingProvider: 'xero', accountingRealm: 'xero-conn-3',
      }, 1, 20),
    ]);
    expect(lQbo1.totalCount).toBe(4);
    expect(lQbo2.totalCount).toBe(1);
    expect(lXero3.totalCount).toBe(2);

    // Restricted catalog_read-only user (not MSP Admin) sees 0 in health and 0 in User Activities.
    vi.mocked(getCurrentUser).mockResolvedValue(catalogOnlyUser);
    const restrictedHealth0 = await getAccountingSyncHealth({
      preferredAdapterType: 'quickbooks_online',
      preferredTargetRealm: 'qbo-realm-1',
    });
    const restrictedList0 = await fetchUserActivitiesForApi(catalogOnlyUser, tenantId, {
      types: [ActivityType.WORKFLOW_TASK], isClosed: false,
      taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-1',
    }, 1, 20);
    expect(restrictedHealth0.openExceptions).toBe(0);
    expect(restrictedList0.totalCount).toBe(0);

    // Assign 1 task in QBO Org 1 directly to the restricted user -> sees 1 in Org 1 and 0 in Org 2.
    const assignedTaskId = lQbo1.activities[0].id;
    await ctx.db('workflow_tasks')
      .where({ tenant: tenantId, task_id: assignedTaskId })
      .update({ assigned_users: JSON.stringify([catalogOnlyUser.user_id]) });

    const [restrictedH1, restrictedH2, restrictedL1, restrictedL2] = await Promise.all([
      getAccountingSyncHealth({ preferredAdapterType: 'quickbooks_online', preferredTargetRealm: 'qbo-realm-1' }),
      getAccountingSyncHealth({ preferredAdapterType: 'quickbooks_online', preferredTargetRealm: 'qbo-realm-2' }),
      fetchUserActivitiesForApi(catalogOnlyUser, tenantId, {
        types: [ActivityType.WORKFLOW_TASK], isClosed: false,
        taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-1',
      }, 1, 20),
      fetchUserActivitiesForApi(catalogOnlyUser, tenantId, {
        types: [ActivityType.WORKFLOW_TASK], isClosed: false,
        taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-2',
      }, 1, 20),
    ]);
    expect(restrictedH1.openExceptions).toBe(1);
    expect(restrictedL1.totalCount).toBe(1);
    expect(restrictedL1.activities[0].id).toBe(assignedTaskId);
    expect(restrictedH2.openExceptions).toBe(0);
    expect(restrictedL2.totalCount).toBe(0);

    // Client portal user is refused by getAccountingSyncHealth and gets 0 from User Activities & countOpen.
    vi.mocked(getCurrentUser).mockResolvedValue(clientUser);
    await expect(
      getAccountingSyncHealth({ preferredAdapterType: 'quickbooks_online', preferredTargetRealm: 'qbo-realm-1' })
    ).rejects.toThrow(/forbidden/i);

    const clientList = await fetchUserActivitiesForApi(clientUser, tenantId, {
      types: [ActivityType.WORKFLOW_TASK], isClosed: false,
      taskScope: 'accounting_exceptions', accountingProvider: 'quickbooks_online', accountingRealm: 'qbo-realm-1',
    }, 1, 20);
    expect(clientList.totalCount).toBe(0);

    const clientCount = await svc.countOpen({
      adapterType: 'quickbooks_online',
      targetRealm: 'qbo-realm-1',
      subject: { userId: clientUser.user_id, userType: 'client', roleIds: [] },
    });
    expect(clientCount).toBe(0);
  });
});
