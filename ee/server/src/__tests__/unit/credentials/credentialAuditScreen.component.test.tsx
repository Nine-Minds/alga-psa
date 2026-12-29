// @vitest-environment jsdom
/**
 * Credential audit screen component tests (EE CredentialAuditScreen):
 *  - gating: flag-off renders nothing; tier gate; `credential:audit` forbidden
 *    state (the audit trail is not shown to viewers without the permission).
 *  - data: rows render, empty vs empty-filtered states, keyset "Load more".
 *  - filters: operation/actor/client/date filter changes re-fetch the action
 *    with the right args.
 */

import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getCredentialsContextMock,
  getCredentialAuditEventsMock,
  searchClientsMock,
  getAllUsersMock,
  useFeatureFlagMock,
} = vi.hoisted(() => ({
  getCredentialsContextMock: vi.fn(),
  getCredentialAuditEventsMock: vi.fn(),
  searchClientsMock: vi.fn(),
  getAllUsersMock: vi.fn(),
  useFeatureFlagMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@ee/lib/actions/credentials/credentialActions', () => ({
  getCredentialsContext: getCredentialsContextMock,
}));

vi.mock('@ee/lib/actions/credentials/credentialAuditActions', () => ({
  getCredentialAuditEvents: getCredentialAuditEventsMock,
}));

vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: searchClientsMock,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getAllUsers: getAllUsersMock,
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: useFeatureFlagMock,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { entity?: string; count?: number; fields?: string }) => {
    if (key === 'credentials.audit.op.credential_associated') return `Linked it to ${options?.entity ?? ''}`;
    if (key === 'credentials.audit.op.credential_detached') return `Unlinked it from ${options?.entity ?? ''}`;
    if (key === 'credentials.audit.detail.fieldsChanged') return `Changed: ${options?.fields ?? ''}`;
    if (key === 'credentials.audit.detail.grantsAdded') return `Granted access to ${options?.count ?? 0}`;
    if (key === 'credentials.audit.detail.grantsRemoved') return `Removed access from ${options?.count ?? 0}`;
    const friendly: Record<string, string> = {
      'credentials.audit.pageTitle': 'Password audit log',
      'credentials.audit.subtitle': 'See who viewed or changed passwords across your vault.',
      'credentials.audit.filtersTitle': 'Filters',
      'credentials.audit.activityTitle': 'Activity',
      'credentials.audit.summary.activity': 'Activity in view',
      'credentials.audit.summary.reveals': 'Password reveals',
      'credentials.audit.summary.changes': 'Changes',
      'credentials.audit.summary.actors': 'People active',
      'credentials.audit.loading': 'Loading…',
      'credentials.audit.empty': 'No activity yet.',
      'credentials.audit.emptyFiltered': 'No activity matches these filters.',
      'credentials.audit.loadMore': 'Load more',
      'credentials.audit.forbidden': 'You do not have access to the audit log.',
      'credentials.audit.col.when': 'When',
      'credentials.audit.col.who': 'Who',
      'credentials.audit.col.action': 'Action',
      'credentials.audit.col.credential': 'Password',
      'credentials.audit.filter.operation': 'Action',
      'credentials.audit.filter.actor': 'User',
      'credentials.audit.filter.client': 'Client',
      'credentials.audit.filter.dateRange': 'Date range',
      'credentials.audit.filter.allActors': 'All users',
      'credentials.audit.filter.allClients': 'All clients',
      'credentials.audit.filter.fromDate': 'From date',
      'credentials.audit.filter.toDate': 'To date',
      'credentials.audit.clearFilters': 'Clear filters',
      'credentials.audit.deletedCredential': 'Deleted credential',
      'credentials.audit.huduCredential': 'Hudu password',
      'credentials.audit.detail.systemActor': 'System',
      'credentials.audit.detail.unknownActor': 'A removed user',
      'credentials.audit.op.credential_reveal': 'Revealed the password',
      'credentials.audit.op.credential_otp_seed_reveal': 'Revealed the two-factor key',
      'credentials.audit.op.credential_created': 'Created the credential',
      'credentials.audit.op.credential_updated': 'Edited the credential',
      'credentials.audit.op.credential_deleted': 'Deleted the credential',
      'credentials.audit.op.credential_grants_changed': 'Changed who can access it',
    };
    return friendly[key] ?? key;
  };
  return {
    useOptionalI18n: () => null,
    useTranslation: () => ({ t }),
    useFormatters: () => ({
      formatDate: () => 'Aug 28, 2026',
      formatRelativeTime: () => '2 days ago',
    }),
  };
});

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: { children: React.ReactNode; id?: string }) => <div id={id}>{children}</div>,
  CardHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, id }: { children: React.ReactNode; id?: string }) => <span id={id}>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { id?: string }) => (
    <button id={id} {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, id }: { children: React.ReactNode; id?: string }) => <div id={id} role="alert">{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement> & { id?: string }) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ id, users, value, onValueChange }: {
    id?: string;
    users: Array<{ user_id: string; first_name?: string; last_name?: string }>;
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {users.map((user) => (
        <option key={user.user_id} value={user.user_id}>
          {[user.first_name, user.last_name].filter(Boolean).join(' ')}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: ({ userName }: { userName: string }) => <span aria-hidden="true">{userName.slice(0, 1)}</span>,
}));

vi.mock('@alga-psa/ui/components/Table', () => ({
  Table: ({ children }: { children: React.ReactNode }) => <table>{children}</table>,
  TableHeader: ({ children }: { children: React.ReactNode }) => <thead>{children}</thead>,
  TableBody: ({ children }: { children: React.ReactNode }) => <tbody>{children}</tbody>,
  TableRow: ({ children }: { children: React.ReactNode }) => <tr>{children}</tr>,
  TableHead: ({ children }: { children: React.ReactNode }) => <th>{children}</th>,
  TableCell: ({ children }: { children: React.ReactNode }) => <td>{children}</td>,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, onChange }: { id?: string; onChange: (date?: Date) => void }) => (
    <input id={id} onChange={(event) => onChange(new Date(`${event.target.value}T00:00:00`))} />
  ),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, searchClients, selectedClientId, onSelect }: {
    id?: string;
    searchClients?: (params: Record<string, unknown>) => Promise<{ clients: Array<{ client_id: string; client_name: string }> }>;
    selectedClientId: string | null;
    onSelect: (id: string | null) => void;
  }) => {
    const [clients, setClients] = React.useState<Array<{ client_id: string; client_name: string }>>([]);
    React.useEffect(() => {
      void searchClients?.({}).then((result) => setClients(result.clients)).catch(() => undefined);
    }, [searchClients]);
    return (
      <select id={id} value={selectedClientId ?? ''} onChange={(event) => onSelect(event.target.value || null)}>
        <option value="" />
        {clients.map((client) => <option key={client.client_id} value={client.client_id}>{client.client_name}</option>)}
      </select>
    );
  },
}));

import { CredentialAuditScreen } from '@ee/components/credentials/CredentialAuditScreen';

const CLIENT_ID = '11111111-1111-1111-1111-111111111111';

function event(overrides: Record<string, unknown> = {}) {
  return {
    auditId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    timestamp: '2026-08-28T10:00:00.000Z',
    operation: 'credential_reveal',
    actor: { userId: 'user-1', name: 'Alice Example' },
    credentialId: '22222222-2222-2222-2222-222222222222',
    credentialName: 'Domain Admin',
    clientId: CLIENT_ID,
    clientName: 'Acme Corp',
    entity: null,
    ...overrides,
  };
}

function toggleOperation(operation: string) {
  fireEvent.keyDown(document.getElementById('credentials-audit-filter-operation')!, { key: 'Enter' });
  fireEvent.click(document.getElementById(`credentials-audit-filter-operation-${operation}`)!);
}

async function renderScreen() {
  render(<CredentialAuditScreen />);
  await waitFor(() => {
    expect(document.getElementById('credentials-audit-screen')).toBeTruthy();
  });
  // Settle the audit fetch: the loading paragraph covers both the context
  // probe and the events fetch.
  await waitFor(() => {
    expect(document.getElementById('credentials-audit-loading')).toBeNull();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useFeatureFlagMock.mockReturnValue({ enabled: true });
  getCredentialsContextMock.mockResolvedValue({
    tierOk: true,
    huduConnected: false,
    state: 'ok',
    flagIrrelevantHere: true,
    canAudit: true,
  });
  searchClientsMock.mockResolvedValue({ clients: [{ client_id: CLIENT_ID, client_name: 'Acme Corp' }], total: 1 });
  getAllUsersMock.mockResolvedValue([{ user_id: 'user-1', username: 'alice', first_name: 'Alice', last_name: 'Example' }]);
});

afterEach(() => {
  cleanup();
});

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('CredentialAuditScreen — gating', () => {
  it('loads the released audit log independently of the retired flag', async () => {
    useFeatureFlagMock.mockReturnValue({ enabled: false });
    getCredentialAuditEventsMock.mockResolvedValue({ events: [], nextCursor: null });
    await renderScreen();
    expect(document.getElementById('credentials-audit-empty')).toBeTruthy();
    expect(getCredentialAuditEventsMock).toHaveBeenCalled();
  });

  it('shows the forbidden state when the viewer lacks credential:audit', async () => {
    getCredentialsContextMock.mockResolvedValue({
      tierOk: true,
      huduConnected: false,
      state: 'ok',
      flagIrrelevantHere: true,
      canAudit: false,
    });
    render(<CredentialAuditScreen />);
    await waitFor(() => {
      expect(document.getElementById('credentials-audit-forbidden')).toBeTruthy();
    });
    expect(document.getElementById('credentials-audit-forbidden')?.textContent).toContain('You do not have access to the audit log.');
    expect(getCredentialAuditEventsMock).not.toHaveBeenCalled();
  });
});

describe('CredentialAuditScreen — data + paging', () => {
  it('renders audit rows for the viewer', async () => {
    getCredentialAuditEventsMock.mockResolvedValue({
      events: [event(), event({ auditId: 'b', operation: 'credential_updated', actor: { userId: null, name: null } })],
      nextCursor: null,
    });
    await renderScreen();
    expect(document.body.textContent).toContain('Revealed the password');
    expect(document.body.textContent).toContain('Alice Example');
    expect(document.body.textContent).toContain('Domain Admin');
    expect(document.body.textContent).toContain('System');
    const summary = document.getElementById('credentials-audit-summary');
    expect(summary?.textContent).toContain('2Activity in view');
    expect(summary?.textContent).toContain('1Password reveals');
    expect(summary?.textContent).toContain('1Changes');
    expect(summary?.textContent).toContain('2People active');
  });

  it('renders a deleted credential with its snapshot name, else the deleted label', async () => {
    getCredentialAuditEventsMock.mockResolvedValue({
      events: [
        event({ auditId: 'c', operation: 'credential_deleted', credentialName: 'Retired Firewall' }),
        event({ auditId: 'd', operation: 'credential_deleted', credentialName: null }),
      ],
      nextCursor: null,
    });
    await renderScreen();
    expect(document.body.textContent).toContain('Deleted the credential');
    expect(document.body.textContent).toContain('Retired Firewall');
    expect(document.body.textContent).toContain('Deleted credential');
  });

  it('renders the empty state without filters and the filtered-empty state with them', async () => {
    getCredentialAuditEventsMock.mockResolvedValue({ events: [], nextCursor: null });
    await renderScreen();
    expect(document.getElementById('credentials-audit-empty')?.textContent).toContain('No activity yet.');

    toggleOperation('credential_reveal');
    await waitFor(() => {
      expect(document.getElementById('credentials-audit-empty')?.textContent).toContain('No activity matches these filters.');
    });
  });

  it('loads the next page through the keyset cursor', async () => {
    getCredentialAuditEventsMock
      .mockResolvedValueOnce({
        events: [event()],
        nextCursor: { timestamp: '2026-08-28T10:00:00.000Z', auditId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
      })
      .mockResolvedValueOnce({
        events: [event({ auditId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', operation: 'credential_deleted' })],
        nextCursor: null,
      });
    await renderScreen();
    expect(document.body.textContent).toContain('Revealed the password');
    fireEvent.click(document.getElementById('credentials-audit-load-more')!);
    await waitFor(() => {
      expect(document.body.textContent).toContain('Deleted the credential');
    });
    expect(getCredentialAuditEventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { timestamp: '2026-08-28T10:00:00.000Z', auditId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } })
    );
  });

  it('re-fetches with the selected operation filter', async () => {
    getCredentialAuditEventsMock.mockResolvedValue({ events: [event()], nextCursor: null });
    await renderScreen();
    toggleOperation('credential_created');
    await waitFor(() => {
      expect(getCredentialAuditEventsMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ operations: ['credential_created'] })
      );
    });
  });

  it('re-fetches with actor and date-range filters', async () => {
    getCredentialAuditEventsMock.mockResolvedValue({ events: [], nextCursor: null });
    await renderScreen();

    fireEvent.change(document.getElementById('credentials-audit-filter-actor')!, { target: { value: 'user-1' } });
    await waitFor(() => {
      expect(getCredentialAuditEventsMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ actorUserId: 'user-1' })
      );
    });

    fireEvent.click(document.getElementById('credentials-audit-filter-period')!);
    fireEvent.change(document.getElementById('credentials-audit-filter-period-from')!, { target: { value: '2026-08-01' } });
    await waitFor(() => {
      expect(getCredentialAuditEventsMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: new Date(2026, 7, 1).toISOString() })
      );
    });
  });
});
