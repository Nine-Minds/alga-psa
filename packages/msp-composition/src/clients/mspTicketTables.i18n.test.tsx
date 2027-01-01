/* @vitest-environment jsdom */

/**
 * The ticket tables on a client's and a contact's Tickets tab are built by the same column factory
 * as the main ticket list, so they read in the user's language the same way. Uses the real German
 * texts: a translator that is missing, or bound to the tab's own namespace, falls back to English.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const tickets = [
  {
    ticket_id: 'bundle-master',
    ticket_number: '1001',
    title: 'Laptop will not boot',
    bundle_child_count: 3,
    master_ticket_id: null,
    status_name: 'Open',
    priority_name: 'P3',
    assigned_to_name: null,
    due_date: null,
    entered_at: null,
    updated_at: null,
  },
  {
    ticket_id: 'breached',
    ticket_number: '1002',
    title: 'Monitor flickers',
    status_name: 'Open',
    priority_name: 'P3',
    sla_policy_id: 'policy-1',
    sla_started_at: '2020-01-01T00:00:00Z',
    sla_response_due_at: '2020-01-02T00:00:00Z',
    due_date: null,
    entered_at: '2020-01-01T00:00:00Z',
    updated_at: null,
  },
];

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getTicketsForListWithCursor: vi.fn(async () => ({ tickets, nextCursor: null })),
  getConsolidatedTicketData: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'user-1', user_type: 'internal' })),
}));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityIds: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => ({ canAddExisting: false, canCreateNew: false }) }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/clients/components/clients/ClientQuickView', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getClientById: vi.fn() }));
vi.mock('./MspClientCrossFeatureProvider', () => ({ MspClientCrossFeatureProvider: ({ children }: any) => <>{children}</> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/tickets/lib', async () => {
  const [columns, statusFilter] = await Promise.all([
    import('@alga-psa/tickets/lib/ticket-columns'),
    import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ]);
  return { ...columns, ...statusFilter };
});
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const translators: Record<string, { t: unknown }> = {};
const formatters = { locale: 'de', dateFormat: 'dd.MM.yyyy' };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace = 'common') =>
    (translators[namespace] ??= { t: i18next.getFixedT('de', namespace) }),
  useFormatters: () => formatters,
}));

vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/EntityChip', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({ BoardPicker: () => null }));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/tickets/components/ticket/TicketDetails', () => ({ __esModule: true, default: () => null }));
vi.mock('../tickets/ticketDetailsInitialProps', () => ({ ticketDetailsInitialProps: () => ({}) }));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: { data: any[]; columns: any[] }) => (
    <table data-testid="ticket-table">
      <thead><tr>{columns.map((column) => <th key={column.dataIndex}>{column.title}</th>)}</tr></thead>
      <tbody>
        {data.map((record) => (
          <tr key={record.ticket_id}>
            {columns.map((column) => (
              <td key={column.dataIndex}>{column.render ? column.render(record[column.dataIndex], record) : record[column.dataIndex]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import MspClientTickets from './MspClientTickets';
import MspContactTickets from './MspContactTickets';

const locale = (ns: string) =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../../server/public/locales/de/${ns}.json`), 'utf8'));

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ticket tables on the client and contact pages, in German', () => {
  beforeAll(async () => {
    const namespaces = ['common', 'features/tickets', 'msp/clients', 'msp/contacts'];
    await i18next.init({
      lng: 'de',
      ns: namespaces,
      resources: { de: Object.fromEntries(namespaces.map((ns) => [ns, locale(ns)])) },
      interpolation: { escapeValue: false },
    });
  });
  afterEach(() => cleanup());

  it.each([
    ['client', () => <MspClientTickets clientId="client-1" clientName="Client" />],
    ['contact', () => <MspContactTickets contactId="contact-1" contactName="Contact" />],
  ])('translates headers, the bundle badge and empty values on the %s tab', async (_name, table) => {
    render(table());
    await waitFor(() => expect(screen.getByTestId('ticket-table').textContent).toContain('Laptop will not boot'));
    const text = screen.getByTestId('ticket-table').textContent ?? '';

    for (const german of ['Bündel · 3', 'Zugewiesen an', 'Nicht zugewiesen', 'Kein Fälligkeitsdatum', 'SLA verletzt']) {
      expect(text).toContain(german);
    }
    for (const english of ['Bundle', 'Assigned to', 'Unassigned', 'No due date', 'SLA breached']) {
      expect(text).not.toContain(english);
    }
  });
});
