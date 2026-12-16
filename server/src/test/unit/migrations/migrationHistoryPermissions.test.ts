import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractMigrationApplier, TimeEntryMigrationApplier } from '../../../lib/migrations/appliers/entityAppliers';
import { ApplierContext } from '@alga-psa/jobs/lib/migrations/apply/context';

const checks = vi.hoisted(() => ({
  permission: vi.fn(),
  delegation: vi.fn(),
  assignee: vi.fn(),
  scope: vi.fn(),
  ticket: vi.fn(),
  insert: vi.fn(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: checks.permission }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getUserWithRoles: async () => ({ user_id: 'operator', tenant: 'tenant', user_type: 'internal' }),
  tenantDb: () => ({
    table: () => ({
      where: () => ({ first: async () => ({ user_id: 'technician' }) }),
      insert: checks.insert,
    }),
  }),
}));
vi.mock('@alga-psa/scheduling/actions/timeEntryDelegationAuth', () => ({ assertCanActOnBehalf: checks.delegation }));
vi.mock('@alga-psa/scheduling/lib/timeEntryCreateScope', () => ({ assertTimeEntryCreateInScope: checks.scope }));
vi.mock('@alga-psa/scheduling/lib/timeEntryAuthorization', () => ({ assertTimeEntryWorkItemAccess: checks.ticket }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', async original => ({
  ...await original<typeof import('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee')>(),
  assertHumanWorkAssignee: checks.assignee,
}));

const trx = {} as never;
const time = {
  technician_external_identifier: 'tech', ticket_package_record_id: 'source-ticket',
  starts_at: '2026-02-11T10:00:00Z', duration_minutes: 30,
};
function context() {
  const actor = new ApplierContext('tenant', 'job', 1, 'operator', {
    technicians: { userMapping: { tech: 'technician' } },
  }, {} as never);
  vi.spyOn(actor, 'resolveReference').mockResolvedValue('target-ticket');
  return actor;
}

describe('historical migration writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    checks.permission.mockResolvedValue(true);
  });

  it.each([
    ['billing', new ContractMigrationApplier()],
    ['time_entry', new TimeEntryMigrationApplier()],
  ] as const)('rechecks %s creation at the write even after dispatch', async (resource, applier) => {
    checks.permission.mockResolvedValue(false);
    await expect(applier.apply(trx, context(), time)).rejects.toThrow(`AMP_PERMISSION_DENIED:${resource}:create`);
    expect(checks.permission).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'operator' }), resource, 'create', trx);
    expect(checks.insert).not.toHaveBeenCalled();
  });

  it.each(['delegation', 'assignee', 'scope', 'ticket'] as const)('refuses time when %s fails', async check => {
    checks[check].mockRejectedValueOnce(new Error('Permission denied: Cannot access ticket'));
    await expect(new TimeEntryMigrationApplier().apply(trx, context(), time)).rejects.toThrow('TIME_ENTRY_SCOPE_DENIED');
    expect(checks.insert).not.toHaveBeenCalled();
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
    expect(checks.insert).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'technician', work_item_id: 'target-ticket', billable_duration: 0,
    }));
  });
});
