import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createUser } from '../../../test-utils/testDataFactory';
import { getDefaultRoles } from '../../../migrations/utils/permissions/roleGrants.cjs';
import { syncPermissionCatalog } from '../../../migrations/utils/permissions/syncPermissionCatalog.cjs';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { getSecret } from '../../lib/utils/getSecret';

const context = vi.hoisted(() => ({ tenant: '', userId: '', db: null as any }));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) => fn(
    { user_id: context.userId, user_type: 'internal', tenant: context.tenant },
    { tenant: context.tenant },
    ...args,
  ),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
import { getClientById } from '@alga-psa/clients/actions/queryActions';
import { getHoursByServiceType } from '@alga-psa/reporting/actions/report-actions/getHoursByServiceType';
import { getUsageDataMetrics } from '@alga-psa/reporting/actions/report-actions/getUsageDataMetrics';
import { getRecentClientInvoices } from '@alga-psa/reporting/actions/report-actions/getRecentClientInvoices';
import { getRemainingBucketUnits } from '@alga-psa/reporting/actions/report-actions/getRemainingBucketUnits';

let db: Knex;
const databaseName = `bucket_units_test_${randomUUID().replaceAll('-', '')}`;
beforeAll(async () => {
  // The Citus runtime runner supplies TEST_DB_BACKEND and TEST_MIGRATIONS_DIR;
  // the same real SQL assertions run there against its distributed schema.
  db = await createTestDbConnection({ databaseName, runSeeds: false });
  context.db = db;
}, 180_000);
afterAll(async () => {
  await db?.destroy();
  const admin = knex({ client: 'pg', connection: {
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
  }, pool: { min: 0, max: 1 } });
  try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
  finally { await admin.destroy(); }
});

async function fixture(shared: { contractId?: string; lineId?: string; bucketId?: string; serviceIds?: string[] } = {}) {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const contractId = shared.contractId ?? randomUUID();
  const lineId = shared.lineId ?? randomUUID();
  const bucketId = shared.bucketId ?? randomUUID();
  const serviceIds = shared.serviceIds ?? [randomUUID(), randomUUID()].sort();
  await db('tenants').insert({ tenant, client_name: 'Bucket summary test', email: `${tenant}@example.test`, product_code: 'psa' });
  const roles = await db('roles').insert(getDefaultRoles('psa').map((role) => ({
    tenant, role_name: role.roleName, msp: role.msp, client: role.client,
  }))).returning(['role_id', 'role_name', 'msp']);
  await syncPermissionCatalog(db, tenant, 'psa');
  const staff = async (roleName: string) => {
    const userId = await createUser(db, tenant);
    const role = roles.find((role) => role.msp && role.role_name === roleName)!;
    await db('user_roles').insert({ tenant, user_id: userId, role_id: role.role_id });
    return userId;
  };
  const financeId = await staff('Finance');
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Bucket client' });
  const serviceTypeId = randomUUID();
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Bucket services' });
  for (const [index, serviceId] of serviceIds.entries()) {
    await db('service_catalog').insert({ tenant, service_id: serviceId, service_name: `Service ${index}`, custom_service_type_id: serviceTypeId, billing_method: 'per_unit' });
  }
  await db('contracts').insert({ tenant, contract_id: contractId, contract_name: 'Bucket contract' });
  await db('contract_lines').insert({ tenant, contract_line_id: lineId, contract_id: contractId,
    contract_line_name: 'Retainer', contract_line_type: 'Bucket', billing_frequency: 'monthly', cadence_owner: 'client', is_template: false, is_active: true });
  await db('client_contracts').insert({ tenant, client_contract_id: randomUUID(), client_id: clientId,
    contract_id: contractId, start_date: '2026-03-01', end_date: null, is_active: true });
  await db('contract_line_buckets').insert({ tenant, bucket_id: bucketId, contract_line_id: lineId,
    total_minutes: 600, overage_rate: 15000, allow_rollover: true, covers_all_services: false });
  // Reverse insertion order proves the displayed service follows UUID ordering.
  for (const serviceId of [...serviceIds].reverse()) {
    await db('contract_line_bucket_services').insert({ tenant, bucket_id: bucketId, contract_line_id: lineId, service_id: serviceId, burn_multiplier: 1 });
  }
  return { tenant, clientId, contractId, lineId, bucketId, serviceIds, financeId, staff };
}
async function usage(f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, unknown> = {}) {
  await db('bucket_usage').insert({ tenant: f.tenant, usage_id: randomUUID(), client_id: f.clientId,
    contract_line_id: f.lineId, service_catalog_id: f.serviceIds[0], bucket_id: f.bucketId,
    period_start: '2026-03-01', period_end: '2026-04-01', minutes_used: 240,
    overage_minutes: 0, rolled_over_minutes: 60, ...overrides });
}
function read(f: Awaited<ReturnType<typeof fixture>>, currentDate = '2026-03-15') {
  context.tenant = f.tenant;
  context.userId = f.financeId;
  return getRemainingBucketUnits({ clientId: f.clientId, currentDate });
}

it('returns tenant-isolated weighted usage, rollover and deterministic first-member labels from real SQL', async () => {
  const own = await fixture();
  const foreign = await fixture();
  await usage(own);
  await usage(foreign, { minutes_used: 599 });
  await db('contract_line_buckets').where({ tenant: foreign.tenant }).update({ bucket_name: 'Foreign pool', total_minutes: 9999 });
  expect(await read(own)).toEqual([expect.objectContaining({
    contract_line_id: own.lineId, service_id: own.serviceIds[0], service_name: 'Service 0',
    display_label: 'Retainer - Service 0', total_minutes: 600, minutes_used: 240,
    rolled_over_minutes: 60, remaining_minutes: 420, period_start: '2026-03-01', period_end: '2026-04-01',
  })]);
  context.tenant = foreign.tenant;
  context.userId = foreign.financeId;
  expect(await getRemainingBucketUnits({ clientId: own.clientId, currentDate: '2026-03-15' })).toEqual([]);
});

it('retains unused pools and catch-all labels, including usage through the last assignment and ledger day', async () => {
  const f = await fixture();
  await usage(f, { period_start: '2026-02-01', period_end: '2026-03-01' });
  await db('contract_line_bucket_services').where({ tenant: f.tenant }).delete();
  await db('contract_line_buckets').where({ tenant: f.tenant }).update({ covers_all_services: true, bucket_name: 'Shared hours' });
  expect(await read(f, '2026-03-01')).toEqual([expect.objectContaining({
    service_id: null, service_name: '', covers_all_services: true, display_label: 'Shared hours',
    minutes_used: 240, rolled_over_minutes: 60, remaining_minutes: 420,
  })]);
  await db('client_contracts').where({ tenant: f.tenant }).update({ end_date: '2026-03-01' });
  expect(await read(f, '2026-03-01')).toEqual([expect.objectContaining({ remaining_minutes: 420 })]);
  expect(await read(f, '2026-03-02')).toEqual([]);
});

it('agrees with the portal on earned rollover before the first draw', async () => {
  const f = await fixture();
  await usage(f, { period_end: '2026-03-31', minutes_used: 180 });
  const expected = { minutes_used: 0, rolled_over_minutes: 420, remaining_minutes: 1020, period_start: '2026-04-01' };
  expect(await read(f, '2026-04-01')).toEqual([expect.objectContaining(expected)]);
  const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
  expect(await queryClientBucketUsage(db, f.tenant, f.clientId, '2026-04-01')).toEqual([expect.objectContaining(expected)]);
  expect(await db('bucket_usage').where({ tenant: f.tenant })).toHaveLength(1);
});

it('keeps a client\'s other pools readable when one pool has conflicting recorded periods', async () => {
  const f = await fixture();
  await db('clients').where({ tenant: f.tenant }).update({ billing_cycle: 'quarterly' });
  await db('client_contracts').where({ tenant: f.tenant }).update({ start_date: '2026-03-20' });
  // On 15 June the quarter and the line's 20 May to 19 June month both overlap this row.
  await usage(f, { period_start: '2026-05-01', period_end: '2026-05-31' });
  await db('contract_line_buckets').insert({ tenant: f.tenant, bucket_id: randomUUID(), contract_line_id: f.lineId,
    bucket_name: 'Healthy pool', total_minutes: 300, overage_rate: 15000, allow_rollover: true, covers_all_services: false });
  const expected = [
    expect.objectContaining({ display_label: 'Retainer - Service 0', rolled_over_minutes: 0, remaining_minutes: 600, period_start: undefined }),
    expect.objectContaining({ display_label: 'Healthy pool', remaining_minutes: 300, period_start: '2026-04-01' }),
  ];
  const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
  for (const rows of [await read(f, '2026-06-15'), await queryClientBucketUsage(db, f.tenant, f.clientId, '2026-06-15')]) {
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining(expected));
  }
});

it('preserves signed overage for the billing meters', async () => {
  const f = await fixture();
  await usage(f, { minutes_used: 720 });
  const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
  expect(await read(f)).toEqual([expect.objectContaining({ remaining_minutes: -60 })]);
  expect(await queryClientBucketUsage(db, f.tenant, f.clientId, '2026-03-15'))
    .toEqual([expect.objectContaining({ remaining_minutes: -60, hours_remaining: -1 })]);
});

it('uses the live contract for template-derived assignments and excludes inactive or future assignments', async () => {
  const f = await fixture();
  const templateId = randomUUID();
  await db('contracts').insert({ tenant: f.tenant, contract_id: templateId, contract_name: 'Source template' });
  await db('client_contracts').where({ tenant: f.tenant }).update({ template_contract_id: templateId });
  expect(await read(f)).toEqual([expect.objectContaining({ contract_line_id: f.lineId, remaining_minutes: 600 })]);
  const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
  expect(await queryClientBucketUsage(db, f.tenant, f.clientId, '2026-03-15'))
    .toEqual([expect.objectContaining({ contract_line_id: f.lineId, remaining_minutes: 600 })]);
  await db('client_contracts').where({ tenant: f.tenant }).update({ is_active: false });
  expect(await read(f)).toEqual([]);
  await db('client_contracts').where({ tenant: f.tenant }).update({ is_active: true, start_date: '2026-04-01' });
  expect(await read(f)).toEqual([]);
});


it('isolates colliding contract, line, bucket and service IDs across tenants', async () => {
  const own = await fixture();
  const foreign = await fixture(own);
  await usage(own);
  await usage(foreign, { minutes_used: 590, rolled_over_minutes: 900 });
  await db('contract_lines').where({ tenant: foreign.tenant }).update({ contract_line_name: 'Foreign retainer' });
  await db('contract_line_buckets').where({ tenant: foreign.tenant }).update({ total_minutes: 9999, bucket_name: 'Foreign pool' });
  await db('service_catalog').where({ tenant: foreign.tenant }).update({ service_name: 'Foreign service' });
  expect(await read(own)).toEqual([expect.objectContaining({
    contract_line_id: own.lineId, contract_line_name: 'Retainer', service_id: own.serviceIds[0], service_name: 'Service 0',
    display_label: 'Retainer - Service 0', total_minutes: 600, minutes_used: 240, rolled_over_minutes: 60, remaining_minutes: 420,
  })]);
  expect(await read(foreign)).toEqual([expect.objectContaining({
    contract_line_id: foreign.lineId, contract_line_name: 'Foreign retainer', service_id: foreign.serviceIds[0], service_name: 'Foreign service',
    display_label: 'Foreign pool', total_minutes: 9999, minutes_used: 590, rolled_over_minutes: 900, remaining_minutes: 10309,
  })]);
});

it('opens the client billing dashboard data as seeded PSA staff with the applicable grants', async () => {
  const f = await fixture();
  const { tenant, clientId, financeId } = f;
  context.tenant = tenant;
  const serviceId = f.serviceIds[0];
  const ticketId = randomUUID();
  const boardId = randomUUID();
  const statusId = randomUUID();
  const priorityId = randomUUID();
  const invoiceId = randomUUID();
  await db('boards').insert({ tenant, board_id: boardId, board_name: 'Support' });
  await db('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', order_number: 1, created_by: financeId });
  await db('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket', order_number: 1, created_by: financeId });
  await db('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: 'STAFF-1', title: 'Staff dashboard fixture', client_id: clientId,
    board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: financeId,
  });
  await db('time_entries').insert({
    tenant, user_id: financeId, work_item_id: ticketId, work_item_type: 'ticket', service_id: serviceId,
    start_time: '2026-03-10T14:00:00Z', end_time: '2026-03-10T15:00:00Z', billable_duration: 60, work_date: '2026-03-10', work_timezone: 'UTC', approval_status: 'APPROVED',
  });
  await usage(f);
  await db('usage_tracking').insert({
    tenant, client_id: clientId, service_id: serviceId, usage_date: '2026-03-10', quantity: 7,
  });
  await db('invoices').insert({
    tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: 'STAFF-INV-1', status: 'sent',
    invoice_date: '2026-03-12', due_date: '2026-04-12', subtotal: 12500, tax: 0, total_amount: 12500,
  });

  const dates = { clientId, startDate: '2026-03-01', endDate: '2026-03-31' };
  const hours = () => getHoursByServiceType({ ...dates, groupByServiceType: false });
  const billing = () => Promise.all([
    getRemainingBucketUnits({ clientId, currentDate: '2026-03-15' }),
    getUsageDataMetrics(dates),
    getRecentClientInvoices({ clientId }),
  ]);
  const populated = [
    [expect.objectContaining({ display_label: 'Retainer - Service 0', remaining_minutes: 420 })],
    [expect.objectContaining({ service_id: serviceId, total_quantity: 7 })],
    [expect.objectContaining({ invoice_id: invoiceId, invoice_number: 'STAFF-INV-1' })],
  ];
  for (const role of ['Finance', 'Project Manager', 'Technician', 'Dispatcher', 'Manager']) {
    context.userId = role === 'Finance' ? financeId : await f.staff(role);
    const subject = { tenant, user_id: context.userId, user_type: 'internal' as const };
    const canReadBilling = ['Finance', 'Project Manager'].includes(role);
    expect(await hasPermission(subject, 'client', 'read', db)).toBe(true);
    expect(await hasPermission(subject, 'contact', 'read', db)).toBe(true);
    expect(await hasPermission(subject, 'time_entry', 'read', db)).toBe(true);
    expect(await hasPermission(subject, 'billing', 'read', db)).toBe(canReadBilling);
    expect(await getClientById(clientId)).toMatchObject({ client_id: clientId });
    expect(await hours()).toEqual([expect.objectContaining({ service_type_name: 'Bucket services', total_duration: 60 })]);
    expect(await billing()).toEqual(canReadBilling ? populated : Array.from({ length: 3 }, () =>
      expect.objectContaining({ permissionError: expect.any(String) })));
  }

  // Revoke an actual role grant in this disposable tenant to verify the independent hours gate.
  context.userId = financeId;
  const finance = await db('user_roles').where({ tenant, user_id: financeId }).first('role_id');
  const timeRead = await db('permissions').where({ tenant, msp: true, resource: 'time_entry', action: 'read' }).first('permission_id');
  expect(await db('role_permissions').where({ tenant, role_id: finance.role_id, permission_id: timeRead.permission_id }).delete()).toBe(1);
  expect(await hours()).toHaveProperty('permissionError');
  expect(await billing()).toEqual(populated);
});

it('enforces a contracts-only bundle scope on getRemainingBucketUnits', async () => {
  const f = await fixture();
  const { tenant, clientId: clientA, financeId } = f;
  await usage(f);

  const clientB = randomUUID();
  const contractB = randomUUID();
  const lineB = randomUUID();
  const bucketB = randomUUID();
  await db('clients').insert({ tenant, client_id: clientB, client_name: 'Out-of-scope bucket client' });
  await db('contracts').insert({ tenant, contract_id: contractB, contract_name: 'Client B bucket contract' });
  await db('contract_lines').insert({
    tenant, contract_line_id: lineB, contract_id: contractB,
    contract_line_name: 'Retainer B', contract_line_type: 'Bucket', billing_frequency: 'monthly',
    cadence_owner: 'client', is_template: false, is_active: true,
  });
  await db('client_contracts').insert({
    tenant, client_contract_id: randomUUID(), client_id: clientB,
    contract_id: contractB, start_date: '2026-03-01', end_date: null, is_active: true,
  });
  await db('contract_line_buckets').insert({
    tenant, bucket_id: bucketB, contract_line_id: lineB,
    total_minutes: 900, overage_rate: 15000, allow_rollover: false, covers_all_services: true, bucket_name: 'Client B pool',
  });
  await db('bucket_usage').insert({
    tenant, usage_id: randomUUID(), client_id: clientB,
    contract_line_id: lineB, service_catalog_id: f.serviceIds[0], bucket_id: bucketB,
    period_start: '2026-03-01', period_end: '2026-04-01', minutes_used: 120,
    overage_minutes: 0, rolled_over_minutes: 0,
  });

  const restrictedFinanceId = await f.staff('Finance');
  const bundle = await createAuthorizationBundle(db, {
    tenant,
    name: `contracts-only-${randomUUID().slice(0, 6)}`,
    actorUserId: financeId,
  });
  await upsertBundleRule(db, {
    tenant,
    bundleId: bundle.bundleId,
    revisionId: bundle.revisionId,
    resourceType: 'contracts',
    action: 'read',
    templateKey: 'selected_clients',
    config: { selectedClientIds: [clientA] },
    actorUserId: financeId,
  });
  await publishBundleRevision(db as any, {
    tenant,
    bundleId: bundle.bundleId,
    revisionId: bundle.revisionId,
    actorUserId: financeId,
  });
  await createBundleAssignment(db, {
    tenant,
    bundleId: bundle.bundleId,
    targetType: 'user',
    targetId: restrictedFinanceId,
    actorUserId: financeId,
  });

  context.tenant = tenant;
  context.userId = restrictedFinanceId;
  expect(await getRemainingBucketUnits({ clientId: clientA, currentDate: '2026-03-15' })).toEqual([
    expect.objectContaining({ contract_line_id: f.lineId, display_label: 'Retainer - Service 0', remaining_minutes: 420 }),
  ]);
  expect(await getRemainingBucketUnits({ clientId: clientB, currentDate: '2026-03-15' })).toMatchObject({
    permissionError: expect.any(String),
    messageKey: 'msp/reports:errors.report.clientOutOfScope',
  });

  // Unrestricted Finance reader still sees both clients.
  context.userId = financeId;
  expect(await getRemainingBucketUnits({ clientId: clientB, currentDate: '2026-03-15' })).toEqual([
    expect.objectContaining({ contract_line_id: lineB, display_label: 'Client B pool', remaining_minutes: 780 }),
  ]);
});
