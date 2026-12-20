import { beforeEach, describe, expect, it, vi } from 'vitest';

const accessMock = vi.hoisted(() => vi.fn());
const redirectMock = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  }),
);

vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientCheckoutLedgerAccess: (...a: unknown[]) => accessMock(...a),
}));
vi.mock('@alga-psa/client-portal/components', () => ({
  ClientCheckoutLedgerPage: () => null,
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_k: string, o: any) => o?.defaultValue }),
}));

import CheckoutsPage from './page';

describe('client-portal/checkouts route guard (S40)', () => {
  beforeEach(() => {
    accessMock.mockReset();
    redirectMock.mockClear();
  });

  it('redirects to the dashboard with the asset-checkout flag off or for a non-client-scope user', async () => {
    accessMock.mockResolvedValue({ allowed: false });
    await expect(CheckoutsPage()).rejects.toThrow('NEXT_REDIRECT:/client-portal/dashboard');
  });

  it('redirects when the access check itself fails', async () => {
    accessMock.mockRejectedValue(new Error('boom'));
    await expect(CheckoutsPage()).rejects.toThrow('NEXT_REDIRECT:/client-portal/dashboard');
  });

  it('renders the ledger for a client-scope user with the flag on', async () => {
    accessMock.mockResolvedValue({ allowed: true });
    const el: any = await CheckoutsPage();
    expect(redirectMock).not.toHaveBeenCalled();
    expect(el).toBeTruthy();
  });
});
