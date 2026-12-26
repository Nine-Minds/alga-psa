/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TicketBentoLayout, type TicketBentoLayoutProps } from './TicketBentoLayout';

const timelinePropsSpy = vi.fn();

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
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/CallLink', () => ({ CallLink: () => null }));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/ui-reflection/withDataAutomationId')>()),
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-testid': id }),
  withUIReflectionId: (Component: unknown) => Component,
}));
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
vi.mock('@alga-psa/ui/components/bento/BentoTile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/components/bento/BentoTile')>()),
  BentoTile: ({ children, action }: { children?: React.ReactNode; action?: React.ReactNode }) => (
    <div>
      {action}
      {children}
    </div>
  ),
  BentoTileEmpty: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  BentoTileSkeleton: () => <div />,
}));
vi.mock('./BentoHero', () => ({ BentoHero: () => <div data-testid="bento-hero" /> }));
vi.mock('./BentoTimelineTile', () => ({
  BentoTimelineTile: (props: Record<string, unknown>) => {
    timelinePropsSpy(props);
    return <div data-testid="bento-timeline" />;
  },
}));
vi.mock('./SlaClocksTile', () => ({ SlaClocksTile: () => null }));
vi.mock('./dataTiles', () => ({
  ScheduledWorkTile: () => null,
  AppointmentRequestsTile: () => null,
  CallsEmailsTile: () => null,
  BillingTile: () => null,
  BillingSummary: () => null,
}));
vi.mock('./TimeLoggedSummary', () => ({ TimeLoggedSummary: () => null }));
vi.mock('./useTeamAvatarUrl', () => ({ useTeamAvatarUrl: () => null }));
vi.mock('../TicketChecklistSection', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketCredentialsSection', () => ({ TicketCredentialsSection: () => null }));
vi.mock('../TicketExternalLinksSection', () => ({ TicketExternalLinksSection: () => null }));
vi.mock('./DocumentsTile', () => ({ DocumentsTile: () => null }));
vi.mock('../TicketStopwatchControls', () => ({ TicketStopwatchControls: () => null }));
vi.mock('../TicketTimeEntries', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketMaterialsCard', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketFixedFeeServicesCard', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketWatchListCard', () => ({ __esModule: true, default: () => null }));

function baseProps(overrides: Partial<TicketBentoLayoutProps> = {}): TicketBentoLayoutProps {
  return {
    id: 'bento',
    ticket: {
      ticket_id: 'master-1',
      ticket_number: '1001',
      client_id: 'client-1',
      assigned_to: null,
      assigned_team_id: null,
      entered_at: '2026-12-15T10:00:00.000Z',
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
    client: null,
    contacts: [],
    onContactClick: vi.fn(),
    onClientClick: vi.fn(),
    onChangeContact: vi.fn(),
    onChangeClient: vi.fn(),
    checklistItems: [],
    onChecklistItemsChanged: vi.fn(),
    timeDescription: '',
    onTimeDescriptionChange: vi.fn(),
    onAddTimeEntry: vi.fn(),
    userId: 'user-1',
    timeEntriesRefreshKey: 0,
    additionalAgents: [],
    availableAgents: [],
    onAddAgent: vi.fn(),
    onRemoveAgent: vi.fn(),
    documents: [],
    onDocumentCreated: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as TicketBentoLayoutProps;
}

describe('TicketBentoLayout externalComments forwarding (T005)', () => {
  it('forwards externalComments to BentoTimelineTile', () => {
    const externalComments = [
      {
        comment_id: 'child-c1',
        ticket_id: 'child-1',
        note: 'Child reply body',
        is_internal: false,
        is_resolution: false,
        author_type: 'client',
        created_at: '2026-12-15T10:30:00.000Z',
        child_ticket_id: 'child-1',
        child_ticket_number: 'TKT-9001',
        child_ticket_title: 'Child issue',
        child_client_name: 'Acme',
      },
    ];

    render(<TicketBentoLayout {...baseProps({ externalComments: externalComments as any })} />);

    expect(screen.getByTestId('bento-timeline')).toBeInTheDocument();
    expect(timelinePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        externalComments,
      }),
    );
  });
});
