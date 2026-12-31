/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SchedulingCallbackProvider, StopwatchContextProvider, type CommentTimeLogFieldsProps } from '@alga-psa/ui/context';
import { BentoTimelineTile } from './BentoTimelineTile';
import { TicketDataSourceProvider } from '../TicketDataSourceContext';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import { TicketNotificationDefaultsProvider } from '../../../lib/notificationSuppressionDefaults';
import { composeTicketDataSource, NATIVE_TICKET_CAPABILITIES } from '../../../lib/ticketDataSource';

type BentoTimelineTileProps = React.ComponentProps<typeof BentoTimelineTile>;

// Stands in for a data source whose comment writer takes the message and nothing
// else (the co-managed shared conversation); everything else stays native.
const statuslessCommentDataSource = composeTicketDataSource(nativeTicketDataSource, {
  capabilities: { ...NATIVE_TICKET_CAPABILITIES, commentStatusChange: false },
});

vi.mock('next/dynamic', () => ({
  default: () => ({ onContentChange, initialContent }: {
    onContentChange: (content: unknown[]) => void;
    initialContent?: Array<{ content?: Array<{ text: string }> }>;
  }) => (
    <>
      <button data-testid="composer-editor" type="button" onClick={() => onContentChange([])} />
      <textarea aria-label="Native editor"
        defaultValue={initialContent?.map((block) => block.content?.map(({ text }) => text).join('')).join('\n')}
        onChange={(event) => onContentChange([{ type: 'paragraph', content: [{ type: 'text', text: event.target.value }] }])} />
    </>
  ),
}));

vi.mock('@alga-psa/core', () => ({
  getUserTimeZone: () => 'America/New_York',
  zonedWallTimeToUtc: () => new Date('2099-08-23T13:30:00.000Z'),
  dateToWallTimeString: () => '2099-08-23T09:30',
}));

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
    t: (_key: string, fallback?: string | Record<string, unknown>, values?: Record<string, unknown>) => {
      let result = typeof fallback === 'string' ? fallback : _key;
      for (const [name, value] of Object.entries(typeof fallback === 'object' ? fallback : values ?? {})) {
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
    variant,
  }: {
    children: React.ReactNode;
    id: string;
    onClick: () => void;
    disabled?: boolean;
    variant?: string;
  }) => (
    <button id={id} type="button" onClick={onClick} disabled={disabled} data-variant={variant}>
      {children}
    </button>
  ),
}));

// A real (but select-backed) CustomSelect: forwards id/value/options/disabled so
// tests can target the status-after-posting picker and drive a selection.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange, disabled }: {
    id?: string;
    value?: string | null;
    options: Array<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      id={id}
      disabled={disabled}
      value={value ?? ''}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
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
  useRadixEscapeOwner: () => undefined,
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
  // Rendered as a marker so a test can count the controls on screen and read
  // which picker each one is bound to.
  default: ({ idPrefix, onChange }: { idPrefix: string; onChange: (value: { suppressContactNotifications: boolean; suppressInternalNotifications: boolean }) => void }) => (
    <button type="button" data-testid="suppression-control" data-id-prefix={idPrefix}
      onClick={() => onChange({ suppressContactNotifications: true, suppressInternalNotifications: true })} />
  ),
}));

// Co-managed audiences: `null` (the default here) is the legacy lane composer
// every other case in this file exercises.
const audienceState = vi.hoisted(() => ({ audiences: null as readonly string[] | null }));

vi.mock('../CommentAudienceControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../CommentAudienceControl')>()),
  useComposerAudiences: () => audienceState.audiences,
  useDefaultComposerAudience: () => null,
  CommentAudienceSelect: ({ id, audiences, value, onChange }: {
    id: string;
    audiences: readonly string[];
    value: string | null;
    onChange: (audience: string) => void;
  }) => (
    <select id={id} value={value ?? ''} onChange={(event) => onChange(event.target.value)}>
      {audiences.map((audience) => (
        <option key={audience} value={audience}>{audience}</option>
      ))}
    </select>
  ),
}));

vi.mock('../useTicketRichTextUploadSession', () => ({
  useTicketRichTextUploadSession: (options: { onDiscard?: () => void }) => ({
    uploadFile: vi.fn(),
    resetDraftTracking: vi.fn(),
    requestDiscard: vi.fn(async () => { options.onDiscard?.(); }),
  }),
}));

const statusAfterPostingOptions = [
  { value: 'status-in-progress', label: 'In Progress', is_closed: false },
  { value: 'status-closed', label: 'Closed', is_closed: true },
];

const defaultProps: BentoTimelineTileProps = {
  id: 'ticket-timeline',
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
  statusAfterPostingOptions,
};

function renderTimeline(overrides: Partial<BentoTimelineTileProps> = {}) {
  const result = render(<BentoTimelineTile {...defaultProps} {...overrides} />);
  fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
  return result;
}

describe('Grid prepared draft prefill', () => {
  it.each([0, 1])('preserves typed text on cancel and sends the inserted revision with %s selected files', async (fileCount) => {
    const consume = vi.fn();
    const onAddNewComment = vi.fn<BentoTimelineTileProps['onAddNewComment']>()
      .mockResolvedValueOnce(false)
      .mockImplementation(async (...args) => { args[8]?.('grid-comment-id'); return true; });
    const prefill = { content: 'Prepared for Grid', fileCount, revision: 5, onPublished: (commentId: string) => consume(5, commentId) };
    const page = renderTimeline({ prefill, onAddNewComment });
    const editor = () => screen.getByRole('textbox', { name: 'Native editor' });
    fireEvent.change(editor(), { target: { value: 'Unsent Grid text' } });
    const insert = () => fireEvent.click(screen.getByRole('button', { name: 'sharing.insert' }));
    insert();
    fireEvent.click(document.getElementById('ticket-timeline-replace-editor-text-close')!);
    expect(editor()).toHaveValue('Unsent Grid text');
    insert();
    fireEvent.click(screen.getByRole('button', { name: 'sharing.replaceEditor' }));
    expect(editor()).toHaveValue('Prepared for Grid');
    expect(consume).not.toHaveBeenCalled();

    // A newer prepared revision arriving while the editor is open is independent of this send.
    page.rerender(<BentoTimelineTile {...defaultProps} onAddNewComment={onAddNewComment}
      prefill={{ ...prefill, revision: 6, onPublished: (commentId) => consume(6, commentId) }} />);
    const send = document.getElementById('ticket-timeline-composer-send')!;
    fireEvent.click(send);
    await waitFor(() => expect(send).toBeEnabled());
    expect(onAddNewComment).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(editor()).toHaveValue('Prepared for Grid');
    fireEvent.click(send);
    await waitFor(() => expect(consume).toHaveBeenCalledExactlyOnceWith(5, 'grid-comment-id'));
    expect(onAddNewComment).toHaveBeenCalledTimes(2);
  });

  it.each([1, 0, undefined])('schedules the Grid editor text with prepared file count %s', async (fileCount) => {
    const onPublished = vi.fn();
    const onAddNewComment = vi.fn<BentoTimelineTileProps['onAddNewComment']>().mockResolvedValue(true);
    renderTimeline({
      prefill: fileCount === undefined ? undefined : { content: 'Prepared answer', fileCount, revision: 5, onPublished },
      onAddNewComment,
    });
    if (fileCount !== undefined) fireEvent.click(screen.getByRole('button', { name: 'sharing.insert' }));
    const editor = screen.getByRole('textbox', { name: 'Native editor' });
    const notice = () => document.getElementById('ticket-timeline-prepared-draft-files');
    const toggle = () => fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));
    fireEvent.change(editor, { target: { value: 'Text to schedule' } });
    if (fileCount) expect(notice()?.textContent).toBe('sharing.insertedFiles');
    toggle();
    if (fileCount) expect(notice()?.textContent).toBe('sharing.scheduledFiles');
    else expect(notice()).toBeNull();
    toggle();
    if (fileCount) expect(notice()?.textContent).toBe('sharing.insertedFiles');
    toggle();
    expect(screen.getByRole('textbox', { name: 'Native editor' })).toHaveValue('Text to schedule');
    const submit = document.getElementById('ticket-timeline-composer-send')!;
    expect(submit).toBeDisabled();
    fireEvent.change(document.getElementById('ticket-timeline-composer-scheduled-publish-at')!, {
      target: { value: '2099-08-23T13:30:00.000Z' },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][4]).toEqual({
      publishAt: '2099-08-23T13:30:00.000Z', timeZone: 'America/New_York',
    });
    expect(onAddNewComment.mock.calls[0][8]).toBeUndefined();
    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(onPublished).not.toHaveBeenCalled();
    if (fileCount !== undefined) expect(screen.getByRole('button', { name: 'sharing.insert' })).toBeVisible();
  });
});

const SELECT_ID = 'ticket-timeline-composer-status-after-posting-select';
// Mirrors the sentinel the composer uses for "Do not change status".
const NO_STATUS_CHANGE = '__no_status_change__';

describe('BentoTimelineTile status-after-posting picker', () => {
  beforeEach(() => {
    audienceState.audiences = null;
    vi.clearAllMocks();
  });

  // A `shared_it` message is written to the co-managed shared thread, not this
  // ticket's own comment seam, so no status can ride with it. Picking a status
  // narrows the audience to the native ones, exactly as resolution does.
  it('narrows the audience choice to the native ones once a status is picked', () => {
    audienceState.audiences = ['requester', 'organization_private', 'shared_it'];
    renderTimeline();

    const audienceOptions = () => Array.from(
      (document.getElementById('ticket-timeline-composer-audience') as HTMLSelectElement).options
    ).map((option) => option.value);
    expect(audienceOptions()).toContain('shared_it');

    fireEvent.change(document.getElementById(SELECT_ID) as HTMLSelectElement, {
      target: { value: 'status-in-progress' },
    });

    expect(audienceOptions()).not.toContain('shared_it');
    expect(audienceOptions()).toEqual(expect.arrayContaining(['requester', 'organization_private']));
  });

  // The co-managed shared-ticket screen posts through the shared conversation,
  // which carries the message and nothing else, so the grid composer must not
  // offer a status it cannot apply either.
  it('is absent when the data source cannot carry a status with the comment', () => {
    render(
      <TicketDataSourceProvider dataSource={statuslessCommentDataSource}>
        <BentoTimelineTile {...defaultProps} />
      </TicketDataSourceProvider>
    );
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);

    expect(document.getElementById(SELECT_ID)).toBeNull();
    expect(document.getElementById('ticket-timeline-composer-status-after-posting-options')).toBeNull();
  });

  // One picker for the whole composer, exactly like the conversation view: the
  // closed statuses live on it too, and there is no separate "Close status".
  it('lists the open and the closed statuses on a single picker', () => {
    renderTimeline();
    const select = document.getElementById(SELECT_ID) as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((option) => option.value);
    expect(optionValues).toEqual(
      expect.arrayContaining(['status-in-progress', 'status-closed'])
    );
    expect(document.getElementById('ticket-timeline-composer-close-status-select')).toBeNull();
  });

  it('auto-enables the resolution toggle on a closed pick and clears it when resolution goes back off', () => {
    renderTimeline();
    const select = document.getElementById(SELECT_ID) as HTMLSelectElement;
    const resolutionToggle = document.getElementById('ticket-timeline-composer-resolution-toggle')!;
    expect(resolutionToggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.change(select, { target: { value: 'status-closed' } });
    expect(resolutionToggle.getAttribute('aria-checked')).toBe('true');
    expect(select.value).toBe('status-closed');

    fireEvent.click(resolutionToggle);
    expect(resolutionToggle.getAttribute('aria-checked')).toBe('false');
    expect(select.value).not.toBe('status-closed');
  });

  it('shows exactly one suppression control for every selected status', () => {
    renderTimeline();
    const select = document.getElementById(SELECT_ID) as HTMLSelectElement;
    expect(screen.queryAllByTestId('suppression-control')).toHaveLength(0);

    fireEvent.change(select, { target: { value: 'status-in-progress' } });
    expect(screen.queryAllByTestId('suppression-control')).toHaveLength(1);

    fireEvent.change(select, { target: { value: 'status-closed' } });
    const closedControls = screen.queryAllByTestId('suppression-control');
    expect(closedControls).toHaveLength(1);
    expect(closedControls[0].getAttribute('data-id-prefix')).toBe(
      'ticket-timeline-composer-status-after-posting-suppression'
    );

    // Internal lane + an open status: the checkbox governs the status email.
    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-internal')!);
    fireEvent.change(select, { target: { value: 'status-in-progress' } });
    expect(screen.queryAllByTestId('suppression-control')).toHaveLength(1);
  });

  it('passes the chosen open status through onAddNewComment on send', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    const select = document.getElementById(SELECT_ID) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'status-in-progress' } });

    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalled());
    expect(onAddNewComment.mock.calls[0][2]).toBe('status-in-progress');
  });

  it.each([false, true])('honors public open-status suppression with tenant default=%s', async (dontNotifyCustomer) => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    render(
      <TicketNotificationDefaultsProvider dontNotifyCustomer={dontNotifyCustomer}>
        <BentoTimelineTile {...defaultProps} onAddNewComment={onAddNewComment} />
      </TicketNotificationDefaultsProvider>
    );
    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    fireEvent.change(document.getElementById(SELECT_ID)!, { target: { value: 'status-in-progress' } });
    expect(screen.queryByTestId('suppression-control')).not.toBeNull();
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      false, false, 'status-in-progress',
      { suppressContactNotifications: dontNotifyCustomer, suppressInternalNotifications: false },
    ]);
  });

  it('preserves suppression choices when switching to a public reply', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });
    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-internal')!);
    fireEvent.change(document.getElementById(SELECT_ID)!, { target: { value: 'status-in-progress' } });
    fireEvent.click(screen.getByTestId('suppression-control'));
    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-client')!);
    expect(screen.queryByTestId('suppression-control')).not.toBeNull();
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      false, false, 'status-in-progress',
      { suppressContactNotifications: true, suppressInternalNotifications: true },
    ]);
  });

  it('preserves notification choices when sending an internal note with an open status', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });
    fireEvent.click(document.getElementById('ticket-timeline-composer-lane-internal')!);
    fireEvent.change(document.getElementById(SELECT_ID)!, { target: { value: 'status-in-progress' } });
    fireEvent.click(screen.getByTestId('suppression-control'));
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      true, false, 'status-in-progress',
      { suppressContactNotifications: true, suppressInternalNotifications: true },
    ]);
  });

  it('resets the picker after a successful send', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });

    const select = () => document.getElementById(SELECT_ID) as HTMLSelectElement;
    fireEvent.change(select(), { target: { value: 'status-in-progress' } });
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(onAddNewComment).toHaveBeenCalled();
      expect(document.getElementById('ticket-timeline-composer')).toBeNull();
    });

    fireEvent.click(document.getElementById('ticket-timeline-add-comment-btn')!);
    expect(select().value).not.toBe('status-in-progress');
  });

  // A pick can outlive the board it was made on: the ticket can be moved to
  // another board from the hero or info panel, or a remote update can land one,
  // while the draft stays open. The stale id must not ride along — the server
  // refuses a status from another board inside the comment's own transaction,
  // which would take the comment down with it.
  it('drops a pick the options no longer offer and sends the comment without a status', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { rerender } = renderTimeline({ onAddNewComment });

    const select = () => document.getElementById(SELECT_ID) as HTMLSelectElement;
    fireEvent.change(select(), { target: { value: 'status-in-progress' } });
    expect(select().value).toBe('status-in-progress');

    rerender(
      <BentoTimelineTile
        {...defaultProps}
        onAddNewComment={onAddNewComment}
        statusAfterPostingOptions={[{ value: 'board-b-triage', label: 'Triage', is_closed: false }]}
      />
    );

    expect(select().value).toBe(NO_STATUS_CHANGE);

    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalled());
    expect(onAddNewComment.mock.calls[0][2]).toBeNull();
  });

  // The picker empties outright while status_id is frozen by a live-edit
  // conflict or locked by a sync_updates bundle master. A pick made a moment
  // before must not become the back door that writes the status anyway.
  it('drops a closed pick, and its suppression control, when the picker loses its options', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { rerender } = renderTimeline({ onAddNewComment });

    const select = () => document.getElementById(SELECT_ID) as HTMLSelectElement;
    fireEvent.change(select(), { target: { value: 'status-closed' } });
    expect(screen.queryAllByTestId('suppression-control')).toHaveLength(1);

    rerender(
      <BentoTimelineTile
        {...defaultProps}
        onAddNewComment={onAddNewComment}
        statusAfterPostingOptions={[]}
      />
    );

    expect(select().disabled).toBe(true);
    expect(select().value).toBe(NO_STATUS_CHANGE);
    expect(screen.queryAllByTestId('suppression-control')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalled());
    expect(onAddNewComment.mock.calls[0][2]).toBeNull();
    expect(onAddNewComment.mock.calls[0][3]).toBeUndefined();
  });

  it.each([false, true])('clears scheduling when switching to Internal (audience composer=%s)', async (useAudiences) => {
    if (useAudiences) audienceState.audiences = ['requester', 'organization_private'];
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    renderTimeline({ onAddNewComment });
    const changeVisibility = (internal: boolean) => {
      if (useAudiences) {
        fireEvent.change(document.getElementById('ticket-timeline-composer-audience')!, {
          target: { value: internal ? 'organization_private' : 'requester' },
        });
      } else {
        fireEvent.click(document.getElementById(`ticket-timeline-composer-lane-${internal ? 'internal' : 'client'}`)!);
      }
    };
    if (useAudiences) changeVisibility(false);
    fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));
    expect((document.getElementById(SELECT_ID) as HTMLSelectElement).disabled).toBe(true);

    changeVisibility(true);
    expect(screen.queryByRole('switch', { name: 'Schedule' })).toBeNull();
    expect((document.getElementById(SELECT_ID) as HTMLSelectElement).disabled).toBe(false);

    changeVisibility(false);
    expect(screen.getByRole('switch', { name: 'Schedule' }).getAttribute('aria-checked')).toBe('false');
    changeVisibility(true);
    fireEvent.change(document.getElementById(SELECT_ID)!, { target: { value: 'status-in-progress' } });
    fireEvent.click(screen.getByTestId('composer-editor'));
    const submit = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(true);
    expect(onAddNewComment.mock.calls[0][2]).toBe('status-in-progress');
    expect(onAddNewComment.mock.calls[0][4]).toBeNull();
  });

  it('is disabled while the Schedule toggle is on, and drops a pick made before it', () => {
    renderTimeline();
    const select = document.getElementById(SELECT_ID) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'status-in-progress' } });

    fireEvent.click(screen.getByRole('switch', { name: 'Schedule' }));

    expect(select.disabled).toBe(true);
    // A scheduled comment publishes later, so the status cannot ride with it;
    // the pick is dropped rather than left greyed out and silently ignored.
    expect(select.value).not.toBe('status-in-progress');
  });
});
/** Scheduling's fields, reduced to what the composer sees of them. */
function withScheduling(children: React.ReactNode, stopwatch: Record<string, unknown> = {}) {
  return (
    <SchedulingCallbackProvider value={{
      renderCommentTimeLog: (props: CommentTimeLogFieldsProps) => (
        <div data-testid="time-fields" data-session={props.stopwatchSession?.session_id ?? ''} data-suggested={props.getSuggestedMinutes?.()}>
          <button type="button" data-testid="time-suggested" onClick={() => props.onChange({ value: TIME, isValid: true, isSuggested: true })} />
          <button type="button" data-testid="time-valid" onClick={() => props.onChange({ value: TIME, isValid: true })} />
          <button type="button" data-testid="time-invalid" onClick={() => props.onChange({ value: { durationMinutes: 0 }, isValid: false })} />
        </div>
      ),
    } as any}>
      <StopwatchContextProvider value={{ session: null, refresh: vi.fn(), ...stopwatch } as any}>{children}</StopwatchContextProvider>
    </SchedulingCallbackProvider>
  );
}
const TIME = { durationMinutes: 15, serviceId: 'service-1', isBillable: true };

describe('BentoTimelineTile log time', () => {
  const byId = (id: string) => document.getElementById(`ticket-timeline-composer-${id}`) as HTMLButtonElement | null;

  beforeEach(() => {
    audienceState.audiences = null;
    vi.clearAllMocks();
  });

  function open(overrides: Partial<BentoTimelineTileProps> = {}, dataSource: any = nativeTicketDataSource) {
    const view = render(withScheduling(
      <TicketDataSourceProvider dataSource={dataSource}>
        <BentoTimelineTile {...defaultProps} canLogTimeWithComment {...overrides} />
      </TicketDataSourceProvider>,
    ));
    const add = document.getElementById('ticket-timeline-add-comment-btn');
    if (add) fireEvent.click(add);
    return view;
  }

  it('sits beside the status select as a tinted button, and opens on its own row with its remove button', () => {
    open({ getSuggestedMinutes: () => 12 });
    const toggle = byId('log-time-toggle')!;
    expect(toggle.dataset.variant).toBe('soft');
    expect(toggle.previousElementSibling!.contains(byId('status-after-posting-select'))).toBe(true);

    fireEvent.click(toggle);
    const panel = byId('log-time-panel')!;
    expect(byId('status-after-posting-options')!.contains(panel)).toBe(false);
    expect(byId('log-time-remove')!.parentElement).toBe(panel);
    expect(panel.className).not.toContain('flex-wrap');
    expect(screen.getByTestId('time-fields').dataset.suggested).toBe('12');
  });

  it('joins the reply options where no status can be picked', () => {
    open({}, statuslessCommentDataSource);
    expect(byId('status-after-posting-options')).toBeNull();
    expect(byId('log-time-toggle')!.parentElement).toBe(byId('send')!.parentElement);
  });

  it('sends the time with the comment, and nothing extra for a plain one', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(false);
    open({ onAddNewComment });
    fireEvent.click(screen.getByTestId('composer-editor'));
    fireEvent.click(byId('send')!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][7]).toBeUndefined();

    fireEvent.click(byId('log-time-toggle')!);
    expect(byId('send')!.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('time-valid'));
    fireEvent.click(byId('send')!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(2));
    expect(onAddNewComment.mock.calls[1][7]).toEqual(TIME);
  });

  it('is absent without permission, on a read-only screen, and where the source cannot carry time', () => {
    const cases: Array<[Partial<BentoTimelineTileProps>, any]> = [
      [{ canLogTimeWithComment: false }, nativeTicketDataSource],
      [{}, composeTicketDataSource(nativeTicketDataSource, { screen: { readOnly: true } })],
      [{}, composeTicketDataSource(nativeTicketDataSource, { capabilities: { ...NATIVE_TICKET_CAPABILITIES, commentTimeEntry: false } })],
    ];
    for (const [overrides, dataSource] of cases) {
      const view = open(overrides, dataSource);
      expect(byId('log-time-toggle')).toBeNull();
      view.unmount();
    }
  });

  it('is disabled while the comment is scheduled', () => {
    open();
    fireEvent.click(byId('log-time-toggle')!);
    fireEvent.click(byId('schedule-toggle')!);
    expect(screen.queryByTestId('time-fields')).toBeNull();
    expect(byId('log-time-toggle')!.disabled).toBe(true);
  });
});
