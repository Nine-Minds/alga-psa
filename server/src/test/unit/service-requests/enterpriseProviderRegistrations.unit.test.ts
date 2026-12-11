import { describe, expect, it } from 'vitest';

import { getServiceRequestEnterpriseProviderRegistrations } from '../../../../../ee/server/src/lib/service-requests/providers';

describe('enterprise service request provider registrations', () => {
  it('T005: EE entrypoint returns workflow and advanced provider registrations', async () => {
    const registrations = await getServiceRequestEnterpriseProviderRegistrations();

    expect(registrations.executionProviders.map((provider) => provider.key).sort()).toEqual([
      'license-order-stripe',
      'ticket-plus-workflow',
      'workflow-only',
    ]);

    expect(registrations.formBehaviorProviders.map((provider) => provider.key)).toEqual(['advanced']);
    expect(registrations.visibilityProviders.map((provider) => provider.key)).toEqual([]);
    expect(registrations.templateProviders.map((provider) => provider.key)).toEqual([
      'ee-starter-pack',
      'appliance-license',
    ]);
  });

  describe('license order delete blocker', () => {
    async function blockerFor(workflowExecutionId: string | null) {
      const registrations = await getServiceRequestEnterpriseProviderRegistrations();
      const provider = registrations.executionProviders.find(
        (candidate) => candidate.key === 'license-order-stripe'
      );
      expect(provider?.getSubmissionDeleteBlocker).toBeTypeOf('function');
      return provider!.getSubmissionDeleteBlocker!({
        tenant: '11111111-1111-1111-1111-111111111111',
        submissionId: '22222222-2222-2222-2222-222222222222',
        executionStatus: 'succeeded',
        workflowExecutionId,
        config: {},
      });
    }

    it('keeps an order whose Stripe checkout is still to be matched', async () => {
      await expect(blockerFor('stripe_session_cs_test_123')).resolves.toMatchObject({
        reasonCode: 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT',
        reason: expect.stringContaining('Stripe checkout'),
      });
    });

    it('keeps an order whose license was issued', async () => {
      await expect(blockerFor('license-issued-connected:CLAIM-123')).resolves.toMatchObject({
        reasonCode: 'LICENSE_ORDER_LICENSE_ISSUED',
        reason: expect.stringContaining('issued license'),
      });
      await expect(blockerFor('license-issued-airgap:2027-01-01')).resolves.toMatchObject({
        reasonCode: 'LICENSE_ORDER_LICENSE_ISSUED',
        reason: expect.stringContaining('issued license'),
      });
    });

    it('releases an order that never reached Stripe', async () => {
      await expect(blockerFor(null)).resolves.toBeNull();
      await expect(blockerFor('')).resolves.toBeNull();
    });
  });
});
