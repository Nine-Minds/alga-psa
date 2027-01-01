/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

(globalThis as unknown as { React?: typeof React }).React = React;

vi.mock('@alga-psa/billing/actions/endedContractHoldActions', () => ({
  getHeldEndedContractPeriods: vi.fn(async () => ({
    canDecide: true,
    rows: [{
      recordId: 'record-1', clientId: 'client-1', clientName: 'Acme Co', contractName: 'Support', contractLineId: 'line-1',
      contractLineName: 'Managed Services', contractLineType: 'Fixed', currencyCode: 'USD', contractEndDate: '2026-01-15',
      periodStart: '2026-01-01', periodEnd: '2026-01-16', invoiceWindowStart: '2026-02-01', invoiceWindowEnd: '2026-03-01',
      isLive: true, estimateCents: 4839,
    }],
  })),
  releaseHeldEndedContractPeriodAction: vi.fn(),
  leaveHeldEndedContractPeriodUnbilledAction: vi.fn(),
}));

const { EndedContractHeldPeriods } = await import(
  '../../../../../packages/billing/src/components/billing-dashboard/EndedContractHeldPeriods'
);

describe('EndedContractHeldPeriods', () => {
  afterEach(cleanup);

  it('is one warning with one icon, its heading as the alert title, and the row with its actions', async () => {
    render(<EndedContractHeldPeriods onReleased={vi.fn()} />);
    const panel = await screen.findByTestId('ended-contract-held-periods');
    const heading = screen.getByText('On hold: final periods of ended contracts');

    // The alert styles its direct children: the icon it draws, the title and the description.
    expect(Array.from(panel.children).map((child) => child.tagName)).toEqual(['svg', 'H5', 'DIV']);
    expect(heading.parentElement).toBe(panel);
    expect(screen.getByText('Acme Co')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave unbilled' })).toBeTruthy();
  });
});
