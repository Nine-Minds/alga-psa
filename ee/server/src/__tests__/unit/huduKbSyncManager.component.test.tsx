// @vitest-environment jsdom
/**
 * HuduKbSyncManager component (Phase 3).
 *
 * Same jsdom harness as huduContactSyncManager.component: the KB-sync server
 * actions, UI primitives and i18n are mocked (CustomSelect as a native
 * <select>, Switch as a checkbox); assertions run against the DOM.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HuduKbSyncManager from '@ee/components/settings/integrations/hudu/HuduKbSyncManager';

const {
  getHuduKbSyncMock,
  setHuduKbSyncMock,
  listHuduKbMappingsMock,
  clearHuduKbMappingMock,
  resolveHuduKbConflictMock,
  syncAllHuduKbMock,
} = vi.hoisted(() => ({
  getHuduKbSyncMock: vi.fn(),
  setHuduKbSyncMock: vi.fn(),
  listHuduKbMappingsMock: vi.fn(),
  clearHuduKbMappingMock: vi.fn(),
  resolveHuduKbConflictMock: vi.fn(),
  syncAllHuduKbMock: vi.fn(),
}));

vi.mock('@ee/lib/actions/integrations/huduKbSyncActions', () => ({
  getHuduKbSync: getHuduKbSyncMock,
  setHuduKbSync: setHuduKbSyncMock,
  listHuduKbMappings: listHuduKbMappingsMock,
  clearHuduKbMapping: clearHuduKbMappingMock,
  resolveHuduKbConflict: resolveHuduKbConflictMock,
  syncAllHuduKb: syncAllHuduKbMock,
}));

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
  Alert: ({ children, id, variant }: { children: React.ReactNode; id?: string; variant?: string }) => (
    <div id={id} role="alert" data-variant={variant}>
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
    disabled,
  }: {
    id?: string;
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    disabled?: boolean;
  }) => (
    <input
      type="checkbox"
      id={id}
      data-testid={id}
      checked={checked ?? false}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      disabled={disabled}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({
    id,
    options,
    value,
    onValueChange,
    disabled,
  }: {
    id?: string;
    options: Array<{ value: string; label: string }>;
    value?: string | null;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      id={id}
      data-testid={id}
      value={value ?? ''}
      onChange={(event) => onValueChange(event.target.value)}
      disabled={disabled}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const settings = {
  enabled: true,
  direction: 'pull' as const,
  include_central: false,
  include_drafts: false,
  push_unmapped: false,
};

const mapping = {
  mapping_id: 'kbmap-1',
  document_id: 'doc-1',
  document_name: 'VPN Setup Guide',
  hudu_article_id: '5',
  hudu_article_name: 'VPN Setup Guide',
  realm: '1',
  url: 'https://hudu.example.com/a/kb-1',
  stale: false,
  conflict: false,
  conflict_at: null,
  last_synced_at: '2026-12-04T10:00:00.000Z',
};

describe('HuduKbSyncManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getHuduKbSyncMock.mockResolvedValue({ success: true, data: { settings, importedCount: 1 } });
    listHuduKbMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping], total: 1, hasMore: false },
    });
  });

  it('prefills the direction and the three scope toggles', async () => {
    render(<HuduKbSyncManager />);

    await screen.findByTestId('hudu-kb-sync-direction');
    expect((screen.getByTestId('hudu-kb-sync-direction') as HTMLSelectElement).value).toBe('pull');
    expect((screen.getByTestId('hudu-kb-sync-enabled') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('hudu-kb-include-central') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('hudu-kb-include-drafts') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('hudu-kb-push-unmapped') as HTMLInputElement).checked).toBe(false);
  });

  /** No winner setting: a two-way conflict is parked and the card explains it. */
  it('explains the conflict rule only when the direction is two-way', async () => {
    render(<HuduKbSyncManager />);
    await screen.findByTestId('hudu-kb-sync-direction');
    expect(document.getElementById('hudu-kb-sync-conflict-hint')).toBeNull();
    expect(document.getElementById('hudu-kb-sync-winner')).toBeNull();

    fireEvent.change(screen.getByTestId('hudu-kb-sync-direction'), { target: { value: 'two_way' } });
    await waitFor(() => {
      expect(document.getElementById('hudu-kb-sync-conflict-hint')?.textContent).toContain(
        'nothing is written'
      );
    });
  });

  it('resolves a parked conflict by keeping one side, and says when it applies', async () => {
    listHuduKbMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [{ ...mapping, conflict: true, conflict_at: '2026-12-05T10:00:00.000Z' }],
        total: 1,
        hasMore: false,
      },
    });
    resolveHuduKbConflictMock.mockResolvedValue({ success: true, data: { resolved: 1, winner: 'alga' } });

    render(<HuduKbSyncManager />);
    const keepAlga = await screen.findByText('Keep AlgaPSA');
    fireEvent.click(keepAlga);

    await waitFor(() => {
      expect(resolveHuduKbConflictMock).toHaveBeenCalledWith({ mappingId: 'kbmap-1', winner: 'alga' });
    });
    await waitFor(() => {
      expect(document.getElementById('hudu-kb-sync-success')?.textContent).toContain(
        'Keeping the AlgaPSA article'
      );
    });
    await waitFor(() => {
      expect(document.getElementById('hudu-kb-conflict-kbmap-1')).toBeNull();
    });
  });

  it('reports how many of the tenant’s links it is showing, and asks for more', async () => {
    listHuduKbMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping], total: 90, hasMore: true },
    });

    render(<HuduKbSyncManager />);
    expect((await screen.findByText('Showing 1 of 90 links')).textContent).toBeTruthy();

    fireEvent.click(screen.getByText('Show more'));
    await waitFor(() => {
      expect(listHuduKbMappingsMock).toHaveBeenLastCalledWith({ limit: 100 });
    });
  });

  it('saves the toggled scope flags and reports success', async () => {
    setHuduKbSyncMock.mockResolvedValue({
      success: true,
      data: { settings: { ...settings, include_central: true, push_unmapped: true } },
    });

    render(<HuduKbSyncManager />);
    await screen.findByTestId('hudu-kb-sync-direction');

    fireEvent.click(screen.getByTestId('hudu-kb-include-central'));
    fireEvent.click(screen.getByTestId('hudu-kb-push-unmapped'));
    fireEvent.click(screen.getByRole('button', { name: 'Save knowledge base sync' }));

    await waitFor(() => {
      expect(setHuduKbSyncMock).toHaveBeenCalledTimes(1);
    });
    expect(setHuduKbSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({ include_central: true, push_unmapped: true, include_drafts: false })
    );
    await screen.findByText('Knowledge base settings saved.');
  });

  it('runs the sync and renders the per-phase summary', async () => {
    syncAllHuduKbMock.mockResolvedValue({
      success: true,
      data: {
        kb: {
          created: 4,
          updated: 1,
          pushedCreated: 0,
          pushedUpdated: 2,
          skipped: 3,
          stale: 0,
          conflicts: 1,
          failed: 0,
        },
      },
    });

    render(<HuduKbSyncManager />);
    await screen.findByTestId('hudu-kb-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync knowledge base now' }));

    await screen.findByText(
      '4 articles created · 1 updated · 0 earlier imports turned into articles · 2 sent to Hudu · 1 conflicts · 0 failed'
    );
  });

  /** A count is not a diagnosis — the contact card lists reasons, so does this one. */
  it('lists why individual records failed, not just how many', async () => {
    syncAllHuduKbMock.mockResolvedValue({
      success: true,
      data: {
        kb: {
          created: 0,
          updated: 0,
          pushedCreated: 0,
          pushedUpdated: 0,
          skipped: 0,
          stale: 0,
          conflicts: 0,
          failed: 1,
        },
        errors: ['client-1 kb: Hudu article "MC10 KB Check": Hudu returned 500.'],
      },
    });

    render(<HuduKbSyncManager />);
    await screen.findByTestId('hudu-kb-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync knowledge base now' }));

    await screen.findByText('Some articles could not be synced:');
    expect(document.getElementById('hudu-kb-sync-issue-0')?.textContent).toContain('MC10 KB Check');
  });

  /**
   * The server clamps one request to 500 links, so past that the button had
   * nothing left to ask for and did nothing when clicked.
   */
  it('stops offering "Show more" at the server cap and says how many are hidden', async () => {
    listHuduKbMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: Array.from({ length: 500 }, (_, index) => ({
          ...mapping,
          mapping_id: `kbmap-${index}`,
        })),
        total: 640,
        hasMore: true,
      },
    });

    render(<HuduKbSyncManager />);

    await screen.findByText('Showing 500 of 640 links');
    expect(document.getElementById('hudu-kb-mappings-more-btn')).toBeNull();
    expect(document.getElementById('hudu-kb-mappings-cap-note')?.textContent).toBe(
      '140 more links are not shown here.'
    );
  });

  it('tells the admin nothing ran when the phase was disabled', async () => {
    syncAllHuduKbMock.mockResolvedValue({ success: true, data: { clients: 0 } });

    render(<HuduKbSyncManager />);
    await screen.findByTestId('hudu-kb-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync knowledge base now' }));

    await screen.findByText('Nothing to sync: enable the knowledge base sync first.');
  });

  it('lists links with a synced badge, and conflict/stale badges when flagged', async () => {
    listHuduKbMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          mapping,
          { ...mapping, mapping_id: 'kbmap-2', document_name: 'Onboarding', conflict: true, stale: true },
        ],
        total: 2,
        hasMore: false,
      },
    });

    render(<HuduKbSyncManager />);

    await waitFor(() => {
      expect(document.getElementById('hudu-kb-mapping-kbmap-2')).not.toBeNull();
    });
    expect(document.getElementById('hudu-kb-synced-kbmap-1')?.textContent).toBe('Synced');
    expect(document.getElementById('hudu-kb-conflict-kbmap-2')?.textContent).toBe('Conflict');
    expect(document.getElementById('hudu-kb-stale-kbmap-2')?.textContent).toBe('Stale');
  });

  it('unlinks a link and drops the row', async () => {
    clearHuduKbMappingMock.mockResolvedValue({ success: true, data: { cleared: 1 } });

    render(<HuduKbSyncManager />);
    await waitFor(() => {
      expect(document.getElementById('hudu-kb-mapping-kbmap-1')).not.toBeNull();
    });

    fireEvent.click(document.getElementById('hudu-kb-clear-kbmap-1') as HTMLButtonElement);

    await waitFor(() => {
      expect(clearHuduKbMappingMock).toHaveBeenCalledWith({ mappingId: 'kbmap-1' });
    });
    await waitFor(() => {
      expect(document.getElementById('hudu-kb-mapping-kbmap-1')).toBeNull();
    });
  });

  it('surfaces a load failure as an error alert', async () => {
    getHuduKbSyncMock.mockResolvedValue({ success: false, error: 'boom' });

    render(<HuduKbSyncManager />);

    await waitFor(() => {
      expect(document.getElementById('hudu-kb-sync-error')?.textContent).toContain('boom');
    });
  });
});
