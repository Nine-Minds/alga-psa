import { describe, expect, it } from 'vitest';
import {
  isLegacyMicrosoftPlaceholderAccountId,
  resolveEffectiveMicrosoftProviderAccountId,
} from './microsoftOAuthLinkIdentity';

const VALID_OID_A = 'a1b2c3d4-e5f6-4789-abcd-0123456789ab';
const VALID_OID_B = '11111111-2222-4333-8444-555555555555';

describe('microsoftOAuthLinkIdentity', () => {
  it('identifies legacy Microsoft placeholder account IDs matching user_id (trimmed, case-insensitive)', () => {
    expect(isLegacyMicrosoftPlaceholderAccountId('user-123', 'user-123')).toBe(true);
    expect(isLegacyMicrosoftPlaceholderAccountId('  USER-123  ', 'user-123')).toBe(true);
    expect(isLegacyMicrosoftPlaceholderAccountId('user-123', '  USER-123 ')).toBe(true);
    expect(
      isLegacyMicrosoftPlaceholderAccountId(
        VALID_OID_A.toUpperCase(),
        VALID_OID_A,
      ),
    ).toBe(true);

    expect(resolveEffectiveMicrosoftProviderAccountId('user-123', 'user-123')).toBeUndefined();
    expect(resolveEffectiveMicrosoftProviderAccountId('  USER-123  ', 'user-123')).toBeUndefined();
    expect(
      resolveEffectiveMicrosoftProviderAccountId(`  ${VALID_OID_A.toUpperCase()}  `, VALID_OID_A),
    ).toBeUndefined();
  });

  it('treats non-GUID placeholders (bulk-SSO emails, pairwise subs, malformed UUIDs) as unlinked', () => {
    for (const placeholder of [
      'alice@contoso.com',
      '  ALICE@CONTOSO.COM  ',
      'AAAAAAAAAAAAAAAAAAAA-pairwise-sub_1234',
      'oid-real-123',
      `{${VALID_OID_A}}`,
      VALID_OID_A.replace(/-/g, ''),
      'g1b2c3d4-e5f6-4789-abcd-0123456789ab',
    ]) {
      expect(isLegacyMicrosoftPlaceholderAccountId(placeholder, VALID_OID_B)).toBe(true);
      expect(resolveEffectiveMicrosoftProviderAccountId(placeholder, VALID_OID_B)).toBeUndefined();
      expect(isLegacyMicrosoftPlaceholderAccountId(placeholder, undefined)).toBe(true);
      expect(resolveEffectiveMicrosoftProviderAccountId(placeholder, undefined)).toBeUndefined();
    }
  });

  it('preserves genuine canonical GUID Microsoft object IDs and fails closed when userId is missing', () => {
    expect(isLegacyMicrosoftPlaceholderAccountId(VALID_OID_A, VALID_OID_B)).toBe(false);
    expect(
      resolveEffectiveMicrosoftProviderAccountId(`  ${VALID_OID_A}  `, VALID_OID_B),
    ).toBe(VALID_OID_A);
    expect(
      resolveEffectiveMicrosoftProviderAccountId(`  ${VALID_OID_A.toUpperCase()}  `, 'user-123'),
    ).toBe(VALID_OID_A.toUpperCase());
    expect(isLegacyMicrosoftPlaceholderAccountId(VALID_OID_A, undefined)).toBe(false);
    expect(resolveEffectiveMicrosoftProviderAccountId(VALID_OID_A, undefined)).toBe(
      VALID_OID_A,
    );
  });

  it('treats empty or non-string provider_account_id values as unlinked', () => {
    for (const empty of [undefined, null, '', '   ', 123, {}]) {
      expect(isLegacyMicrosoftPlaceholderAccountId(empty, VALID_OID_B)).toBe(false);
      expect(resolveEffectiveMicrosoftProviderAccountId(empty, VALID_OID_B)).toBeUndefined();
    }
    expect(isLegacyMicrosoftPlaceholderAccountId('', '')).toBe(false);
    expect(isLegacyMicrosoftPlaceholderAccountId('   ', '   ')).toBe(false);
  });
});
