// @vitest-environment jsdom
/**
 * HuduSyncAutomationManager — the "Sync & automation" card's last-run report.
 *
 * Same jsdom harness as the other Hudu manager component tests (actions, UI
 * primitives and i18n mocked). What is pinned here is what the card SAYS about
 * a run: the asset counters belong to the asset phase, the contact/KB phases
 * carry their own, and a run that never touched assets must not be reported as
 * an asset run with zeroes.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HuduSyncAutomationManager from '@ee/components/settings/integrations/hudu/HuduSyncAutomationManager';

const { getStatusMock, syncAllMock, toastMock } = vi.hoisted(() => ({
  getStatusMock: vi.fn(),
  syncAllMock: vi.fn(),
  toastMock: vi.fn(),
}));

vi.mock('@ee/lib/actions/integrations/huduActions', () => ({
  getHuduConnectionStatus: getStatusMock,
}));

vi.mock('@ee/lib/actions/integrations/huduTenantSyncActions', () => ({
  importAllHuduClients: vi.fn(),
  setHuduAutoSync: vi.fn(),
  syncAllHuduClients: syncAllMock,
}));

vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: toastMock }) }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    const template = (options?.defaultValue as string | undefined) ?? key;
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
  };
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: { children: React.ReactNode; id?: string }) => <div id={id}>{children}</div>,
  CardHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  CardDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { id?: string }) => (
    <button id={id} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, id }: { children: React.ReactNode; id?: string }) => (
    <div id={id} role="alert">
      {children}
    </div>
  ),
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, id }: { children: React.ReactNode; id?: string }) => <span id={id}>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({
    id,
    checked,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      id={id}
      data-testid={id}
      checked={checked ?? false}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

const contactCounts = {
  created: 12,
  updated: 3,
  pushedCreated: 1,
  pushedUpdated: 2,
  skipped: 0,
  entraSkipped: 4,
  stale: 0,
  conflicts: 0,
  needsReview: 1,
  failed: 0,
};

const kbCounts = {
  created: 5,
  updated: 2,
  pushedCreated: 1,
  pushedUpdated: 0,
  skipped: 3,
  stale: 0,
  conflicts: 0,
  failed: 0,
};

const assetRun = {
  sync_type: 'import' as const,
  started_at: '2026-12-04T09:00:00.000Z',
  completed_at: '2026-12-04T09:05:00.000Z',
  clients: 2,
  items_created: 31,
  items_updated: 7,
  items_skipped: 4,
  items_failed: 1,
  stale: 2,
  errors: [],
};

function status(overrides: Record<string, unknown>) {
  return {
    isConnected: true,
    baseUrl: 'https://hudu.example.com',
    syncStatus: 'completed',
    syncError: null,
    lastSyncedAt: null,
    lastFullSyncAt: null,
    lastSync: null,
    autoSync: { enabled: false, cadence: 'daily' },
    ...overrides,
  };
}

describe('HuduSyncAutomationManager last-run report', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the asset counters of the last asset run next to the contact phase', async () => {
    getStatusMock.mockResolvedValue({
      success: true,
      data: status({
        lastFullSyncAt: '2026-12-04T09:05:00.000Z',
        lastSync: { ...assetRun, contacts: contactCounts, phases: { assets: false, contacts: true, kb: false } },
      }),
    });

    render(<HuduSyncAutomationManager />);

    // A contacts-only run carries the stored asset numbers forward, so the
    // asset line still reports what the asset phase actually found.
    const assetLine = await screen.findByText(/assets: 31 created/);
    expect(assetLine.textContent).toContain('7 updated');
    expect(screen.getByText(/Contacts: 12 created/).textContent).toContain('1 to review');
  });

  it('says nothing about assets when no asset run has ever happened', async () => {
    getStatusMock.mockResolvedValue({
      success: true,
      data: status({
        // A contacts-only first run leaves last_full_sync_at unset.
        lastFullSyncAt: null,
        lastSync: {
          ...assetRun,
          items_created: 0,
          items_updated: 0,
          items_skipped: 0,
          items_failed: 0,
          contacts: contactCounts,
          phases: { assets: false, contacts: true, kb: false },
        },
      }),
    });

    render(<HuduSyncAutomationManager />);

    await screen.findByText(/Contacts: 12 created/);
    expect(screen.queryByText(/assets:/)).toBeNull();
    // ...and it does not claim nothing has run either: the contact line did.
    expect(screen.queryByText('No tenant-wide run yet.')).toBeNull();
  });

  it('falls back to "no run yet" when nothing has run at all', async () => {
    getStatusMock.mockResolvedValue({ success: true, data: status({}) });

    render(<HuduSyncAutomationManager />);

    expect(await screen.findByText('No tenant-wide run yet.')).toBeTruthy();
  });

  it('shows final URL guidance when the completed asset sync refused a redirect', async () => {
    getStatusMock.mockResolvedValue({
      success: true,
      data: status({ lastSync: { ...assetRun, asset_redirect_blocked: true } }),
    });

    render(<HuduSyncAutomationManager />);

    expect(await screen.findByText('The endpoint redirected the request. Configure the final endpoint URL.')).toBeTruthy();
  });

  it('the finish toast reports every phase the run covered', async () => {
    getStatusMock.mockResolvedValue({ success: true, data: status({}) });
    syncAllMock.mockResolvedValue({
      success: true,
      data: {
        ...assetRun,
        contacts: contactCounts,
        kb: kbCounts,
        phases: { assets: true, contacts: true, kb: true },
      },
    });

    render(<HuduSyncAutomationManager />);
    fireEvent.click(await screen.findByText('Sync all'));

    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    const { description } = toastMock.mock.calls.at(-1)?.[0] as { description: string };
    // "Sync all" runs the contact and KB phases too. A toast carrying only the
    // asset counters claimed "0 created" over a run that had just created 12
    // contacts, and disagreed with the card underneath it.
    expect(description).toContain('Assets: 31 created');
    expect(description).toContain('Contacts: 12 created');
    expect(description).toContain('Knowledge base: 5 imported');
  });
});
