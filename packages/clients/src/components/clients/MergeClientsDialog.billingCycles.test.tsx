/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const previewClientMerge = vi.hoisted(() => vi.fn());
vi.mock('../../actions/clientMergeActions', () => ({
  previewClientMerge, mergeClientIntoParent: vi.fn(), applyClientMergeAccountingRemap: vi.fn(),
}));
vi.mock('../../actions/queryActions', () => ({ getClientById: vi.fn(async () => null) }));
vi.mock('../../actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatNumber: (value: number) => value.toFixed(2) }),
  };
});
vi.mock('@alga-psa/ui/lib/i18n/useFormatYmd', () => ({ useFormatYmd: () => (day: string) => day }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, onSelect }: any) => <button onClick={() => onSelect('source')}>{id}</button>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select data-testid={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import { MergeClientsDialog } from './MergeClientsDialog';

const preview = (billingCycleChanges: unknown[]) => ({
  sourceClientId: 'source', sourceClientName: 'Acme North', targetClientId: 'target', targetClientName: 'Acme Group',
  blockers: [], profiles: [], movedDefaultProfileId: 'p1', counts: {}, contacts: [], locationsAfterMerge: [],
  contracts: [{
    clientContractId: 'cc-1', contractName: 'Support', startDate: '2026-01-01', endDate: null, billingProfileId: null,
    isActive: true, suggestedChoice: 'original', suggestedCutoverDate: '2027-01-01',
  }],
  billingCycleChanges, visibilityGroupRenames: [], unrestrictedPortalUserIds: [], externalMappings: [],
  assets: { total: 0, byRmmOrganization: [], groups: 0 },
  billingChoice: { unstampedTickets: 0, unstampedProjects: 0, unstampedAssets: 0, unstampedRmmMappings: 0 },
});
const next = () => userEvent.click(screen.getByRole('button', { name: 'Next' }));

async function openContractsStep(changes: unknown[]) {
  previewClientMerge.mockResolvedValue(preview(changes));
  render(<MergeClientsDialog isOpen onClose={vi.fn()} targetClientId="target" onMerged={vi.fn()} />);
  await userEvent.click(screen.getByText('merge-source-client-picker'));
  await next();
  await next();
  await screen.findByTestId('merge-contract-choice-cc-1');
}

afterEach(cleanup);

describe('contract lines that change billing cycle in a merge', () => {
  const change = {
    previousBillingCycle: 'quarterly', billingCycle: 'monthly', linesAffected: 3, clientCadenceLineCount: 2,
    shortFirstPeriod: { lineCount: 1, start: '2026-02-01T00:00:00Z', end: '2026-04-01T00:00:00Z' },
  };

  it('states what they will charge before the contracts are decided and before the merge is confirmed', async () => {
    await openContractsStep([change]);
    const moves = '3 contract line(s) will change their billing cycle from quarterly to monthly.';
    expect(screen.getByRole('dialog')).toHaveTextContent(moves);
    expect(screen.getByRole('dialog')).toHaveTextContent('each will now bill its full amount every monthly period');
    expect(screen.getByRole('dialog')).toHaveTextContent('The first one is 2026-02-01 – 2026-03-31.');

    // The short period was worked out for the original dates.
    await userEvent.selectOptions(screen.getByTestId('merge-contract-choice-cc-1'), 'cutover');
    expect(screen.getByRole('dialog')).toHaveTextContent(moves);
    expect(screen.getByRole('dialog')).not.toHaveTextContent('The first one is');

    for (let step = 0; step < 3; step += 1) await next();
    await screen.findByLabelText('Type "Acme North" to confirm');
    expect(screen.getByRole('dialog')).toHaveTextContent(moves);
  });

  it('shows nothing when no line changes cycle', async () => {
    await openContractsStep([]);
    expect(screen.getByRole('dialog')).not.toHaveTextContent('will change their billing cycle');
  });
});
