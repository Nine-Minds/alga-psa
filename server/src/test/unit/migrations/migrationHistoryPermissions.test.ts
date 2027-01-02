import type { Knex } from 'knex';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractMigrationApplier, TimeEntryMigrationApplier } from '../../../lib/migrations/appliers/entityAppliers';
import { ApplierContext } from '@alga-psa/jobs/lib/migrations/apply/context';

const checks = vi.hoisted(() => ({
  permission: vi.fn(),
  delegation: vi.fn(),
  assignee: vi.fn(),
  scope: vi.fn(),
  ticket: vi.fn(),
  assignment: vi.fn(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: checks.permission }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getUserWithRoles: async () => ({ user_id: 'operator', tenant: 'tenant', user_type: 'internal' }),
}));
vi.mock('@alga-psa/shared/billingClients', async original => ({
  ...await original<typeof import('@alga-psa/shared/billingClients')>(),
  createClientContractAssignment: checks.assignment,
}));
vi.mock('@alga-psa/scheduling/lib/timeEntryDelegationCore', () => ({ assertCanActOnBehalf: checks.delegation }));
vi.mock('@alga-psa/scheduling/lib/timeEntryCreateScope', () => ({ assertTimeEntryCreateInScope: checks.scope }));
vi.mock('@alga-psa/scheduling/lib/timeEntryAuthorization', () => ({ assertTimeEntryWorkItemAccess: checks.ticket }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', async original => ({
  ...await original<typeof import('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee')>(),
  assertHumanWorkAssignee: checks.assignee,
}));

let fixture: ReturnType<typeof itilSqliteKnex>;
let trx: Knex.Transaction;
const time = {
  technician_external_identifier: 'tech', ticket_package_record_id: 'source-ticket',
  starts_at: '2026-02-11T10:00:00Z', duration_minutes: 30,
};
function context() {
  const actor = new ApplierContext('tenant', 'job', 1, 'operator', {
    technicians: { userMapping: { tech: 'technician' } },
  }, {} as never);
  vi.spyOn(actor, 'resolveReference').mockImplementation(async (_, entity) => entity === 'tickets' ? 'target-ticket' : 'client');
  return actor;
}

describe('historical migration writes', () => {
  beforeEach(async () => {
    fixture = itilSqliteKnex();
    fixture.sqlite.exec(`
      CREATE TABLE users (tenant text, user_id text, user_type text, is_inactive integer, timezone text);
      INSERT INTO users VALUES ('tenant', 'technician', 'internal', 0, NULL);
      CREATE TABLE tenant_settings (tenant text, settings text);
      INSERT INTO tenant_settings VALUES ('tenant', '{"timezone":"America/New_York"}');
      CREATE TABLE authorization_resolver_subjects (tenant text, resolver_id text, user_id text);
      INSERT INTO authorization_resolver_subjects VALUES ('other', 'co-managed-seat', 'technician');
      CREATE TABLE tickets (tenant text, ticket_id text);
      INSERT INTO tickets VALUES ('tenant', 'target-ticket'), ('other', 'target-ticket');
      CREATE TABLE time_entries (tenant text, entry_id text, user_id text, work_item_type text,
        work_item_id text, start_time text, end_time text, work_date text, work_timezone text,
        notes text, billing_mode text, billable_duration integer, service_id text);
      CREATE TABLE clients (tenant text, client_id text, default_currency_code text);
      INSERT INTO clients VALUES ('tenant', 'client', 'EUR');
      CREATE TABLE default_billing_settings (tenant text, default_currency_code text);
      INSERT INTO default_billing_settings VALUES ('tenant', 'USD');
      CREATE TABLE contracts (tenant text, contract_id text, owner_client_id text, contract_name text,
        contract_description text, start_date text, end_date text, billing_frequency text,
        currency_code text, is_template integer, status text, is_active integer);
    `);
    trx = await fixture.db.transaction();
    vi.clearAllMocks();
    checks.permission.mockResolvedValue(true);
  });

  afterEach(async () => {
    await trx.rollback();
    await fixture.close();
  });

  it.each([
    ['billing', new ContractMigrationApplier()],
    ['time_entry', new TimeEntryMigrationApplier()],
  ] as const)('rechecks %s creation at the write even after dispatch', async (resource, applier) => {
    checks.permission.mockResolvedValue(false);
    await expect(applier.apply(trx, context(), time)).rejects.toThrow(`AMP_PERMISSION_DENIED:${resource}:create`);
    expect(checks.permission).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'operator' }), resource, 'create', trx);
    expect(await trx('time_entries')).toHaveLength(0);
    expect(await trx('contracts')).toHaveLength(0);
  });

  it.each(['delegation', 'assignee', 'scope', 'ticket'] as const)('refuses time when %s fails', async check => {
    checks[check].mockRejectedValueOnce(new Error('Permission denied: Cannot access ticket'));
    await expect(new TimeEntryMigrationApplier().apply(trx, context(), time)).rejects.toThrow('TIME_ENTRY_SCOPE_DENIED');
    expect(await trx('time_entries')).toHaveLength(0);
    expect(await trx('contracts')).toHaveLength(0);
  });

  it('reports a ticket the importing operator cannot see as out of scope', async () => {
    // The ticket is proven to exist above the access check, which conceals a hidden ticket as missing.
    checks.ticket.mockRejectedValueOnce(new Error('Ticket not found'));
    await expect(new TimeEntryMigrationApplier().apply(trx, context(), time)).rejects.toThrow('TIME_ENTRY_SCOPE_DENIED');
    expect(await trx('time_entries')).toHaveLength(0);
  });

  it('checks the operator against the mapped technician and resolved ticket before writing', async () => {
    await new TimeEntryMigrationApplier().apply(trx, context(), time);
    const actor = expect.objectContaining({ user_id: 'operator' });
    expect(checks.delegation).toHaveBeenCalledWith(actor, 'tenant', 'technician', trx);
    expect(checks.assignee).toHaveBeenCalledWith(trx, 'tenant', ['technician'], { kind: 'ticket', ticketId: 'target-ticket' });
    expect(checks.scope).toHaveBeenCalledWith(trx, 'tenant', actor, 'technician', {
      work_item_type: 'ticket', work_item_id: 'target-ticket',
    });
    expect(checks.ticket).toHaveBeenCalledWith(trx, {
      tenant: 'tenant', user: actor, workItemType: 'ticket', workItemId: 'target-ticket',
    });
    expect(await trx('time_entries').first()).toMatchObject({
      user_id: 'technician', work_item_id: 'target-ticket', billable_duration: 0, billing_mode: 'commercial',
    });
  });

  it.each([
    [null, '2026-02-11', 'America/New_York'],
    ['Asia/Tokyo', '2026-02-12', 'Asia/Tokyo'],
  ])('books evening work on the local day of a technician with zone %s', async (timezone, work_date, work_timezone) => {
    await trx('users').where({ user_id: 'technician' }).update({ timezone });
    await new TimeEntryMigrationApplier().apply(trx, context(), { ...time, starts_at: '2026-02-12T01:00:00Z' });
    expect(await trx('time_entries').first()).toMatchObject({ start_time: '2026-02-12T01:00:00Z', work_date, work_timezone });
  });

  it.each([
    ['Yearly', null, 'annually', undefined],
    ['Every 3 Months', null, 'quarterly', undefined],
    [null, null, 'monthly', undefined],
    ['Semi-Annual', null, 'monthly', 'Semi-Annual'],
    [null, '{"__billing_frequency_text":"Bi-Weekly"}', 'monthly', 'Bi-Weekly'],
  ])('stores frequency %s (%s) as %s and reports unsupported wording', async (billing_frequency, extension_json, expected, warned) => {
    const result = await new ContractMigrationApplier().apply(trx, context(), {
      organization_package_record_id: 'org', name: 'Support', starts_on: '2026-02-01', billing_frequency, extension_json,
    });
    expect((await trx('contracts').first()).billing_frequency).toBe(expected);
    expect(result.warnings?.map(warning => JSON.parse(warning))).toEqual(warned
      ? [{ code: 'CONTRACT_BILLING_FREQUENCY_DEFAULTED', context: { frequency: warned } }] : undefined);
  });

  it('refuses a seat operator even when the role grants billing creation', async () => {
    await trx('authorization_resolver_subjects').insert({ tenant: 'tenant', resolver_id: 'co-managed-seat', user_id: 'operator' });
    await expect(new ContractMigrationApplier().apply(trx, context(), {})).rejects.toThrow('AMP_PERMISSION_DENIED:billing:create');
    expect(await trx('contracts')).toHaveLength(0);
  });

  it('skips an internal technician with a retained seat identity', async () => {
    await trx('authorization_resolver_subjects').insert({ tenant: 'tenant', resolver_id: 'co-managed-seat', user_id: 'technician' });
    await expect(new TimeEntryMigrationApplier().apply(trx, context(), time)).rejects.toThrow('TIME_ENTRY_TECHNICIAN_UNMAPPED');
    expect(await trx('time_entries')).toHaveLength(0);
  });

  it('rejects a deleted ledger target even if its ID exists in another tenant', async () => {
    await trx('tickets').where({ tenant: 'tenant' }).del();
    await expect(new TimeEntryMigrationApplier().apply(trx, context(), time)).rejects.toThrow('TIME_ENTRY_TICKET_UNAVAILABLE');
    expect(await trx('time_entries')).toHaveLength(0);
  });

  it.each([
    ['GBP', 'EUR', 'GBP'],
    [null, 'EUR', 'EUR'],
    [null, null, 'USD'],
  ])('resolves source %s and client %s currency and neutralizes license markers', async (currency, client, expected) => {
    await trx('clients').where({ tenant: 'tenant' }).update({ default_currency_code: client });
    await new ContractMigrationApplier().apply(trx, context(), {
      organization_package_record_id: 'org', name: 'Support', starts_on: '2026-02-01', currency,
      description: 'Note stripe_sub:one and stripe-sub:two',
    });
    expect(await trx('contracts').first()).toMatchObject({
      contract_description: 'Note stripe_sub :one and stripe-sub :two', currency_code: expected,
      status: 'draft', is_active: false,
    });
    expect(await trx('contracts').where('contract_description', 'like', '%stripe_sub:%')).toHaveLength(0);
    expect(checks.assignment).toHaveBeenCalledWith(trx, 'tenant', expect.objectContaining({ is_active: false }));
  });
});
