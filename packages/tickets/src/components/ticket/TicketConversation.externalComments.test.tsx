/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import TicketConversation from './TicketConversation';
import { TicketConversationNavigator } from './TicketConversationNavigator';
import type { IComment } from '@alga-psa/types';

type TicketConversationProps = React.ComponentProps<typeof TicketConversation>;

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

vi.mock('../../actions/ticketConversationActions', () => conversationActions);

vi.mock('./conversation/ConversationMessageBody', () => ({
  ConversationMessageBody: ({ content }: { content?: string | null }) => <div>{content}</div>,
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) => {
      if (key === 'conversation.inboundChildReplies') {
        return 'Inbound replies on child tickets (view-only)';
      }
      if (key === 'conversation.ticketPrefix' && fallback && typeof fallback === 'object' && 'number' in fallback) {
        return `Ticket ${String(fallback.number)}`;
      }
      if (key === 'conversation.childTicket') {
        return 'Child ticket';
      }
      if (fallback && typeof fallback === 'object') {
        return typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
      }
      return typeof fallback === 'string' ? fallback : key;
    },
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: () => null,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => null,
}));

// Render every tab panel with a data-testid so we can inspect All Comments,
// Client, Internal, and Resolution panels independently.
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  default: ({ tabs }: { tabs: Array<{ id: string; label: string; content: React.ReactNode }> }) => (
    <div>
      {tabs.map((tab) => (
        <section key={tab.id} data-testid={`tab-panel-${tab.id}`} data-tab-label={tab.label}>
          {tab.content}
        </section>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: () => null,
}));

vi.mock('@alga-psa/ui/components/StickyComposerDock', () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  __esModule: true,
  default: () => null,
  Drawer: () => null,
}));

vi.mock('@alga-psa/ui/components/DismissGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/components/DismissGuard')>()),
  useRegisterDismissGuard: () => undefined,
}));

vi.mock('@alga-psa/ui/context/UnsavedChangesContext', () => ({
  useRegisterUnsavedChanges: () => undefined,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id?: string }) => (id ? { 'data-testid': id } : {}),
  withUIReflectionId: (Component: unknown) => Component,
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children, id }: any) => <div data-testid={id}>{children}</div>,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getContactAvatarUrlAction: vi.fn(),
  getUserContactId: vi.fn(),
  searchUsersForMentions: vi.fn(),
}));

vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  uploadDocument: vi.fn(),
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));

vi.mock('react-hot-toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionPermissionError: () => false,
  isActionMessageError: () => false,
  getErrorMessage: () => 'error',
}));

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  useDialogSubmitShortcut: () => undefined,
  usePageCreateShortcut: () => undefined,
  useRadixEscapeOwner: () => undefined,
}));

vi.mock('../cannedResponses/useCannedResponseSnippets', () => ({
  useCannedResponseSnippets: () => [],
}));

vi.mock('../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn().mockResolvedValue({ reactions: {}, userNames: {} }),
  toggleCommentReaction: vi.fn(),
}));

vi.mock('./CommentItem', () => ({
  default: ({ conversation }: { conversation: IComment }) => (
    <div data-testid={`conv-comment-${conversation.comment_id}`}>{conversation.note}</div>
  ),
}));

const masterPublicComment: IComment = {
  comment_id: 'master-pub-1',
  ticket_id: 'master-1',
  note: 'Master public reply',
  is_internal: false,
  is_resolution: false,
  author_type: 'internal',
  created_at: '2026-12-15T10:00:00.000Z',
} as IComment;

const masterInternalComment: IComment = {
  comment_id: 'master-int-1',
  ticket_id: 'master-1',
  note: 'Master internal note',
  is_internal: true,
  is_resolution: false,
  author_type: 'internal',
  created_at: '2026-12-15T10:05:00.000Z',
} as IComment;

const externalChildComment = {
  comment_id: 'ext-child-1',
  ticket_id: 'child-1',
  note: 'Child requester email reply',
  is_internal: false,
  is_resolution: false,
  author_type: 'client',
  created_at: '2026-12-15T10:10:00.000Z',
  child_ticket_id: 'child-1',
  child_ticket_number: 'TKT-5510',
  child_ticket_title: 'Printer offline',
  child_client_name: 'Contoso',
} as any;

function baseProps(overrides: Partial<TicketConversationProps> = {}): TicketConversationProps {
  return {
    id: 'ticket-conv',
    ticket: { ticket_id: 'master-1', ticket_number: 'TKT-5500' } as any,
    conversations: [masterPublicComment, masterInternalComment],
    documents: [],
    externalComments: [externalChildComment],
    userMap: {},
    contactMap: {},
    currentUser: { id: 'staff-1', name: 'Sam Staff', email: 'sam@example.com' },
    activeTab: 'all-comments',
    isEditing: false,
    currentComment: null,
    editorKey: 1,
    onNewCommentContentChange: vi.fn(),
    onAddNewComment: vi.fn().mockResolvedValue(true),
    onTabChange: vi.fn(),
    onEdit: vi.fn(),
    onSave: vi.fn(),
    onClose: vi.fn(),
    onDelete: vi.fn(),
    onContentChange: vi.fn(),
    hideInternalTab: false,
    ...overrides,
  };
}

describe('TicketConversation externalComments visibility (T006)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders externalComments in both All Comments and Client tabs for MSP views and excludes them from Internal and Resolution tabs', () => {
    render(<TicketConversation {...baseProps({ hideInternalTab: false })} />);

    const allTab = screen.getByTestId('tab-panel-all-comments');
    const clientTab = screen.getByTestId('tab-panel-client');
    const internalTab = screen.getByTestId('tab-panel-internal');
    const resolutionTab = screen.getByTestId('tab-panel-resolution');

    // Present in All Comments and Client tabs
    expect(allTab.textContent).toContain('Child requester email reply');
    expect(allTab.textContent).toContain('Contoso');
    expect(allTab.textContent).toContain('Ticket TKT-5510');

    expect(clientTab.textContent).toContain('Child requester email reply');
    expect(clientTab.textContent).toContain('Ticket TKT-5510');

    // Excluded from Internal and Resolution tabs
    expect(internalTab.textContent).not.toContain('Child requester email reply');
    expect(resolutionTab.textContent).not.toContain('Child requester email reply');

    // Tab counts reflect master comments only (unchanged)
    expect(allTab).toHaveAttribute('data-tab-label', 'All comments (2)');
    expect(clientTab).toHaveAttribute('data-tab-label', 'Client (1)');
    expect(internalTab).toHaveAttribute('data-tab-label', 'Internal (1)');
    expect(resolutionTab).toHaveAttribute('data-tab-label', 'Resolution (0)');
  });

  it('does not expose externalComments on client portal views (hideInternalTab=true)', () => {
    render(<TicketConversation {...baseProps({ hideInternalTab: true })} />);

    const allTab = screen.getByTestId('tab-panel-all-comments');
    const resolutionTab = screen.getByTestId('tab-panel-resolution');

    expect(allTab.textContent).not.toContain('Child requester email reply');
    expect(resolutionTab.textContent).not.toContain('Child requester email reply');
    expect(screen.queryByTestId('tab-panel-client')).toBeNull();
    expect(screen.queryByTestId('tab-panel-internal')).toBeNull();
  });

  it('shows externalComments on the main stream and hides them when viewing a named conversation in Entry view', async () => {
    const namedConversation = {
      conversationId: 'conv-entry-1',
      name: 'Vendor Escalation',
      audience: 'organization_private' as const,
      ownerId: 'master-1',
      ownerType: 'ticket' as const,
      tenant: 'tenant-1',
      kind: 'internal' as const,
      kindRegistered: true,
      status: 'open' as const,
      revision: 1,
      attentionVersion: 0,
      createdBy: 'staff-1',
      createdAt: '2026-12-15T11:00:00.000Z',
      updatedAt: '2026-12-15T11:00:00.000Z',
      canPost: true,
    };
    conversationActions.listTicketConversations.mockResolvedValue([namedConversation]);
    conversationActions.getTicketConversation.mockResolvedValue({
      conversation: namedConversation,
      messages: [
        {
          comment_id: 'named-entry-msg-1',
          thread_id: 'named-entry-thread-1',
          parent_comment_id: null,
          user_id: 'staff-1',
          note: 'Escalation thread message only',
          markdown_content: 'Escalation thread message only',
          created_at: '2026-12-15T11:05:00.000Z',
        },
      ],
      userNames: { 'staff-1': 'Sam Staff' },
    });

    window.history.replaceState(null, '', '/msp/tickets/master-1?conversation=conv-entry-1');

    render(
      <FeatureFlagBootstrapProvider
        initialFeatureFlags={{
          'capability:ticket-conversations': true,
          'capability:ticket-conversations:admit': true,
        }}
      >
        <TicketConversationNavigator id="entry-nav" ticketId="master-1" readOnly={false}>
          <TicketConversation {...baseProps({ hideInternalTab: false })} />
        </TicketConversationNavigator>
      </FeatureFlagBootstrapProvider>,
    );

    const destination = await waitFor(() => {
      const el = document.getElementById('entry-nav-destination');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(destination.textContent).toContain('Vendor Escalation');
    expect(destination.textContent).toContain('Escalation thread message only');
    expect(destination.textContent).not.toContain('Child requester email reply');

    // Main-stream Entry conversation (hosting externalComments) is hidden while viewing a named conversation
    const allTab = screen.getByTestId('tab-panel-all-comments');
    expect(allTab.closest('[hidden]')).not.toBeNull();
  });
});
