import { describe, expect, it, vi } from 'vitest';
import * as licenseActions from '@enterprise/lib/actions/license-actions';
import { lookupByHost, validate } from '@enterprise/lib/services/installDomains';

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn() } }));

describe('Community Edition compatibility', () => {
  it('keeps the license reduction action available with its CE response', async () => {
    expect(licenseActions).not.toHaveProperty('reduceLicenseCount');
    await expect(licenseActions.reduceLicenseCountAction(2)).resolves.toEqual({
      success: false,
      error: 'This feature is only available in Enterprise Edition',
    });
  });

  it('resolves the install domain helpers to the CE stubs', async () => {
    await expect(validate({ tenant: 'tenant-id', extension: 'extension-id', hash: 'sha256:hash' }))
      .rejects.toThrow('Extension domain validation is an Enterprise Edition feature');
    await expect(lookupByHost('runner.example.com'))
      .rejects.toThrow('Extension domain lookup is an Enterprise Edition feature');
  });
});
