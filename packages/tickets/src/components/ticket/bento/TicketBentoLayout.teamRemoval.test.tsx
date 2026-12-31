/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Knex } from 'knex';
import { assignTeamToTicketCore, removeTeamFromTicketCore } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { TicketBentoLayout, type TicketBentoLayoutProps } from './TicketBentoLayout';
import { TicketDataSourceProvider } from '../TicketDataSourceContext';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import { NATIVE_TICKET_CAPABILITIES, NO_TICKET_CAPABILITIES, composeTicketDataSource } from '../../../lib/ticketDataSource';

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ClientAvatar', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ __esModule: true, default: () => null }));
// Keep the real picker: removing its team chip must reach the removal core.
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({ useRegisterUIComponent: () => undefined }));
vi.mock('@alga-psa/ui/components/CallLink', () => ({ CallLink: () => null }));

vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContentCardFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/bento/BentoBoard', () => ({
  BentoBoard: ({ tiles, main }: { tiles: Array<{ key: string; node: React.ReactNode }>; main?: React.ReactNode }) => (
    <div>
      {tiles.map((tile) => <div key={tile.key}>{tile.node}</div>)}
      {main}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-testid': id }),
}));

// TicketBentoLayout gates the contact picker's Add new on contact:create; without a bootstrap seed it asks the server.
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({ checkCurrentUserPermissions: vi.fn().mockResolvedValue([]) }));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn().mockResolvedValue({}),
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeamAvatarUrlsBatchAction: vi.fn().mockResolvedValue({}),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useOptionalActivityCrossFeature: () => null,
  useQuickAddClient: () => ({
    renderQuickAddContact: () => null,
    renderQuickAddInteraction: () => null,
    openInteractionDetails: vi.fn(),
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

vi.mock('@alga-psa/ui/components/bento/BentoTile', () => ({
  BentoTile: ({ children, action }: { children?: React.ReactNode; action?: React.ReactNode }) => <div data-testid="bento-tile">{action}{children}</div>,
  BentoTileEmpty: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  BentoTileEmptyScope: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  BentoTileAddButton: ({ id }: { id: string }) => <button type="button" data-testid={id} />,
  BentoTileSkeleton: () => <div />,
  BentoCollapseEmptyTiles: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock('./BentoHero', () => ({ BentoHero: () => <div data-testid="bento-hero" /> }));
vi.mock('./BentoTimelineTile', () => ({ BentoTimelineTile: () => <div data-testid="bento-timeline" /> }));
vi.mock('./SlaClocksTile', () => ({ SlaClocksTile: () => <div data-testid="sla-clocks" /> }));
vi.mock('./dataTiles', () => ({
  ScheduledWorkTile: (props: { onSchedule?: () => void }) => <div data-testid="s-scheduling" data-can-schedule={String(Boolean(props.onSchedule))} />,
  AppointmentRequestsTile: () => <div data-testid="s-appointmentRequests" />,
  CallsEmailsTile: (props: { onLogInteraction?: () => void }) => <div data-testid="calls-emails" data-can-log={String(Boolean(props.onLogInteraction))} />,
  BillingSummary: () => <div data-testid="s-billing" />,
}));
vi.mock('./TimeLoggedSummary', () => ({ TimeLoggedSummary: () => null }));
vi.mock('./useTeamAvatarUrl', () => ({ useTeamAvatarUrl: () => null }));
vi.mock('../TicketChecklistSection', () => ({ __esModule: true, default: () => <div data-testid="s-checklist" /> }));
vi.mock('../TicketCredentialsSection', () => ({ TicketCredentialsSection: () => <div data-testid="s-credentials" /> }));
vi.mock('../TicketExternalLinksSection', () => ({ TicketExternalLinksSection: () => <div data-testid="s-externalLinks" /> }));
vi.mock('./DocumentsTile', () => ({ DocumentsTile: () => <div data-testid="s-documents" /> }));
vi.mock('../TicketStopwatchControls', () => ({
  TicketStopwatchControls: ({ id }: { id: string }) => <div data-testid={`${id}-stopwatch-controls`} />,
}));
vi.mock('../TicketTimeEntries', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketMaterialsCard', () => ({ __esModule: true, default: () => <div data-testid="s-materials" /> }));
vi.mock('../TicketWatchListCard', () => ({ __esModule: true, default: () => <div data-testid="s-watch-list" /> }));

function baseProps(overrides: Partial<TicketBentoLayoutProps> = {}): TicketBentoLayoutProps {
  return {
    id: 'bento',
    ticket: {
      ticket_id: 'ticket-1',
      ticket_number: '1001',
      client_id: 'client-1',
      assigned_to: null,
      assigned_team_id: null,
      entered_at: '2026-03-08T10:00:00.000Z',
      attributes: {},
    } as any,
    statusOptions: [],
    priorityOptions: [],
    boardOptions: [],
    agentOptions: [],
    onSelectChange: vi.fn(),
    onOpenAllFields: vi.fn(),
    conversations: [],
    userMap: {},
    contactMap: {},
    timelineRefreshKey: 0,
    timelineInitialOrder: 'asc',
    editorKey: 0,
    onNewCommentContentChange: vi.fn(),
    onAddNewComment: vi.fn().mockResolvedValue(true),
    isEditing: false,
    currentComment: null,
    onContentChange: vi.fn(),
    onSaveComment: vi.fn(),
    onCloseEdit: vi.fn(),
    onEditComment: vi.fn(),
    onDeleteComment: vi.fn(),
    onContactClick: vi.fn(),
    onClientClick: vi.fn(),
    checklistItems: [],
    onChecklistItemsChanged: vi.fn(),
    timeDescription: '',
    onTimeDescriptionChange: vi.fn(),
    onAddTimeEntry: vi.fn(),
    additionalAgents: [],
    availableAgents: [],
    onAddAgent: vi.fn(),
    onRemoveAgent: vi.fn(),
    documents: [],
    onDocumentCreated: vi.fn().mockResolvedValue(undefined),
    surveySummaryCard: <div data-testid="s-survey" />,
    associatedAssets: <div data-testid="s-assets" />,
    ...overrides,
  } as TicketBentoLayoutProps;
}


vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: unknown) => ({ table: conn, tenantJoin: (query: unknown) => query }),
  recordTicketAssigneeChange: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));

type Row = Record<string, any>;
// Persistence double only; assignment, removal and the picker callback are real.
function database(rows: Record<string, Row[]>) {
  return ((table: string) => {
    let selected = rows[table];
    const query: any = {
      where(criteria: Record<string, unknown> | string, value?: unknown) {
        const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
        selected = selected.filter(row => entries.every(([key, val]) => row[String(key).split('.').pop()!] === val));
        return query;
      },
      andWhere: (key: string, value: unknown) => query.where(key, value),
      whereIn(key: string, values: unknown[]) {
        selected = selected.filter(row => values.includes(row[key]));
        return query;
      },
      select: () => query,
      first: async () => selected[0] && { ...selected[0] },
      insert(data: Row[]) { rows[table].push(...data); return query; },
      update(data: Row) { selected.forEach(row => Object.assign(row, data)); return query; },
      delete() { rows[table] = rows[table].filter(row => !selected.includes(row)); return query; },
      then: (resolve: any, reject: any) => Promise.resolve(selected.map(row => ({ ...row }))).then(resolve, reject),
    };
    return query;
  }) as unknown as Knex.Transaction;
}

describe('Bento team removal through the core', () => {
  it.each(['chip', 'checkbox'])('removes implicit members through the %s and retains support agents and the principal on remount', async trigger => {
    const tenant = 'tenant-1';
    const team = { team_id: 'team-1', team_name: 'Oz Team', manager_id: 'lead', tenant };
    const users = [
      { user_id: 'lead', first_name: 'Queen', last_name: 'Hearts' },
      { user_id: 'support', first_name: 'Dorothy', last_name: 'Gale' },
      { user_id: 'implicit-1', first_name: 'Mad', last_name: 'Hatter' },
      { user_id: 'implicit-2', first_name: 'Scarecrow', last_name: 'Brainless' },
    ].map(user => ({ ...user, tenant, user_type: 'internal', is_inactive: false }));
    const rows: Record<string, Row[]> = {
      tickets: [{ ...baseProps().ticket, tenant, assigned_to: 'lead' }],
      teams: [team],
      team_members: users.map(user => ({ ...user, team_id: team.team_id })),
      // Quick Add's explicit selection has a support role (covered through
      // addTicket in ticketActions.teamAssignment.test.ts). The core adds only
      // the remaining implicit members and must leave this support role alone.
      ticket_resources: [{ ticket_id: 'ticket-1', tenant, assigned_to: 'lead', additional_user_id: 'support', role: 'support' }],
    };
    const trx = database(rows);
    await assignTeamToTicketCore(trx, tenant, 'actor', 'ticket-1', team.team_id);
    expect(rows.ticket_resources.map(row => [row.additional_user_id, row.role])).toEqual([
      ['support', 'support'], ['implicit-1', 'team_member'], ['implicit-2', 'team_member'],
    ]);

    const remove = vi.fn(async (mode: 'remove_all' | 'keep_all' | 'selective') => {
      await removeTeamFromTicketCore(trx, tenant, 'actor', 'ticket-1', { mode });
    });
    const assign = vi.fn();
    const ds = composeTicketDataSource(nativeTicketDataSource, {
      capabilities: { ...NO_TICKET_CAPABILITIES } as typeof NATIVE_TICKET_CAPABILITIES,
      avatars: {
        getUserAvatarUrlsBatchAction: vi.fn().mockResolvedValue(new Map()),
        getTeamAvatarUrlsBatchAction: vi.fn().mockResolvedValue(new Map()),
      },
    });
    const view = () => (
      <TicketDataSourceProvider dataSource={ds}>
        <TicketBentoLayout {...baseProps({
          ticket: { ...rows.tickets[0] } as TicketBentoLayoutProps['ticket'],
          team: rows.tickets[0].assigned_team_id ? team as any : null,
          teams: [team] as any,
          additionalAgents: rows.ticket_resources.map(row => ({ ...row })) as any,
          availableAgents: users as any,
          onAssignTeam: assign,
          onRemoveTeamAssignment: remove,
        })} />
      </TicketDataSourceProvider>
    );
    const mounted = render(view());
    const picker = document.getElementById('bento-team-agents')!;
    if (trigger === 'chip') {
      const chip = within(picker).getByText('Oz Team').parentElement!.parentElement!;
      fireEvent.click(within(chip).getByRole('button'));
    } else {
      fireEvent.click(picker);
      fireEvent.click(screen.getByTestId('team-team-1'));
    }
    await waitFor(() => expect(rows.tickets[0].assigned_team_id).toBeNull());
    expect(remove).toHaveBeenCalledExactlyOnceWith('remove_all');
    expect(assign).not.toHaveBeenCalled();
    expect(rows.tickets[0].assigned_to).toBe('lead');
    expect(rows.ticket_resources).toEqual([
      expect.objectContaining({ additional_user_id: 'support', assigned_to: 'lead', role: 'support' }),
    ]);

    // Re-read persisted rows on a fresh mount, rather than trusting optimistic UI.
    mounted.unmount();
    render(view());
    expect(screen.queryByText('Oz Team')).toBeNull();
    expect(screen.getByText('Dorothy Gale')).toBeTruthy();
    expect(screen.queryByText('Mad Hatter')).toBeNull();
    expect(screen.queryByText('Scarecrow Brainless')).toBeNull();
  });
});
