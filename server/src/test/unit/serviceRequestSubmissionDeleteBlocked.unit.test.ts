import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createTenantKnexMock, deleteSubmissionMock, revalidatePathMock } = vi.hoisted(() => ({
  createTenantKnexMock: vi.fn(),
  deleteSubmissionMock: vi.fn(),
  revalidatePathMock: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, createTenantKnex: createTenantKnexMock };
});

vi.mock('../../lib/service-requests', async () => {
  const actual =
    await vi.importActual<typeof import('../../lib/service-requests')>('../../lib/service-requests');
  return {
    ...actual,
    serviceRequestSubmissionBelongsToDefinition: vi.fn(async () => true),
    deleteServiceRequestSubmission: deleteSubmissionMock,
  };
});

import { hasPermission } from '@alga-psa/auth';
import { ServiceRequestSubmissionDeleteBlockedError } from '../../lib/service-requests';
import { deleteServiceRequestDefinitionSubmissionAction } from '../../app/msp/service-requests/actions';

const DEFINITION_ID = '00000000-0000-0000-0000-0000000004a1';
const SUBMISSION_ID = '00000000-0000-0000-0000-0000000004b2';

/**
 * A provider refusing to lose a submission (an in-flight payment, an issued license) is an
 * expected outcome, not a crash: the reason has to reach the editor in the result, because a
 * thrown message is redacted in production.
 */
describe('deleteServiceRequestDefinitionSubmissionAction refusals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    vi.mocked(hasPermission).mockResolvedValue(true);
  });

  it('returns the provider reason code and its English fallback instead of throwing', async () => {
    deleteSubmissionMock.mockRejectedValue(
      new ServiceRequestSubmissionDeleteBlockedError(
        'This request has a Stripe checkout in flight.',
        'license-order-stripe',
        'LICENSE_ORDER_CHECKOUT_IN_FLIGHT'
      )
    );

    // The code is what the editor translates; the prose only backs it up.
    await expect(
      deleteServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).resolves.toEqual({
      deleted: false,
      blockedReasonCode: 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT',
      blockedReason: 'This request has a Stripe checkout in flight.',
    });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('reports a completed delete and revalidates the list', async () => {
    deleteSubmissionMock.mockResolvedValue(true);

    await expect(
      deleteServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).resolves.toEqual({ deleted: true });
    expect(revalidatePathMock).toHaveBeenCalledWith('/msp/service-requests');
  });

  it('lets an unexpected failure surface', async () => {
    deleteSubmissionMock.mockRejectedValue(new Error('connection terminated'));

    await expect(
      deleteServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).rejects.toThrow('connection terminated');
  });
});
