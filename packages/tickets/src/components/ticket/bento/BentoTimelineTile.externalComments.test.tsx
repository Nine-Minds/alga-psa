/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BentoTimelineTile, type AggregatedChildClientComment } from './BentoTimelineTile';
import { getTicketTimelineEntries } from '../../../actions/ticketActivityActions';
import { getCommentsReactionsBatch } from '../../../actions/comment-actions/commentReactionActions';
import type { IComment } from '@alga-psa/types';

type BentoTimelineTileProps = React.ComponentProps<typeof BentoTimelineTile>;

const capturedCommentItemProps: Array<Record<string, unknown>> = [];

vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));

vi.mock('@alga-psa/core', () => ({
  getUserTimeZone: () => 'America/New_York',
  zonedWallTimeToUtc: () => new Date('2026-08-23T13:30:00.000Z'),
  dateToWallTimeString: () => '2026-08-23T09:30',
  workedMinutes: (entry: { duration?: number }) => entry.duration ?? 15,
}));

vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({
    locale: 'en',
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', options).format(typeof date === 'string' ? new Date(date) : date),
    formatNumber: (value: number, options?: Intl.DateTimeFormatOptions) =>
      new Intl.NumberFormat('en', options).format(value),
    formatCurrency: (value: number, currency: string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.NumberFormat('en', { style: 'currency', currency, ...options }).format(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>, values?: Record<string, unknown>) => {
      let text = typeof fallback === 'string' ? fallback : _key;
      const params =
        values ??
        (fallback && typeof fallback === 'object' ? fallback : {});
      for (const [name, value] of Object.entries(params)) {
        text = text.replace(`{{${name}}}`, String(value));
      }
      return text;
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, htmlFor }: { children: React.ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: () => null,
}));

vi.mock('@alga-psa/ui/components/bento/BentoTile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/components/bento/BentoTile')>()),
  BentoTile: ({ children, action }: { children?: React.ReactNode; action?: React.ReactNode }) => (
    <section>
      {action}
      {children}
    </section>
  ),
  BentoTileEmpty: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components', () => ({
  buildCommentThreadGroups: ({ comments }: { comments: IComment[] }) =>
    comments.map((comment) => ({
      threadId: comment.thread_id || comment.comment_id,
      root: comment,
      comments: [comment],
      replyCount: 0,
    })),
  HybridThreadNode: ({
    comment,
    renderComment,
  }: {
    comment: IComment;
    renderComment: (c: IComment) => React.ReactNode;
  }) => <>{renderComment(comment)}</>,
}));

vi.mock('@alga-psa/ui/components/InlineReplyComposer', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/ClampedContent', () => ({
  ClampedContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/StickyComposerDock', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/DismissGuard', () => ({
  useRegisterDismissGuard: () => undefined,
}));

vi.mock('@alga-psa/ui/context/UnsavedChangesContext', () => ({
  useRegisterUnsavedChanges: () => undefined,
}));

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  useDialogSubmitShortcut: () => undefined,
  usePageCreateShortcut: () => undefined,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/ui-reflection/withDataAutomationId')>()),
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-testid': id }),
  withUIReflectionId: (Component: unknown) => Component,
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(),
}));

vi.mock('../../cannedResponses/useCannedResponseSnippets', () => ({
  useCannedResponseSnippets: () => [],
}));

vi.mock('../../../actions/ticketActivityActions', () => ({
  getTicketTimelineEntries: vi.fn(),
}));

vi.mock('../../../actions/ticketLayoutPreference', () => ({
  setTicketLayoutPreference: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn().mockResolvedValue({ reactions: {}, userNames: {} }),
  toggleCommentReaction: vi.fn(),
}));

vi.mock('../CommentItem', () => ({
  default: (props: Record<string, unknown>) => {
    capturedCommentItemProps.push(props);
    const conversation = props.conversation as IComment;
    return (
      <div
        data-testid={`comment-item-${conversation.comment_id}`}
        data-variant={String(props.variant ?? '')}
        data-accent={String(props.accentBorderClassName ?? '')}
        data-has-edit={String(Boolean(props.onEdit))}
        data-has-delete={String(Boolean(props.onDelete))}
        data-has-reply={String(Boolean(props.onReply))}
        data-has-reaction={String(Boolean(props.onToggleReaction))}
      >
        {conversation.note}
      </div>
    );
  },
}));

vi.mock('../TicketConversation', () => ({
  DEFAULT_BLOCK: [],
}));

vi.mock('../TicketNotificationSuppressionControl', () => ({
  default: () => null,
}));

vi.mock('../useTicketRichTextUploadSession', () => ({
  useTicketRichTextUploadSession: () => ({
    uploadFile: vi.fn(),
    resetDraftTracking: vi.fn(),
    requestDiscard: vi.fn(),
  }),
}));

const CHILD_UUID = '11111111-2222-4333-8444-555555555555';

const masterReplyBefore: IComment = {
  comment_id: 'master-c1',
  ticket_id: 'master-ticket-1',
  note: 'Master comment at 10:00',
  is_internal: false,
  is_resolution: false,
  author_type: 'internal',
  created_at: '2026-12-15T10:00:00.000Z',
} as IComment;

const childClientReply: AggregatedChildClientComment = {
  comment_id: 'child-c1',
  ticket_id: CHILD_UUID,
  note: 'Child client reply at 10:30',
  is_internal: false,
  is_resolution: false,
  author_type: 'client',
  created_at: '2026-12-15T10:30:00.000Z',
  child_ticket_id: CHILD_UUID,
  child_ticket_number: 'TKT-4042',
  child_ticket_title: 'VPN drops on branch office',
  child_client_name: 'Acme Corp',
} as AggregatedChildClientComment;

const masterReplyAfter: IComment = {
  comment_id: 'master-c2',
  ticket_id: 'master-ticket-1',
  note: 'Master internal note at 11:00',
  is_internal: true,
  is_resolution: false,
  author_type: 'internal',
  created_at: '2026-12-15T11:00:00.000Z',
} as IComment;

function baseProps(overrides: Partial<BentoTimelineTileProps> = {}): BentoTimelineTileProps {
  return {
    id: 'ticket-timeline',
    initialOrder: 'asc',
    ticketId: 'master-ticket-1',
    conversations: [masterReplyBefore, masterReplyAfter],
    externalComments: [childClientReply],
    userMap: {},
    contactMap: {},
    contactFirstName: 'Casey',
    editorKey: 1,
    onNewCommentContentChange: vi.fn(),
    onAddNewComment: vi.fn().mockResolvedValue(true),
    onAddReplyComment: vi.fn().mockResolvedValue(true),
    currentUser: { id: 'staff-1', name: 'Sam Staff' },
    isEditing: false,
    currentComment: null,
    onContentChange: vi.fn(),
    onSaveComment: vi.fn(),
    onCloseEdit: vi.fn(),
    onEditComment: vi.fn(),
    onDeleteComment: vi.fn(),
    ...overrides,
  };
}

describe('BentoTimelineTile aggregated child client replies (T005)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedCommentItemProps.length = 0;
    vi.mocked(getTicketTimelineEntries).mockResolvedValue([
      {
        type: 'activity',
        sortId: 'act-1',
        occurredAt: '2026-12-15T10:15:00.000Z',
        activity: {
          id: 'act-1',
          event_type: 'TICKET_STATUS_CHANGED',
          actor_type: 'SYSTEM',
          occurred_at: '2026-12-15T10:15:00.000Z',
          changes: {},
        },
      },
      {
        type: 'time_entry',
        sortId: 'time-1',
        occurredAt: '2026-12-15T10:45:00.000Z',
        timeEntry: {
          time_entry_id: 'time-1',
          user_display_name: 'Sam Staff',
          duration: 30,
          billable_duration: 30,
          notes: 'Checked tunnel logs',
        },
      },
      {
        type: 'alert',
        sortId: 'alert-1',
        occurredAt: '2026-12-15T11:15:00.000Z',
        alert: {
          alert_id: 'alert-1',
          device_name: 'Branch-FW-01',
          message: 'WAN link flap',
        },
      },
    ] as any);
  });

  it('interleaves aggregated child replies chronologically with child attribution, ticket link, and read-only controls', async () => {
    render(<BentoTimelineTile {...baseProps()} />);

    await waitFor(() => {
      expect(screen.getByText('Checked tunnel logs', { exact: false })).toBeInTheDocument();
    });

    // Chronological order in Everything: master-c1 (10:00) -> act-1 (10:15) -> child-c1 (10:30) -> time-1 (10:45) -> master-c2 (11:00) -> alert-1 (11:15)
    const streamItems = Array.from(document.querySelectorAll('#ticket-timeline-stream > li'));
    expect(streamItems).toHaveLength(6);
    expect(streamItems[0].textContent).toContain('Master comment at 10:00');
    expect(streamItems[2].textContent).toContain('Child client reply at 10:30');
    expect(streamItems[4].textContent).toContain('Master internal note at 11:00');

    // Attribution header: client name, clickable child ticket number link (no raw UUID in text), child title, view-only badge
    const link = document.getElementById(`ticket-timeline-external-comment-${CHILD_UUID}-child-c1-ticket-link`);
    expect(link).not.toBeNull();
    expect(link?.tagName).toBe('A');
    expect(link).toHaveAttribute('href', `/msp/tickets/${CHILD_UUID}`);
    expect(link?.textContent).toContain('TKT-4042');
    expect(link?.textContent).not.toContain(CHILD_UUID);

    const wrapper = document.getElementById(`ticket-timeline-external-comment-${CHILD_UUID}-child-c1`);
    expect(wrapper?.textContent).toContain('Acme Corp');
    expect(wrapper?.textContent).toContain('VPN drops on branch office');
    expect(wrapper?.textContent).toContain('Inbound replies on child tickets (view-only)');
    expect(wrapper?.textContent).not.toContain(CHILD_UUID);

    // Mutation/reaction affordances disabled on child comment, intact on master comments
    const childCard = screen.getByTestId('comment-item-child-c1');
    expect(childCard).toHaveAttribute('data-variant', 'compact');
    expect(childCard).toHaveAttribute('data-has-edit', 'false');
    expect(childCard).toHaveAttribute('data-has-delete', 'false');
    expect(childCard).toHaveAttribute('data-has-reply', 'false');
    expect(childCard).toHaveAttribute('data-has-reaction', 'false');
    expect(childCard.getAttribute('data-accent')).toContain('color-secondary-400');

    const masterCard = screen.getByTestId('comment-item-master-c1');
    expect(masterCard).toHaveAttribute('data-has-edit', 'true');
    expect(masterCard).toHaveAttribute('data-has-delete', 'true');
    expect(masterCard).toHaveAttribute('data-has-reply', 'true');
    expect(masterCard).toHaveAttribute('data-has-reaction', 'true');

    // Reaction fetch never requests child comment IDs
    await waitFor(() => {
      expect(getCommentsReactionsBatch).toHaveBeenCalled();
    });
    const requestedIds = vi.mocked(getCommentsReactionsBatch).mock.calls.flatMap((call) => call[0]);
    expect(requestedIds).toEqual(expect.arrayContaining(['master-c1', 'master-c2']));
    expect(requestedIds).not.toContain('child-c1');
  });

  it('shows aggregated child replies in Everything and Replies lanes and excludes them from Time, System, and Alerts', async () => {
    render(<BentoTimelineTile {...baseProps()} />);

    await waitFor(() => {
      expect(document.getElementById('ticket-timeline-filter-time')).not.toBeNull();
    });

    // Everything (6) and Replies (3: 2 master + 1 child) both include the child reply
    expect(document.getElementById('ticket-timeline-filter-everything')?.textContent).toContain('(6)');
    expect(document.getElementById('ticket-timeline-filter-reply')?.textContent).toContain('(3)');

    fireEvent.click(document.getElementById('ticket-timeline-filter-reply')!);
    expect(screen.getByTestId('comment-item-child-c1')).toBeInTheDocument();
    expect(screen.getByTestId('comment-item-master-c1')).toBeInTheDocument();
    expect(screen.getByTestId('comment-item-master-c2')).toBeInTheDocument();

    // Excluded from Time, System, and Alerts lanes
    for (const lane of ['time', 'system', 'alert'] as const) {
      fireEvent.click(document.getElementById(`ticket-timeline-filter-${lane}`)!);
      expect(screen.queryByTestId('comment-item-child-c1')).toBeNull();
    }
  });
});
