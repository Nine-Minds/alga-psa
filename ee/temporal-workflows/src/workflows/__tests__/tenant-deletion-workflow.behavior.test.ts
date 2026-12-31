import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantDeletionInput } from '../../types/tenant-deletion-types';

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  handlers: new Map<string, (value?: any) => any>(),
  activities: new Map<string, ReturnType<typeof vi.fn>>(),
  patched: true,
  rollback: false,
  rollbackSignal: null as Record<string, unknown> | null,
}));
vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => new Proxy({}, { get: (_target, name: string) => {
    if (!harness.activities.has(name)) harness.activities.set(name, vi.fn());
    return harness.activities.get(name);
  } }),
  defineSignal: (name: string) => name,
  defineQuery: (name: string) => name,
  setHandler: (name: string, handler: (value?: any) => any) => harness.handlers.set(name, handler),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  patched: () => harness.patched,
  uuid4: () => 'deletion-fixture',
  workflowInfo: () => ({ workflowId: 'deletion-workflow-fixture', firstExecutionRunId: 'first-run' }),
  executeChild: async () => ({ success: true, exportId: 'export-fixture', bucket: 'synthetic', s3Key: 'tenant-backup' }),
  sleep: vi.fn(),
  condition: async (predicate: () => boolean) => {
    if (harness.rollback) harness.handlers.get('rollbackDeletion')!(harness.rollbackSignal ?? { reason: 'Test rollback', rolledBackBy: 'operator' });
    return predicate();
  },
}));
import { tenantDeletionWorkflow } from '../tenant-deletion-workflow';

beforeEach(() => {
  harness.calls.length = 0;
  harness.handlers.clear();
  harness.patched = true;
  harness.rollback = false;
  harness.rollbackSignal = null;
  const outputs: Record<string, unknown> = {
    validateTenantDeletion: { valid: true }, getTenantName: 'Synthetic tenant',
    cancelTenantStripeSubscription: { canceled: true }, deleteTenantData: { success: true },
    deleteTenantSchedules: { deletedScheduleIds: ['schedule-fixture'] },
    linkSubscriptionToExistingTenant: { linked: true, duplicateActiveSubscription: false },
    stampStripeCustomerTenant: { outcome: 'stamped' },
  };
  for (const [name, activity] of harness.activities) {
    activity.mockReset().mockImplementation(async () => { harness.calls.push(name); return outputs[name] ?? {}; });
  }
});
const input = (triggerSource: TenantDeletionInput['triggerSource'] = 'manual') => ({ tenantId: 'tenant-fixture', triggerSource });
const relevant = (names: string[]) => harness.calls.filter(name => names.includes(name));

it.each(['manual', 'nineminds_extension', 'stripe_webhook', 'apple_iap_webhook'] as const)(
  'suspends all tenant activity before trigger-specific work and tears down providers before deleting data (%s)', async trigger => {
    expect(await tenantDeletionWorkflow(input(trigger))).toMatchObject({ success: true, status: 'deleted' });
    const expected = ['deactivateAllTenantUsers', 'suspendTenantEmailIngestion', 'suspendTenantBackgroundActivity'];
    if (trigger === 'manual' || trigger === 'nineminds_extension') expected.push('cancelTenantStripeSubscription');
    expected.push('deleteTenantSchedules', 'teardownTenantEmailIngestion', 'deleteTenantData');
    expect(relevant([...expected, 'cancelTenantStripeSubscription'])).toEqual(expected);
    expect(harness.activities.get('deleteTenantData')).toHaveBeenCalledWith('tenant-fixture', 'deletion-fixture');
    expect(harness.handlers.get('getDeletionState')!()).toMatchObject({ status: 'deleted', step: 'completed' });
  },
);

it.each([undefined, 'resumeTenantEmailIngestion', 'resumeTenantBackgroundActivity'])(
  'rollback reactivates users then resumes services, containing failure in %s', async failingActivity => {
    harness.rollback = true;
    if (failingActivity) harness.activities.get(failingActivity)!.mockImplementation(async () => {
      harness.calls.push(failingActivity); throw new Error('Synthetic provider unavailable');
    });
    expect(await tenantDeletionWorkflow(input())).toMatchObject({ success: true, status: 'rolled_back' });
    expect(relevant(['reactivateTenantUsers', 'resumeTenantEmailIngestion', 'resumeTenantBackgroundActivity', 'removeClientCanceledTag', 'reactivateMasterTenantClient'])).toEqual([
      'reactivateTenantUsers', 'resumeTenantEmailIngestion', 'resumeTenantBackgroundActivity', 'removeClientCanceledTag', 'reactivateMasterTenantClient',
    ]);
    expect(harness.activities.get('deleteTenantData')).not.toHaveBeenCalled();
    expect(harness.activities.get('updateDeletionStatus')).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rolled_back' }));
  },
);

it('continues deletion after provider teardown fails', async () => {
  harness.activities.get('teardownTenantEmailIngestion')!.mockImplementation(async () => {
    harness.calls.push('teardownTenantEmailIngestion'); throw new Error('Synthetic teardown failure');
  });
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'deleted' });
  expect(relevant(['teardownTenantEmailIngestion', 'deleteTenantData'])).toEqual(['teardownTenantEmailIngestion', 'deleteTenantData']);
});

it('ends co-managed sponsorships after provider teardown and before deleting data', async () => {
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'deleted' });
  expect(relevant(['teardownTenantEmailIngestion', 'endTenantCoManagedSponsorships', 'deleteTenantData']))
    .toEqual(['teardownTenantEmailIngestion', 'endTenantCoManagedSponsorships', 'deleteTenantData']);
  expect(harness.activities.get('endTenantCoManagedSponsorships')).toHaveBeenCalledWith('tenant-fixture');
});

it('a tenant with no co-managed schema or relationships deletes exactly as before (the step reports nothing and does not throw)', async () => {
  harness.activities.get('endTenantCoManagedSponsorships')!.mockImplementation(async () => {
    harness.calls.push('endTenantCoManagedSponsorships'); return { terminated: 0, unaccepted: 0, releasedSeats: 0 };
  });
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'deleted' });
  expect(harness.activities.get('deleteTenantData')).toHaveBeenCalled();
  expect(harness.activities.get('updateDeletionStatus')).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
});

it('stops before deleting data when co-managed sponsorships cannot be ended', async () => {
  // Deleting a sponsor with live co-managed customers would strand them.
  harness.activities.get('endTenantCoManagedSponsorships')!.mockImplementation(async () => {
    harness.calls.push('endTenantCoManagedSponsorships'); throw new Error('CLEANUP_INCOMPLETE');
  });
  await expect(tenantDeletionWorkflow(input())).rejects.toThrow(/co-managed sponsorships/);
  expect(harness.activities.get('deleteTenantData')).not.toHaveBeenCalled();
  expect(harness.activities.get('updateDeletionStatus')).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
});

it('removes stored conversation files after ending sponsorships and before deleting data', async () => {
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'deleted' });
  expect(relevant(['endTenantCoManagedSponsorships', 'removeTenantConversationFileObjects', 'deleteTenantData']))
    .toEqual(['endTenantCoManagedSponsorships', 'removeTenantConversationFileObjects', 'deleteTenantData']);
  expect(harness.activities.get('removeTenantConversationFileObjects')).toHaveBeenCalledWith('tenant-fixture');
});

it('stops before deleting data when stored conversation files cannot be removed', async () => {
  // The rows deleted next are the only record of the objects.
  harness.activities.get('removeTenantConversationFileObjects')!.mockImplementation(async () => {
    harness.calls.push('removeTenantConversationFileObjects');
    throw new Error('Activity task failed', { cause: new Error('storage unreachable') });
  });
  await expect(tenantDeletionWorkflow(input())).rejects.toThrow('Could not remove stored conversation files: storage unreachable');
  expect(harness.activities.get('deleteTenantData')).not.toHaveBeenCalled();
  expect(harness.activities.get('updateDeletionStatus')).toHaveBeenCalledWith(expect.objectContaining({
    status: 'failed', error: 'Could not remove stored conversation files: storage unreachable',
  }));
});

it('does not schedule the conversation file step on a legacy path, and still deletes', async () => {
  harness.patched = false;
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'deleted' });
  expect(harness.activities.get('removeTenantConversationFileObjects')).not.toHaveBeenCalled();
  expect(harness.activities.get('deleteTenantData')).toHaveBeenCalled();
});

it.each([false, true])('omits newly patched suspension/resume activities on a legacy path (rollback=%s)', async rollback => {
  harness.patched = false;
  harness.rollback = rollback;
  expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: rollback ? 'rolled_back' : 'deleted' });
  for (const name of ['suspendTenantEmailIngestion', 'suspendTenantBackgroundActivity', 'resumeTenantEmailIngestion', 'resumeTenantBackgroundActivity', 'teardownTenantEmailIngestion', 'endTenantCoManagedSponsorships']) {
    expect(harness.activities.get(name)).not.toHaveBeenCalled();
  }
});

describe('reactivation stamps the Stripe customer', () => {
  const reactivate = () => {
    harness.rollback = true;
    harness.rollbackSignal = {
      reason: 'Reactivation', rolledBackBy: 'checkout',
      reactivation: {
        checkoutSessionId: 'cs_fixture', stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
        stripeSubscriptionItemId: 'si_fixture', stripePriceId: 'price_fixture', sendPasswordReset: false,
      },
    };
  };

  it('stamps the customer after the subscription stamp', async () => {
    reactivate();
    expect(await tenantDeletionWorkflow(input())).toMatchObject({ status: 'rolled_back' });
    expect(relevant(['stampReactivationSubscriptionMetadata', 'stampStripeCustomerTenant'])).toEqual([
      'stampReactivationSubscriptionMetadata', 'stampStripeCustomerTenant',
    ]);
    expect(harness.activities.get('stampStripeCustomerTenant')).toHaveBeenCalledWith({ tenantId: 'tenant-fixture', stripeCustomerId: 'cus_fixture' });
    expect(harness.activities.get('recordStripeCustomerStampAlert')).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', async () => ({ outcome: 'refused', reason: 'customer_names_other_tenant' }), 'customer_names_other_tenant'],
    ['retries exhausted', async () => { throw new Error('Stripe unavailable'); }, 'stamp_retries_exhausted'],
  ])('alerts without failing the reactivation when the stamp is %s', async (_name, impl, reason) => {
    reactivate();
    harness.activities.get('stampStripeCustomerTenant')!.mockImplementation(impl);
    expect(await tenantDeletionWorkflow(input())).toMatchObject({ success: true, status: 'rolled_back' });
    expect(harness.activities.get('recordStripeCustomerStampAlert')).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-fixture', stripeCustomerId: 'cus_fixture', reason, source: 'reactivation',
    }));
    expect(harness.activities.get('updateDeletionStatus')).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rolled_back' }));
  });

  it('skips the customer stamp on the legacy (unpatched) path', async () => {
    reactivate();
    harness.patched = false;
    await tenantDeletionWorkflow(input());
    expect(harness.activities.get('stampReactivationSubscriptionMetadata')).toHaveBeenCalled();
    expect(harness.activities.get('stampStripeCustomerTenant')).not.toHaveBeenCalled();
  });
});
