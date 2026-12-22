import { describe, expect, it } from 'vitest';
import {
  isLegacyMicrosoftPlaceholderAccountId,
  resolveEffectiveMicrosoftProviderAccountId,
} from './microsoftOAuthLinkIdentity';

describe('microsoftOAuthLinkIdentity', () => {
  it('identifies legacy Microsoft placeholder account IDs matching user_id (trimmed, case-insensitive)', () => {
    expect(isLegacyMicrosoftPlaceholderAccountId('user-123', 'user-123')).toBe(true);
    expect(isLegacyMicrosoftPlaceholderAccountId('  USER-123  ', 'user-123')).toBe(true);
    expect(isLegacyMicrosoftPlaceholderAccountId('user-123', '  USER-123 ')).toBe(true);
    expect(
      isLegacyMicrosoftPlaceholderAccountId(
        'A1B2C3D4-E5F6-4789-ABCD-0123456789AB',
        'a1b2c3d4-e5f6-4789-abcd-0123456789ab',
      ),
    ).toBe(true);

    expect(resolveEffectiveMicrosoftProviderAccountId('user-123', 'user-123')).toBeUndefined();
    expect(resolveEffectiveMicrosoftProviderAccountId('  USER-123  ', 'user-123')).toBeUndefined();
  });

  it('preserves real Microsoft object IDs and fails closed when userId is missing', () => {
    expect(isLegacyMicrosoftPlaceholderAccountId('oid-real-123', 'user-123')).toBe(false);
    expect(resolveEffectiveMicrosoftProviderAccountId('  oid-real-123  ', 'user-123')).toBe(
      'oid-real-123',
    );
    expect(isLegacyMicrosoftPlaceholderAccountId('oid-real-123', undefined)).toBe(false);
    expect(resolveEffectiveMicrosoftProviderAccountId('oid-real-123', undefined)).toBe(
      'oid-real-123',
    );
  });

  it('treats empty or non-string provider_account_id values as unlinked', () => {
    for (const empty of [undefined, null, '', '   ', 123, {}]) {
      expect(isLegacyMicrosoftPlaceholderAccountId(empty, 'user-123')).toBe(false);
      expect(resolveEffectiveMicrosoftProviderAccountId(empty, 'user-123')).toBeUndefined();
    }
    expect(isLegacyMicrosoftPlaceholderAccountId('', '')).toBe(false);
    expect(isLegacyMicrosoftPlaceholderAccountId('   ', '   ')).toBe(false);
  });
});
