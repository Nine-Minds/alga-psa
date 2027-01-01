import { beforeEach, describe, expect, it, vi } from 'vitest';
import { probeCredentialsVaultTierOk } from '@alga-psa/clients/lib/credentialsVaultProbe';

const { isEnterpriseRef, getCredentialsContextMock } = vi.hoisted(() => ({
  isEnterpriseRef: { value: true },
  getCredentialsContextMock: vi.fn(),
}));

vi.mock('@alga-psa/core/features', () => ({
  get isEnterprise() {
    return isEnterpriseRef.value;
  },
}));

vi.mock('@enterprise/lib/actions/credentials/credentialActions', () => ({
  getCredentialsContext: getCredentialsContextMock,
}));

describe('probeCredentialsVaultTierOk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isEnterpriseRef.value = true;
  });

  it('skips the EE credentials module and returns undefined in CE', async () => {
    isEnterpriseRef.value = false;
    await expect(probeCredentialsVaultTierOk()).resolves.toBeUndefined();
    expect(getCredentialsContextMock).not.toHaveBeenCalled();
  });

  it('returns the tierOk boolean in EE', async () => {
    getCredentialsContextMock.mockResolvedValue({ tierOk: true });
    await expect(probeCredentialsVaultTierOk()).resolves.toBe(true);
    expect(getCredentialsContextMock).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when tierOk is missing', async () => {
    getCredentialsContextMock.mockResolvedValue({});
    await expect(probeCredentialsVaultTierOk()).resolves.toBeUndefined();
  });
});
