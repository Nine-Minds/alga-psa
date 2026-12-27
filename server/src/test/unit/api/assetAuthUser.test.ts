import { describe, expect, it } from 'vitest';
import { toAssetAuthUser } from '../../../lib/api/middleware/assetAuthUser';

describe('T003 verified asset API principal', () => {
  it.each(['internal', 'client', 'service'])('preserves the %s user and verified request restrictions', (userType) => {
    const roles = [{ role_id: 'role' }];
    expect(toAssetAuthUser({
      userId: 'actor',
      apiKeyId: 'verified-key',
      viaPrincipalUserId: 'delegate',
      user: { user_id: 'actor', user_type: userType, client_id: 'client', roles, portfolioClientIds: ['portfolio'] },
    })).toMatchObject({
      user_id: 'actor',
      user_type: userType,
      apiKeyId: 'verified-key',
      viaPrincipalUserId: 'delegate',
      clientId: 'client',
      portfolioClientIds: ['portfolio'],
      roles,
    });
  });

  it('uses only the transport key identity and refuses a missing user', () => {
    expect(toAssetAuthUser({ userId: 'actor', user: null })).toBeNull();
    expect(toAssetAuthUser({ userId: 'actor', user: { user_id: 'actor', apiKeyId: 'user-property' } })?.apiKeyId).toBeUndefined();
  });
});
