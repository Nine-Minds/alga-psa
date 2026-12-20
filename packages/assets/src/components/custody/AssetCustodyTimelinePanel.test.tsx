/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustodyHistoryEntry } from '../../lib/custodyHistory';

const mockGetAssetCustodyHistory = vi.fn();
vi.mock('../../actions/assetCustodyActions', () => ({
  getAssetCustodyHistory: (...args: unknown[]) => mockGetAssetCustodyHistory(...args),
  listCustodyBins: vi.fn(),
  listCustodyLocations: vi.fn(),
}));
vi.mock('../../context/AssetCrossFeatureContext', () => ({ useAssetCrossFeature: () => ({}) }));

const stableT = (key: string, options?: Record<string, unknown>) => {
  let text = String(options?.defaultValue ?? key);
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: stableT }) }));

import { AssetCustodyTimelinePanel } from './AssetCustodyTimelinePanel';

const UUID = '3f1c2a52-9d0b-4c35-8a0a-6a9ce0f1d001';

function entry(over: Partial<CustodyHistoryEntry> & Pick<CustodyHistoryEntry, 'entry_id' | 'kind' | 'source' | 'occurred_at'>): CustodyHistoryEntry {
  return {
    actor: null, holder: null, holder_kind: null, location: null, ticket_number: null, note: null,
    summary: over.kind, ref: { type: 'checkouts', id: UUID }, ...over,
  };
}

/** One entry per source, oldest first, as the API returns them. */
const TIMELINE: CustodyHistoryEntry[] = [
  entry({ entry_id: 'checkouts:a:requested', kind: 'checkout_requested', source: 'checkout', occurred_at: '2026-12-01T09:00:00.000Z', actor: 'Alex Tech', holder: 'Sam Approver', holder_kind: 'user' }),
  entry({ entry_id: 'checkouts:a:rejected', kind: 'checkout_rejected', source: 'approval', occurred_at: '2026-12-01T09:01:00.000Z', actor: 'Sam Approver', note: 'Not this week' }),
  entry({ entry_id: 'asset_custody_events:b:event', kind: 'received', source: 'receiving', occurred_at: '2026-12-01T09:02:00.000Z', actor: 'Alex Tech', location: 'Main Office', ticket_number: 'T-1001' }),
  entry({ entry_id: 'asset_custody_events:c:event', kind: 'custody_moved', source: 'custody', occurred_at: '2026-12-01T09:03:00.000Z', location: 'Annex' }),
  entry({ entry_id: 'project_staging_lines:d:installed', kind: 'staging_installed', source: 'staging', occurred_at: '2026-12-01T09:07:00.000Z', actor: 'Alex Tech' }),
  entry({ entry_id: 'stock_movements:e:delivered', kind: 'delivered', source: 'delivery', occurred_at: '2026-12-01T09:08:00.000Z', location: 'Main Office' }),
  entry({ entry_id: 'acceptance_decisions:f:decided', kind: 'acceptance_accepted', source: 'acceptance', occurred_at: '2026-12-01T09:14:00.000Z', actor: 'Jane Contact', holder: 'Jane Contact', note: 'Looks good' }),
];

const rowKinds = () =>
  Array.from(document.querySelectorAll('#asset-custody-timeline-list > li')).map((li) => li.getAttribute('data-kind'));

function renderPanel(props: React.ComponentProps<typeof AssetCustodyTimelinePanel>) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AssetCustodyTimelinePanel {...props} />
    </SWRConfig>
  );
}

describe('AssetCustodyTimelinePanel (S45 / F096 / T044)', () => {
  beforeEach(() => mockGetAssetCustodyHistory.mockReset());
  afterEach(() => cleanup());

  it('renders every source of the chain of custody, newest first, with names and no ids', async () => {
    mockGetAssetCustodyHistory.mockResolvedValue({ success: true, data: { entries: TIMELINE } });
    renderPanel({ assetId: UUID });

    await waitFor(() => expect(rowKinds()).toHaveLength(TIMELINE.length));
    expect(mockGetAssetCustodyHistory).toHaveBeenCalledWith(UUID);
    expect(rowKinds()).toEqual([...TIMELINE].reverse().map((e) => e.kind));

    const sources = Array.from(document.querySelectorAll('#asset-custody-timeline-list > li')).map((li) => li.getAttribute('data-source'));
    expect(new Set(sources)).toEqual(new Set(['checkout', 'approval', 'receiving', 'custody', 'staging', 'delivery', 'acceptance']));

    const received = document.querySelector('[data-kind="received"]') as HTMLElement;
    expect(within(received).getByText('Received into custody')).toBeInTheDocument();
    expect(received).toHaveTextContent('Location: Main Office');
    expect(received).toHaveTextContent('Ticket T-1001');
    expect(received).toHaveTextContent('By Alex Tech');
    const accepted = document.querySelector('[data-kind="acceptance_accepted"]') as HTMLElement;
    expect(accepted).toHaveTextContent('Holder: Jane Contact');
    expect(accepted).toHaveTextContent('Looks good');
    expect(screen.getByText('Not this week')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(UUID);
  });

  it('shows the empty state, the load error, and collapses long histories behind Show all', async () => {
    mockGetAssetCustodyHistory.mockResolvedValue({ success: true, data: { entries: [] } });
    const { unmount } = renderPanel({ assetId: UUID });
    expect(await screen.findByText('No custody activity recorded for this asset yet.')).toBeInTheDocument();
    unmount();

    mockGetAssetCustodyHistory.mockResolvedValue({ success: false, error: { code: 'not_found', message: 'Asset not found.' } });
    const failed = renderPanel({ assetId: UUID });
    expect(await screen.findByText('Unable to load the chain of custody.')).toBeInTheDocument();
    failed.unmount();

    const many = Array.from({ length: 12 }, (_, i) =>
      entry({ entry_id: `checkouts:${i}:out`, kind: 'checked_out', source: 'checkout', occurred_at: new Date(Date.UTC(2026, 11, 1, 9, i)).toISOString() }));
    renderPanel({ assetId: UUID, entriesOverride: many });
    expect(rowKinds()).toHaveLength(8);
    fireEvent.click(screen.getByText('Show all (12)'));
    expect(rowKinds()).toHaveLength(12);
  });
});
