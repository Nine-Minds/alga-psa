// @vitest-environment jsdom
/**
 * HuduContactSyncManager component (Phase 3).
 *
 * jsdom + @testing-library, mirroring huduAssetLayoutMapManager.component:
 * the contact-sync server actions, UI primitives and i18n are mocked
 * (CustomSelect as a native <select>, Switch as a checkbox); assertions run
 * against the DOM.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HuduContactSyncManager from '@ee/components/settings/integrations/hudu/HuduContactSyncManager';

const {
  getHuduContactSyncMock,
  setHuduContactSyncMock,
  suggestHuduContactFieldsMock,
  listHuduContactMappingsMock,
  clearHuduContactMappingMock,
  confirmHuduContactMappingMock,
  resolveHuduContactConflictMock,
  syncAllHuduContactsMock,
} = vi.hoisted(() => ({
  getHuduContactSyncMock: vi.fn(),
  setHuduContactSyncMock: vi.fn(),
  suggestHuduContactFieldsMock: vi.fn(),
  listHuduContactMappingsMock: vi.fn(),
  clearHuduContactMappingMock: vi.fn(),
  confirmHuduContactMappingMock: vi.fn(),
  resolveHuduContactConflictMock: vi.fn(),
  syncAllHuduContactsMock: vi.fn(),
}));

vi.mock('@ee/lib/actions/integrations/huduContactSyncActions', () => ({
  getHuduContactSync: getHuduContactSyncMock,
  setHuduContactSync: setHuduContactSyncMock,
  suggestHuduContactFields: suggestHuduContactFieldsMock,
  listHuduContactMappings: listHuduContactMappingsMock,
  clearHuduContactMapping: clearHuduContactMappingMock,
  confirmHuduContactMapping: confirmHuduContactMappingMock,
  resolveHuduContactConflict: resolveHuduContactConflictMock,
  syncAllHuduContacts: syncAllHuduContactsMock,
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

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({
    id,
    label,
    value,
    onChange,
    disabled,
  }: {
    id?: string;
    label?: string;
    value?: string;
    onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
    disabled?: boolean;
  }) => (
    <label>
      {label}
      <input id={id} data-testid={id} value={value ?? ''} onChange={onChange} disabled={disabled} />
    </label>
  ),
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

const settingsData = {
  settings: {
    enabled: true,
    direction: 'push' as const,
    layout_ids: [21],
    field_map: { email: 'Email Address' },
    deactivation: 'mirror' as const,
  },
  designatedLayoutIds: [21],
  layouts: [
    { id: 21, name: 'People', designated: true },
    { id: 7, name: 'Computer Assets', designated: false },
  ],
};

const mapping = {
  mapping_id: 'map-1',
  contact_id: 'contact-1',
  contact_name: 'Sarah Chen',
  contact_email: 'sarah.chen@example.com',
  hudu_asset_id: '23',
  hudu_name: 'Sarah Chen',
  hudu_company_id: '1',
  url: 'https://hudu.example.com/a/abc',
  stale: false,
  conflict: false,
  conflict_at: null,
  pending: false,
  match_source: 'email',
  last_synced_at: '2026-12-04T10:00:00.000Z',
};

describe('HuduContactSyncManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getHuduContactSyncMock.mockResolvedValue({ success: true, data: settingsData });
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping], total: 1, hasMore: false },
    });
  });

  it('prefills the direction, layout and field map from the saved settings', async () => {
    render(<HuduContactSyncManager instanceId="fixture-instance" />);

    await screen.findByTestId('hudu-contact-sync-direction');
    expect((screen.getByTestId('hudu-contact-sync-direction') as HTMLSelectElement).value).toBe('push');
    expect((screen.getByTestId('hudu-contact-sync-layout') as HTMLSelectElement).value).toBe('21');
    expect((screen.getByTestId('hudu-contact-field-email') as HTMLInputElement).value).toBe('Email Address');
    expect((screen.getByTestId('hudu-contact-sync-enabled') as HTMLInputElement).checked).toBe(true);
  });

  it('offers every live layout plus the "use designated layouts" default', async () => {
    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    const select = (await screen.findByTestId('hudu-contact-sync-layout')) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', '21', '7']);
  });

  /**
   * There is no winner picker any more: a two-way conflict is parked and the
   * card says so, instead of a setting silently overwriting one side.
   */
  it('explains the conflict rule only when the direction is two-way', async () => {
    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');
    expect(document.getElementById('hudu-contact-sync-conflict-hint')).toBeNull();
    expect(document.getElementById('hudu-contact-sync-winner')).toBeNull();

    fireEvent.change(screen.getByTestId('hudu-contact-sync-direction'), { target: { value: 'two_way' } });
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-sync-conflict-hint')?.textContent).toContain(
        'nothing is written'
      );
    });
  });

  it('warns when the picked layout is not marked "Import as contacts"', async () => {
    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-layout');
    expect(document.getElementById('hudu-contact-sync-layout-warning')).toBeNull();

    // Layout 7 is a device layout: picking it here hides it from the asset
    // import, which the admin has to be told.
    fireEvent.change(screen.getByTestId('hudu-contact-sync-layout'), { target: { value: '7' } });
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-sync-layout-warning')?.textContent).toContain(
        'not marked'
      );
    });
  });

  it('resolves a parked conflict by keeping one side, and says when it applies', async () => {
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [{ ...mapping, conflict: true, conflict_at: '2026-12-05T10:00:00.000Z' }],
        total: 1,
        hasMore: false,
      },
    });
    resolveHuduContactConflictMock.mockResolvedValue({
      success: true,
      data: { resolved: 1, winner: 'hudu' },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    const keepHudu = await screen.findByText('Keep Hudu');
    fireEvent.click(keepHudu);

    await waitFor(() => {
      expect(resolveHuduContactConflictMock).toHaveBeenCalledWith({
        mappingId: 'map-1',
        winner: 'hudu',
      });
    });
    expect((await screen.findByRole('alert')).textContent).toContain('Keeping the Hudu values');
    // The badge clears without a reload; the row stays linked.
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-conflict-map-1')).toBeNull();
    });
  });

  it('shows no resolve buttons for a link with no conflict', async () => {
    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');
    expect(screen.queryByText('Keep Hudu')).toBeNull();
    expect(screen.queryByText('Keep AlgaPSA')).toBeNull();
  });

  it('reports how many of the tenant’s links it is showing, and asks for more', async () => {
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: { mappings: [mapping], total: 120, hasMore: true },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    expect((await screen.findByText('Showing 1 of 120 links')).textContent).toBeTruthy();

    fireEvent.click(screen.getByText('Show more'));
    await waitFor(() => {
      expect(listHuduContactMappingsMock).toHaveBeenLastCalledWith({ limit: 100 });
    });
  });

  /**
   * The server clamps one request to 500 links, so past that the button had
   * nothing left to ask for and did nothing when clicked.
   */
  it('stops offering "Show more" at the server cap and says how many are hidden', async () => {
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: Array.from({ length: 500 }, (_, index) => ({
          ...mapping,
          mapping_id: `map-${index}`,
        })),
        total: 512,
        hasMore: true,
      },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);

    await screen.findByText('Showing 500 of 512 links');
    expect(document.getElementById('hudu-contact-mappings-more-btn')).toBeNull();
    expect(document.getElementById('hudu-contact-mappings-cap-note')?.textContent).toBe(
      '12 more links are not shown here.'
    );
  });

  it('saves the edited settings and reports success', async () => {
    setHuduContactSyncMock.mockResolvedValue({
      success: true,
      data: { settings: { ...settingsData.settings, direction: 'two_way' } },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');

    fireEvent.change(screen.getByTestId('hudu-contact-sync-direction'), { target: { value: 'two_way' } });
    fireEvent.change(screen.getByTestId('hudu-contact-field-role'), { target: { value: 'Title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact sync' }));

    await waitFor(() => {
      expect(setHuduContactSyncMock).toHaveBeenCalledTimes(1);
    });
    expect(setHuduContactSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'two_way',
        layout_ids: [21],
        field_map: { email: 'Email Address', role: 'Title' },
      }),
      'fixture-instance',
    );
    await screen.findByText('Contact sync settings saved.');
  });

  it('merges a suggested field map without clobbering an admin-entered label', async () => {
    suggestHuduContactFieldsMock.mockResolvedValue({
      success: true,
      data: {
        fieldMap: { email: 'Suggested Email', phone: 'Cell Phone Number', role: 'Title' },
        labels: ['Email Address', 'Cell Phone Number', 'Title'],
      },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-field-email');

    fireEvent.click(screen.getByRole('button', { name: 'Suggest from layout' }));

    await waitFor(() => {
      expect(suggestHuduContactFieldsMock).toHaveBeenCalledWith({ layoutId: 21 });
    });
    // The stored email label wins; the empty phone/role slots take the suggestion.
    await waitFor(() => {
      expect((screen.getByTestId('hudu-contact-field-phone') as HTMLInputElement).value).toBe(
        'Cell Phone Number'
      );
    });
    expect((screen.getByTestId('hudu-contact-field-email') as HTMLInputElement).value).toBe('Email Address');
  });

  it('refuses to suggest when no layout is chosen or designated', async () => {
    getHuduContactSyncMock.mockResolvedValue({
      success: true,
      data: { ...settingsData, settings: { ...settingsData.settings, layout_ids: [] }, designatedLayoutIds: [] },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-field-email');

    fireEvent.click(screen.getByRole('button', { name: 'Suggest from layout' }));

    await screen.findByText('Choose a Hudu People layout first.');
    expect(suggestHuduContactFieldsMock).not.toHaveBeenCalled();
  });

  it('runs the sync and renders the per-phase summary', async () => {
    syncAllHuduContactsMock.mockResolvedValue({
      success: true,
      data: {
        contacts: {
          created: 2,
          updated: 1,
          pushedCreated: 3,
          pushedUpdated: 1,
          skipped: 0,
          entraSkipped: 1,
          stale: 0,
          conflicts: 1,
          needsReview: 2,
          failed: 0,
        },
      },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync contacts now' }));

    await screen.findByText(
      '2 contacts created · 1 updated · 4 sent to Hudu · 1 conflicts · 2 to review · 0 failed'
    );
  });

  it('names the records the run could not sync, not just a failure count', async () => {
    syncAllHuduContactsMock.mockResolvedValue({
      success: true,
      data: {
        contacts: {
          created: 0,
          updated: 0,
          pushedCreated: 0,
          pushedUpdated: 0,
          skipped: 0,
          entraSkipped: 0,
          stale: 0,
          conflicts: 0,
          needsReview: 0,
          failed: 1,
        },
        errors: [
          'client-a contacts: Hudu person "Sarah Chen" (sarah@example.com): that email already belongs to the contact "Sarah Chen" at Beta Corp.',
        ],
      },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync contacts now' }));

    await screen.findByText('Some records could not be synced:');
    expect(screen.getByText(/that email already belongs to the contact "Sarah Chen" at Beta Corp/)).toBeTruthy();
  });

  it('tells the admin nothing ran when the phase was disabled', async () => {
    syncAllHuduContactsMock.mockResolvedValue({ success: true, data: { clients: 0 } });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await screen.findByTestId('hudu-contact-sync-direction');

    fireEvent.click(screen.getByRole('button', { name: 'Sync contacts now' }));

    await screen.findByText(
      'Nothing to sync: enable contact sync and designate a People layout first.'
    );
  });

  it('lists mappings with a synced badge, and conflict/stale badges when flagged', async () => {
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [
          mapping,
          { ...mapping, mapping_id: 'map-2', conflict: true, stale: true, contact_name: 'James Rivera' },
        ],
      },
    });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);

    await waitFor(() => {
      expect(document.getElementById('hudu-contact-mapping-map-2')).not.toBeNull();
    });
    expect(document.getElementById('hudu-contact-synced-map-1')?.textContent).toBe('Synced');
    expect(document.getElementById('hudu-contact-conflict-map-2')?.textContent).toBe('Conflict');
    expect(document.getElementById('hudu-contact-stale-map-2')?.textContent).toBe('Stale');
  });

  it('unlinks a mapping and drops the row', async () => {
    clearHuduContactMappingMock.mockResolvedValue({ success: true, data: { cleared: 1 } });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-mapping-map-1')).not.toBeNull();
    });

    fireEvent.click(document.getElementById('hudu-contact-clear-map-1') as HTMLButtonElement);

    await waitFor(() => {
      expect(clearHuduContactMappingMock).toHaveBeenCalledWith({ mappingId: 'map-1' });
    });
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-mapping-map-1')).toBeNull();
    });
  });

  it('marks a parked fuzzy link "Needs review" and confirms it on request', async () => {
    listHuduContactMappingsMock.mockResolvedValue({
      success: true,
      data: {
        mappings: [{ ...mapping, mapping_id: 'map-3', pending: true, match_source: 'fuzzy_name' }],
      },
    });
    confirmHuduContactMappingMock.mockResolvedValue({ success: true, data: { confirmed: 1 } });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-review-map-3')?.textContent).toBe('Needs review');
    });
    // A parked link is not reported as synced.
    expect(document.getElementById('hudu-contact-synced-map-3')).toBeNull();

    fireEvent.click(document.getElementById('hudu-contact-confirm-map-3') as HTMLButtonElement);

    await waitFor(() => {
      expect(confirmHuduContactMappingMock).toHaveBeenCalledWith({ mappingId: 'map-3' });
    });
    await waitFor(() => {
      expect(document.getElementById('hudu-contact-review-map-3')).toBeNull();
    });
    expect(document.getElementById('hudu-contact-synced-map-3')?.textContent).toBe('Synced');
  });

  it('surfaces a load failure as an error alert', async () => {
    getHuduContactSyncMock.mockResolvedValue({ success: false, error: 'boom' });

    render(<HuduContactSyncManager instanceId="fixture-instance" />);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('boom');
    });
  });
});
