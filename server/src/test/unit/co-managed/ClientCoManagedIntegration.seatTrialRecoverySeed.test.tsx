// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  hasSeatTrialRecoveryAction: vi.fn(),
  useSeatTrialOffer: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useCapability: () => ({ enabled: false, admitted: false, loading: false }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_k: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _k }),
  useFormatters: () => ({ formatDate: (d: Date) => d.toISOString() }),
}));

vi.mock('@/lib/actions/coManagedActions', () => ({
  getCoManagedClientManagement: vi.fn(),
  getCoManagedPurchaseState: vi.fn(),
}));

vi.mock('@/lib/actions/coManagedSeatActions', () => ({
  getCoManagedSeatClientState: vi.fn(),
}));

vi.mock('@enterprise/lib/actions/coManagedSeatTrialRecovery', () => ({
  hasSeatTrialRecoveryAction: hoisted.hasSeatTrialRecoveryAction,
}));

vi.mock('@enterprise/components/co-managed/CoManagedSeatTrial', () => ({
  default: () => <div data-testid="seat-trial" />,
}));

vi.mock('@/components/co-managed/CoManagedClientView', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedSeatClientView', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedShapeChooser', () => ({ default: () => null }));
vi.mock('@/components/co-managed/useSeatTrialOffer', () => ({
  useSeatTrialOffer: hoisted.useSeatTrialOffer,
}));

import ClientCoManagedIntegration from '@/components/co-managed/CoManagedClientIntegration';
import { hasSeatTrialRecoveryAction as ceStubHasSeatTrialRecoveryAction } from '../../../../../packages/ee/src/lib/actions/coManagedSeatTrialRecovery';

describe('ClientCoManagedIntegration initialSeatTrialRecovery seed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.hasSeatTrialRecoveryAction.mockResolvedValue(false);
    hoisted.useSeatTrialOffer.mockReturnValue({
      offer: null,
      loading: false,
      reload: vi.fn(),
      story: 'none',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('skips hasSeatTrialRecoveryAction when initialSeatTrialRecovery is seeded as a promise', async () => {
    const slotsSeen: Array<unknown> = [];
    render(
      <ClientCoManagedIntegration
        clientId="client-1"
        clientName="Acme"
        idPrefix="client-details-co-managed"
        initialSeatTrialRecovery={Promise.resolve(true)}
      >
        {(slots) => {
          slotsSeen.push(slots);
          return <div data-testid="has-tab">{slots ? 'yes' : 'no'}</div>;
        }}
      </ClientCoManagedIntegration>,
    );

    await waitFor(() => expect(slotsSeen.some((s) => s !== null)).toBe(true));
    expect(hoisted.hasSeatTrialRecoveryAction).not.toHaveBeenCalled();
  });

  it('skips hasSeatTrialRecoveryAction when initialSeatTrialRecovery is seeded as boolean false', async () => {
    render(
      <ClientCoManagedIntegration
        clientId="client-1"
        clientName="Acme"
        idPrefix="client-details-co-managed"
        initialSeatTrialRecovery={false}
      >
        {(slots) => <div data-testid="has-tab">{slots ? 'yes' : 'no'}</div>}
      </ClientCoManagedIntegration>,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(hoisted.hasSeatTrialRecoveryAction).not.toHaveBeenCalled();
  });

  it('falls back to hasSeatTrialRecoveryAction when unseeded (e.g. drawer render)', async () => {
    render(
      <ClientCoManagedIntegration
        clientId="client-2"
        clientName="Globex"
        idPrefix="client-drawer-co-managed"
      >
        {(slots) => <div data-testid="has-tab">{slots ? 'yes' : 'no'}</div>}
      </ClientCoManagedIntegration>,
    );

    await waitFor(() => expect(hoisted.hasSeatTrialRecoveryAction).toHaveBeenCalledWith('client-2'));
  });

  it('CE stub hasSeatTrialRecoveryAction is inert and always returns false', async () => {
    await expect(ceStubHasSeatTrialRecoveryAction('client-1')).resolves.toBe(false);
  });
});
