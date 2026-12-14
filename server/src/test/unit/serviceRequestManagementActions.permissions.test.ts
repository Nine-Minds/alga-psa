import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createTenantKnexMock } = vi.hoisted(() => ({
  createTenantKnexMock: vi.fn(),
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: createTenantKnexMock,
  };
});

import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import {
  cancelServiceRequestDefinitionSubmissionAction,
  createBlankServiceRequestDefinitionAction,
  deleteServiceRequestDefinitionSubmissionAction,
  listServiceRequestDefinitionsAction,
} from '../../app/msp/service-requests/actions';

const DEFINITION_ID = '00000000-0000-0000-0000-0000000004a1';
const SUBMISSION_ID = '00000000-0000-0000-0000-0000000004b2';

describe('service request management action permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    vi.mocked(getCurrentUser).mockResolvedValue({
      user_id: '00000000-0000-0000-0000-000000000123',
      tenant: '00000000-0000-0000-0000-000000000999',
      user_type: 'internal',
      roles: [],
    } as any);
  });

  it('denies create when the caller lacks service create permission', async () => {
    vi.mocked(hasPermission).mockResolvedValue(false);

    await expect(createBlankServiceRequestDefinitionAction()).rejects.toThrow(
      'Service permission "create" required'
    );
  });

  it('denies read actions for authenticated client users', async () => {
    vi.mocked(getCurrentUser).mockResolvedValue({
      user_id: '00000000-0000-0000-0000-000000000124',
      tenant: '00000000-0000-0000-0000-000000000999',
      user_type: 'client',
      roles: [],
    } as any);
    vi.mocked(hasPermission).mockResolvedValue(true);

    await expect(listServiceRequestDefinitionsAction()).rejects.toThrow('MSP user required');
  });

  // Retiring a submission is an update to the request it belongs to; removing it is a delete.
  // Both refuse before the submission is even looked up, so the mocked knex is never touched.
  it('denies cancelling a submission when the caller lacks service update permission', async () => {
    vi.mocked(hasPermission).mockResolvedValue(false);

    await expect(
      cancelServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).rejects.toThrow('Service permission "update" required');
  });

  it('denies deleting a submission when the caller lacks service delete permission', async () => {
    vi.mocked(hasPermission).mockResolvedValue(false);

    await expect(
      deleteServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).rejects.toThrow('Service permission "delete" required');
  });

  it('denies both submission mutations for authenticated client users', async () => {
    vi.mocked(getCurrentUser).mockResolvedValue({
      user_id: '00000000-0000-0000-0000-000000000124',
      tenant: '00000000-0000-0000-0000-000000000999',
      user_type: 'client',
      roles: [],
    } as any);
    vi.mocked(hasPermission).mockResolvedValue(true);

    await expect(
      cancelServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).rejects.toThrow('MSP user required');
    await expect(
      deleteServiceRequestDefinitionSubmissionAction(DEFINITION_ID, SUBMISSION_ID)
    ).rejects.toThrow('MSP user required');
  });
});
