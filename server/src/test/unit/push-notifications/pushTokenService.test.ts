import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSelect, mockWhere, mockTable, mockGetConnection } = vi.hoisted(() => {
  const mockWhere = vi.fn();
  const mockSelect = vi.fn(() => ({ where: mockWhere }));
  const mockTable = vi.fn(() => ({ select: mockSelect }));
  const mockGetConnection = vi.fn();
  return { mockSelect, mockWhere, mockTable, mockGetConnection };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({ table: mockTable })),
}));

vi.mock('../../../lib/db/db', () => ({
  getConnection: (...args: unknown[]) => mockGetConnection(...args),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { getActivePushTokensForUser } from '../../../lib/pushNotifications/pushTokenService';

describe('pushTokenService.getActivePushTokensForUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConnection.mockResolvedValue({});
  });

  it('selects app_version and push_priority_threshold for active user tokens', async () => {
    const rows = [
      {
        mobile_push_token_id: 'tok-1',
        expo_push_token: 'ExponentPushToken[abc]',
        device_id: 'dev-1',
        platform: 'ios',
        app_version: '2.1.0',
        push_priority_threshold: 'low' as const,
      },
    ];
    mockWhere.mockResolvedValue(rows);

    const result = await getActivePushTokensForUser('tenant-1', 'user-1');

    expect(mockTable).toHaveBeenCalledWith('mobile_push_tokens');
    expect(mockSelect).toHaveBeenCalledWith(
      'mobile_push_token_id',
      'expo_push_token',
      'device_id',
      'platform',
      'app_version',
      'push_priority_threshold',
    );
    expect(mockWhere).toHaveBeenCalledWith({ user_id: 'user-1', is_active: true });
    expect(result).toEqual(rows);
  });
});
