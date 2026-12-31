import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn(), resolve: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@alga-psa/licensing', () => ({ getLicenseStateRow: mocks.read, resolveSelfHostTier: mocks.resolve }));

beforeEach(() => { vi.resetModules(); mocks.read.mockReset(); mocks.resolve.mockReset(); });

it('reports self-host from the row and false when the row cannot be read', async () => {
  const { isSelfHostLicensingForRender } = await import('@/lib/getRenderLicenseState');
  mocks.read.mockResolvedValue({ id: 1 });
  mocks.resolve.mockReturnValue({ tier: 'pro' });
  await expect(isSelfHostLicensingForRender()).resolves.toBe(true);
  mocks.resolve.mockReturnValue(null);
  await expect(isSelfHostLicensingForRender()).resolves.toBe(false);
  mocks.read.mockRejectedValue(new Error('db down'));
  await expect(isSelfHostLicensingForRender()).resolves.toBe(false);
});
