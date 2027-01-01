/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { TicketBentoLayout, type TicketBentoLayoutProps } from './TicketBentoLayout';

const timelinePropsSpy = vi.fn();

const conversationActions = vi.hoisted(() => ({
  canReadTicketConversationAnchor: vi.fn().mockResolvedValue(false),
  getTicketConversationAttention: vi.fn().mockResolvedValue([]),
  acknowledgeTicketConversationMessages: vi.fn().mockResolvedValue({ ok: true }),
  setTicketConversationFollowing: vi.fn().mockResolvedValue({ ok: true }),
  setTicketConversationStatus: vi.fn().mockResolvedValue({ ok: true }),
  createTicketConversation: vi.fn(),
  getTicketConversationActivity: vi.fn().mockResolvedValue([]),
  getTicketConversation: vi.fn().mockResolvedValue(null),
  getTicketConversationCreationAudiences: vi.fn().mockResolvedValue([]),
  listTicketConversations: vi.fn().mockResolvedValue([]),
  searchTicketConversationMentions: vi.fn().mockResolvedValue([]),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('../../../actions/ticketConversationActions', () => conversationActions);

vi.mock('../../conversation/ConversationMessageBody', () => ({
  ConversationMessageBody: ({ content }: { content?: string | null }) => <div>{content}</div>,
}));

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
  useRegisterUnsavedChanges: () => undefined,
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
  useFormatters: () => ({ formatDate: (date: string) => date }),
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
    const externalComments = (props.externalComments as Array<{ note?: string }> | undefined) ?? [];
    return (
      <div data-testid="bento-timeline">
        {externalComments.map((c, i) => (
          <div key={i}>{c.note}</div>
        ))}
      </div>
    );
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
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/msp/tickets/master-1');
    conversationActions.listTicketConversations.mockResolvedValue([]);
    conversationActions.getTicketConversation.mockResolvedValue(null);
    conversationActions.getTicketConversationAttention.mockResolvedValue([]);
    conversationActions.getTicketConversationCreationAudiences.mockResolvedValue([]);
  });

  it('forwards externalComments to BentoTimelineTile on the main stream', () => {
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

    const timeline = screen.getByTestId('bento-timeline');
    expect(timeline).toBeVisible();
    expect(timeline.textContent).toContain('Child reply body');
    expect(timelinePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        externalComments,
      }),
    );
  });

  it('hides main-stream externalComments when a named conversation is open in Grid view', async () => {
    const namedConversation = {
      conversationId: 'conv-1',
      name: 'Internal Escalation',
      audience: 'organization_private' as const,
      ownerId: 'master-1',
      ownerType: 'ticket' as const,
      tenant: 'tenant-1',
      kind: 'internal' as const,
      kindRegistered: true,
      status: 'open' as const,
      revision: 1,
      attentionVersion: 0,
      createdBy: 'user-1',
      createdAt: '2026-12-15T11:00:00.000Z',
      updatedAt: '2026-12-15T11:00:00.000Z',
      canPost: true,
    };
    conversationActions.listTicketConversations.mockResolvedValue([namedConversation]);
    conversationActions.getTicketConversation.mockResolvedValue({
      conversation: namedConversation,
      messages: [
        {
          comment_id: 'named-msg-1',
          thread_id: 'named-thread-1',
          parent_comment_id: null,
          user_id: 'user-1',
          note: 'Private escalation discussion',
          markdown_content: 'Private escalation discussion',
          created_at: '2026-12-15T11:05:00.000Z',
        },
      ],
      userNames: { 'user-1': 'Sam Staff' },
    });

    window.history.replaceState(null, '', '/msp/tickets/master-1?conversation=conv-1');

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

    render(
      <FeatureFlagBootstrapProvider
        initialFeatureFlags={{
          'capability:ticket-conversations': true,
          'capability:ticket-conversations:admit': true,
        }}
      >
        <TicketBentoLayout {...baseProps({ externalComments: externalComments as any })} />
      </FeatureFlagBootstrapProvider>,
    );

    const destination = await waitFor(() => {
      const el = document.getElementById('bento-conversation-navigator-destination');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(destination.textContent).toContain('Internal Escalation');
    expect(destination.textContent).toContain('Private escalation discussion');
    expect(destination.textContent).not.toContain('Child reply body');

    // Main-stream timeline (hosting externalComments) is hidden while viewing a named conversation
    const timeline = screen.getByTestId('bento-timeline');
    expect(timeline.closest('[hidden]')).not.toBeNull();
  });
});
