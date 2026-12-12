/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BentoTimelineTile } from './BentoTimelineTile';

type BentoTimelineTileProps = React.ComponentProps<typeof BentoTimelineTile>;

vi.mock('next/dynamic', () => ({
  default: () => ({ onContentChange }: { onContentChange: (content: unknown[]) => void }) => (
    <button data-testid="composer-editor" type="button" onClick={() => onContentChange([])} />
  ),
}));

vi.mock('@alga-psa/core', () => ({
  getUserTimeZone: () => 'America/New_York',
  zonedWallTimeToUtc: () => new Date('2026-08-23T13:30:00.000Z'),
  dateToWallTimeString: () => '2026-08-23T09:30',
}));

// The design-system DateTimePicker (calendar + time-rail panel) has its own
// suite; here we stub it to a labeled input so this test stays focused on the
// composer's lane isolation and schedule-param plumbing, and can drive a Date.
vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: ({ id, label, value, onChange }: {
    id?: string;
    label?: string;
    value?: Date;
    onChange: (date: Date | undefined) => void;
  }) => (
    <input
      id={id}
      data-testid="datetimepicker"
      aria-label={label}
      value={value ? value.toISOString() : ''}
      onChange={(event) => onChange(event.target.value ? new Date(event.target.value) : undefined)}
    />
  ),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  // Components under test format dates through useFormatters; the real hook
  // reads the locale off the provider this test does not mount.
  useFormatters: () => ({
    locale: 'en',
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', options).format(typeof date === 'string' ? new Date(date) : date),
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', options).format(value),
    formatCurrency: (value: number, currency: string, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', { style: 'currency', currency, ...options }).format(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({
    t: (_key: string, fallback?: string, values?: Record<string, unknown>) => {
      let result = fallback ?? _key;
      for (const [name, value] of Object.entries(values ?? {})) {
        result = result.replace(`{{${name}}}`, String(value));
      }
      return result;
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({
    children,
    id,
    onClick,
    disabled,
  }: {
    children: React.ReactNode;
    id: string;
    onClick: () => void;
    disabled?: boolean;
  }) => (
    <button id={id} type="button" onClick={onClick} disabled={disabled}>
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
  Switch: ({ id, checked, onCheckedChange }: { id: string; checked: boolean; onCheckedChange: (checked: boolean) => void }) => (
    <button id={id} type="button" role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)} />
  ),
}));

vi.mock('@alga-psa/ui/components/bento/BentoTile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/components/bento/BentoTile')>()),
  BentoTile: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  BentoTileEmpty: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components', () => ({
  buildCommentThreadGroups: () => [],
  HybridThreadNode: () => null,
}));

vi.mock('@alga-psa/ui/components/InlineReplyComposer', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  useDialogSubmitShortcut: () => undefined,
  usePageCreateShortcut: () => undefined,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/ui-reflection/withDataAutomationId')>()),
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-testid': id }),
  // The Cc/Bcc control pulls in ReflectionContainer, which needs this HOC.
  withUIReflectionId: (Component: unknown) => Component,
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(),
}));

vi.mock('../../../actions/ticketActivityActions', () => ({
  getTicketTimelineEntries: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../actions/ticketLayoutPreference', () => ({
  setTicketLayoutPreference: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn().mockResolvedValue({ reactions: {}, userNames: {} }),
  toggleCommentReaction: vi.fn(),
}));

vi.mock('../CommentItem', () => ({
  default: () => null,
}));

vi.mock('../TicketConversation', () => ({
  DEFAULT_BLOCK: [],
}));

vi.mock('../TicketNotificationSuppressionControl', () => ({
  default: () => null,
}));

vi.mock('../useTicketRichTextUploadSession', () => ({
  useTicketRichTextUploadSession: (options: { onDiscard?: () => void }) => ({
    uploadFile: vi.fn(),
    resetDraftTracking: vi.fn(),
    // Cancel withdraws draft uploads and then hands control back to the composer.
    requestDiscard: vi.fn(async () => { options.onDiscard?.(); }),
  }),
}));

const defaultProps: BentoTimelineTileProps = {
  id: 'ticket-timeline',
  // Newest-first: the composer entry sits above the history (see composer placement).
  initialOrder: 'desc',
  ticketId: 'ticket-1',
  conversations: [],
  userMap: {},
  contactMap: {},
  contactFirstName: 'Andrew',
  editorKey: 1,
  onNewCommentContentChange: vi.fn(),
  onAddNewComment: vi.fn().mockResolvedValue(true),
  isEditing: false,
  currentComment: null,
  onContentChange: vi.fn(),
  onSaveComment: vi.fn(),
  onCloseEdit: vi.fn(),
  onEditComment: vi.fn(),
  onDeleteComment: vi.fn(),
};

function renderTimeline(overrides: Partial<BentoTimelineTileProps> = {}) {
  const result = render(<BentoTimelineTile {...defaultProps} {...overrides} />);
  // The composer is collapsed behind the header button until asked for.
  fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
  return result;
}

describe('BentoTimelineTile composer placement and lane chips', () => {
  it('puts the reply entry above the history for newest-first', () => {
    render(<BentoTimelineTile {...defaultProps} initialOrder="desc" />);
    expect(document.getElementById('ticket-timeline-add-comment-btn')).not.toBeNull();
  });

  it('docks the reply entry at the bottom (the newest end) for oldest-first, with no top entry', () => {
    render(<BentoTimelineTile {...defaultProps} initialOrder="asc" />);
    expect(document.getElementById('ticket-timeline-add-comment-btn')).toBeNull();
    expect(document.getElementById('ticket-timeline-composer-dock-trigger')).not.toBeNull();
  });

  it('hides filter chips for lanes with nothing in them', () => {
    render(<BentoTimelineTile {...defaultProps} />);
    expect(document.getElementById('ticket-timeline-filter-everything')).not.toBeNull();
    expect(document.getElementById('ticket-timeline-filter-system')).toBeNull();
    expect(document.getElementById('ticket-timeline-filter-alert')).toBeNull();
  });
});

describe('BentoTimelineTile composer heading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The composer rejects instants that are not in the future, so pin the
    // clock behind the mocked 2026-08-23T13:30Z schedule; on a real clock this
    // suite starts failing the moment that instant becomes the past.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-08-23T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the contact heading only in the client lane', () => {
    renderTimeline();

    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();

    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-internal')!);
    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();

    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-client')!);
    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();
  });

  it('defaults to Internal when enabled, allows Client, and resets the next reply after sending', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ defaultReplyInternal: true, onAddNewComment });

    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalledWith(true, false, null, undefined, null, undefined);
      expect(screen.queryByTestId('composer-editor')).not.toBeInTheDocument();
    });

    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    fireEvent.click(screen.getByRole('button', { name: 'Client' }));
    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenLastCalledWith(false, false, null, undefined, null, undefined);
      expect(screen.queryByTestId('composer-editor')).not.toBeInTheDocument();
    });

    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();
  });

  it('uses the loaded default when opening without changing a reply already being composed', () => {
    const { rerender } = render(<BentoTimelineTile {...defaultProps} />);
    rerender(<BentoTimelineTile {...defaultProps} defaultReplyInternal />);
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Client' }));
    rerender(<BentoTimelineTile {...defaultProps} defaultReplyInternal />);
    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();
  });

  it('resets to Internal after cancelling when enabled', () => {
    renderTimeline({ defaultReplyInternal: true });
    fireEvent.click(screen.getByRole('button', { name: 'Client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();
  });

  it('preserves the existing visibility retention when the setting is disabled', () => {
    renderTimeline({ defaultReplyInternal: false });
    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(screen.queryByText('Reply to Andrew')).not.toBeInTheDocument();
  });

  it('shows the no-contact fallback only in the client lane', () => {
    renderTimeline({ contactFirstName: null });

    expect(screen.getByText('Write a reply')).toBeInTheDocument();

    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-internal')!);
    expect(screen.queryByText('Write a reply')).not.toBeInTheDocument();
  });

  // Visibility and resolution are independent: marking a reply as the
  // resolution must not drag it out of the client lane, and an internal note
  // can be the resolution too.
  it('offers only client and internal visibility, with resolution as its own toggle', () => {
    renderTimeline();

    expect(document.getElementById('ticket-timeline-composer-lane-client')).not.toBeNull();
    expect(document.getElementById('ticket-timeline-composer-lane-internal')).not.toBeNull();
    expect(document.getElementById('ticket-timeline-composer-lane-resolution')).toBeNull();
    expect(document.getElementById('ticket-timeline-composer-resolution-toggle')).not.toBeNull();
  });

  it('keeps the client heading when the resolution toggle is on', () => {
    renderTimeline();

    fireEvent.click(screen.getByRole('switch', { name: 'Mark as Resolution' }));
    expect(screen.getByText('Reply to Andrew')).toBeInTheDocument();
    // The close-status select folded into the always-present "status after
    // posting" options row, which carries the closed statuses now.
    expect(document.getElementById('ticket-timeline-composer-status-after-posting-options')).not.toBeNull();
  });

  it.each([
    { visibility: 'Client', isInternal: false },
    { visibility: 'Internal', isInternal: true },
  ])('submits a $visibility comment that is also the resolution', async ({ visibility, isInternal }) => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    fireEvent.click(screen.getByRole('button', { name: visibility }));
    fireEvent.click(screen.getByRole('switch', { name: 'Mark as Resolution' }));
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalledWith(isInternal, true, null, undefined, null, undefined);
    });
  });

  it('resets the resolution toggle after a successful send', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    fireEvent.click(screen.getByRole('switch', { name: 'Mark as Resolution' }));
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalled();
      expect(document.getElementById('ticket-timeline-composer')).toBeNull();
    });
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(screen.getByRole('switch', { name: 'Mark as Resolution' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('schedules a client-visible comment with the resolved instant and user time zone', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));
    const publishAt = screen.getByLabelText('Publish at (America/New_York)');
    fireEvent.change(publishAt, { target: { value: '2026-08-23T09:30' } });
    expect(screen.getByText(/Resolved instant: 2026-08-23T13:30:00.000Z/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));

    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalledWith(
        false,
        false,
        null,
        undefined,
        { publishAt: '2026-08-23T13:30:00.000Z', timeZone: 'America/New_York' },
        // The Cc/Bcc payload: undefined while the control is not enabled.
        undefined,
      );
      expect(document.getElementById('ticket-timeline-composer')).toBeNull();
    });
  });

  it('does not expose scheduling controls in the internal lane', () => {
    renderTimeline();

    expect(document.getElementById('ticket-timeline-composer-schedule-toggle')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));
    expect(document.getElementById('ticket-timeline-composer-schedule-toggle')).toBeNull();
  });

  it('allows an ordinary Internal comment after leaving an invalid client schedule', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));

    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeEnabled();
    fireEvent.click(send);

    await vi.waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalledWith(true, false, null, undefined, null, undefined);
    });
  });

  it('clears a scheduled draft when cancelled before reopening the composer', () => {
    renderTimeline();

    fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));
    expect(screen.getByLabelText('Publish at (America/New_York)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reply to Andrew' }));

    expect(screen.getByRole('switch', { name: 'Schedule' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByLabelText('Publish at (America/New_York)')).not.toBeInTheDocument();
  });
});
