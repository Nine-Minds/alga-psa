import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const overviewMock = vi.hoisted(() => vi.fn());
const { MspAlgaPayProfileError } = vi.hoisted(() => ({
  MspAlgaPayProfileError: class extends Error {},
}));

vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: {} })) }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: vi.fn(async () => true) } }));
vi.mock('../lib/authHelpers', () => ({ assertMspPermission: vi.fn() }));
vi.mock('../lib/algapayProfileHelper', () => ({
  MspAlgaPayProfileError,
  getMspAlgaPayBillingProfileOverview: overviewMock,
  isAlgaPayConfigError: () => false,
}));

import { getMspBillingProfileAlgaPaySettingsAction } from './algapayBillingProfileActions';

const messages = JSON.parse(readFileSync(
  resolve(__dirname, '../../../../server/public/locales/en/msp/clients.json'),
  'utf8',
));
const target = {
  clientId: '7f3f4b1e-93a5-4a87-9a52-0d1f4bb6a001',
  billingProfileId: '7f3f4b1e-93a5-4a87-9a52-0d1f4bb6a002',
};

describe('AlgaPay billing profile refusals', () => {
  beforeEach(() => {
    overviewMock.mockReset();
  });

  // These share one code in the helper; the key has to keep each reason apart.
  it.each([
    'AlgaPay connection is not ready.',
    'AlgaPay connection has been revoked.',
    'AlgaPay connection credentials are unavailable.',
  ])('translates "%s" as itself', async (message) => {
    overviewMock.mockRejectedValue(new MspAlgaPayProfileError(message));

    const result = await getMspBillingProfileAlgaPaySettingsAction(target) as unknown as { messageKey: string };
    const key = result.messageKey.replace('msp/clients:errors.algapay.', '');
    expect(messages.errors.algapay[key]).toBe(message);
  });

  it('sends an unknown refusal as it is', async () => {
    overviewMock.mockRejectedValue(new MspAlgaPayProfileError('A new refusal.'));

    const result = await getMspBillingProfileAlgaPaySettingsAction(target);
    expect(result).toEqual({ actionError: 'A new refusal.' });
  });
});
