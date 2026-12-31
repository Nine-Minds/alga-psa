'use client';

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { TicketConversationViewContext } from './TicketConversationViewContext';
import { PartialBlock } from '@blocknote/core';
import { ServiceAuthorBadge } from '@enterprise/components/service-principals/ServiceAuthorBadge';
import { ViaPrincipalLabel } from '@enterprise/components/service-principals/ViaPrincipalLabel';
import { RichTextViewer, TextEditor } from '@alga-psa/ui/editor';
import { Pencil, Trash, ChevronUp, Lock, CheckCircle, Check, Cog, Copy, Clock, CornerUpLeft, MessageCircle, SmilePlus } from 'lucide-react';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import SystemAvatar from '@alga-psa/ui/components/SystemAvatar';
import { externalRecordReference, IComment } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { ClampedContent } from '@alga-psa/ui/components/ClampedContent';
import { useInboundEmailView } from '@alga-psa/ui/components/EmailHtmlViewer';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { runTicketRefresh, useTicketDataSource } from './TicketDataSourceContext';
import { ReactionDisplay } from '@alga-psa/ui/components/ReactionDisplay';
import { EmojiPickerPopover } from '@alga-psa/ui/components/EmojiPickerPopover';
import type { IAggregatedReaction } from '@alga-psa/types';
import { getCommentResponseSource } from '../../lib/responseSource';
import {
  originalEmailSourceForComment,
  originalEmailToggleLabels,
} from '../../lib/inboundEmailOriginalView';
import type { CommentContactAuthor, CommentUserAuthor } from '../../lib/commentAuthorResolution';
import { resolveCommentAuthor } from '../../lib/commentAuthorResolution';
import ResponseSourceBadge from '../ResponseSourceBadge';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { CommentAudienceBadge } from './CommentAudienceControl';
import type { ITicketExternalLinkView } from '../../actions/externalLinks/externalLinkActions';
import { normalizeEmailAddress } from '@shared/lib/email/addressUtils';
import { readCommentEmailRecipients } from '@shared/lib/tickets/commentEmailRecipientsCore';
import { mailboxOwnerReplyRecipients } from '@shared/lib/tickets/mailboxOwnerReply';
import { parseTicketRichTextContent } from '../../lib/ticketRichText';
import { extractTicketRichTextPlainText } from '../../lib/ticketRichText';
import { extractTicketRichTextHtml } from '../../lib/ticketRichTextHtml';
import { isTicketOpenerComment, getTicketOpenerAttachmentCount } from '../../lib/ticketOpenerComment';
import { OpenerCommentRow } from './OpenerCommentRow';
import { CommentMetadataDebugModal } from './CommentMetadataDebugModal';
import { isNonEmptyCommentMetadata } from './commentMetadataDebug';
import { dateToWallTimeString, formatMinutesAsHoursAndMinutes, getUserTimeZone, zonedWallTimeToUtc } from '@alga-psa/core';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { TicketMessageSharing } from './conversation/TicketMessageSharing';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';

interface CommentItemProps {
  id?: string;
  conversation: IComment;
  currentUserId?: string | null;
  isEditing: boolean;
  currentComment: IComment | null;
  ticketId: string;
  userMap: Record<string, CommentUserAuthor>;
  contactMap: Record<string, CommentContactAuthor>;
  onContentChange: (content: PartialBlock[]) => void;
  onSave: (updates: Partial<IComment>) => void;
  onClose: () => void;
  /** Omitted on a read-only thread: no edit control is rendered. */
  onEdit?: (conversation: IComment) => void;
  onDelete?: (comment: IComment) => void;
  onReply?: (comment: IComment) => void;
  hideInternalTab?: boolean;
  uploadFile?: (file: File, blockId?: string) => Promise<string>;
  reactions?: IAggregatedReaction[];
  onToggleReaction?: (commentId: string, emoji: string) => void;
  userNames?: Record<string, string>;
  /** When true and metadata is non-empty, show debug metadata control (Admin Settings viewers). */
  canViewCommentMetadataDebug?: boolean;
  /**
   * Density. 'compact' drops the email line, inlines the timestamp with the
   * author, shrinks the avatar and body spacing — used in the timeline where
   * space is tight. Defaults to 'default' (the conversation-view look).
   */
  variant?: 'default' | 'compact';
  /**
   * Border-color classes that replace the default gray card border (e.g. a
   * timeline lane accent like `border-amber-400`). The card keeps its own
   * 1px border width and radius — only the color changes.
   */
  accentBorderClassName?: string;
  /**
   * Read-only external-system references attached to this comment (comment-level
   * links). Rendered as link-out chips; the manual writer only creates
   * ticket-level links, so these come from the API/integration path.
   */
  externalLinks?: ITicketExternalLinkView[];
  /** Opens a time entry logged with this comment. Offered on the viewer's own comments only. */
  onOpenTimeEntry?: (entryId: string) => void;
}

function getInboundSenderIdentity(
  metadata: IComment['metadata']
): { fromAddress: string | null; fromName: string | null } {
  const emailMetadata =
    metadata?.email && typeof metadata.email === 'object' && !Array.isArray(metadata.email)
      ? (metadata.email as Record<string, unknown>)
      : null;

  if (!emailMetadata) {
    return { fromAddress: null, fromName: null };
  }

  const fromValue =
    emailMetadata.from && typeof emailMetadata.from === 'object' && !Array.isArray(emailMetadata.from)
      ? (emailMetadata.from as Record<string, unknown>)
      : null;

  const fromAddress =
    normalizeEmailAddress(
      typeof emailMetadata.fromAddress === 'string'
        ? emailMetadata.fromAddress
        : typeof fromValue?.email === 'string'
          ? fromValue.email
          : undefined
    ) ?? null;

  const fromNameRaw =
    typeof emailMetadata.fromName === 'string'
      ? emailMetadata.fromName
      : typeof fromValue?.name === 'string'
        ? fromValue.name
        : '';
  const fromName = fromNameRaw.trim() ? fromNameRaw.trim() : null;

  return { fromAddress, fromName };
}

function parseCommentNoteContent(
  noteContent: string,
  commentId: string | null | undefined,
  context: 'initial' | 'edit' | 'display'
): PartialBlock[] {
  return parseTicketRichTextContent(noteContent, {
    onParseError: (error) => {
      console.error(`[CommentItem] Failed to parse comment note for ${context}:`, {
        comment_id: commentId,
        noteLength: noteContent.length,
        notePreview: noteContent.substring(0, 100),
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    },
  });
}

async function writeCommentToClipboard(html: string, text: string): Promise<void> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;

  if (html && typeof clipboard?.write === 'function' && typeof ClipboardItem === 'function') {
    try {
      await clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      return;
    } catch {
      // Browsers that refuse the rich flavor still take plain text — fall through.
    }
  }

  if (typeof clipboard?.writeText !== 'function') {
    throw new Error('Clipboard unavailable');
  }

  await clipboard.writeText(text);
}

const CommentItem: React.FC<CommentItemProps> = ({
  id,
  conversation,
  currentUserId,
  isEditing,
  currentComment,
  ticketId,
  userMap,
  contactMap,
  onContentChange,
  onSave,
  onClose,
  onEdit,
  onDelete,
  onReply,
  hideInternalTab = false,
  uploadFile,
  reactions,
  onToggleReaction,
  userNames,
  canViewCommentMetadataDebug = false,
  variant = 'default',
  accentBorderClassName,
  externalLinks = [],
  onOpenTimeEntry,
}) => {
  const isCompact = variant === 'compact';
  // The hidden buttons share the name's line; at full height they pushed the text away from it.
  const iconActionClass = isCompact ? 'h-5 w-7 p-0 [@media(pointer:coarse)]:h-control-xs' : undefined;
  const textActionClass = isCompact ? 'h-5 px-2 [@media(pointer:coarse)]:h-control-xs' : undefined;
  // The client portal's read never carries these; hideInternalTab is the second lock.
  const timeEntries = hideInternalTab ? [] : conversation.time_entries ?? [];
  const { t } = useTranslation('features/tickets');
  const { t: tCommon } = useTranslation('common');
  const { enabled: coManagedWorkspaceEnabled } = useCapability('co-managed');
  // The seat shape labels comments too, but only a ticket of a live arrangement ever carries a read-time audience.
  const { enabled: coManagedSeatEnabled } = useCapability('co-managed-seat');
  const coManagedEnabled = coManagedWorkspaceEnabled || coManagedSeatEnabled;
  const dataSource = useTicketDataSource();
  const { cancelScheduledComment, rescheduleScheduledComment } = dataSource.comments;
  const { searchUsersForMentions } = dataSource.viewer;
  // toLocaleString() follows the browser; comment timestamps belong to the app locale.
  const { formatDate } = useFormatters();
  const [metadataDebugOpen, setMetadataDebugOpen] = useState(false);
  // The comment that opened the ticket by email starts collapsed on every mount; never persisted.
  const [openerExpanded, setOpenerExpanded] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const copyResetTimeoutRef = useRef<number | null>(null);
  const [isInternalToggle, setIsInternalToggle] = useState(conversation.is_internal ?? false);
  const [isResolutionToggle, setIsResolutionToggle] = useState(conversation.is_resolution ?? false);
  const [isSearchHighlighted, setIsSearchHighlighted] = useState(false);
  const [isScheduleMutating, setIsScheduleMutating] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [isRescheduleOpen, setIsRescheduleOpen] = useState(false);
  const [reschedulePublishAt, setReschedulePublishAt] = useState<Date | undefined>(undefined);
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [editedContent, setEditedContent] = useState<PartialBlock[]>(() =>
    parseCommentNoteContent(conversation.note || '', conversation.comment_id, 'initial')
  );

  const commentId = useMemo(() => 
    conversation.comment_id || currentComment?.comment_id || id || 'unknown',
    [conversation.comment_id, currentComment?.comment_id, id]
  );

  // Stable identity for the viewer: re-parsing inline on every render handed
  // RichTextViewer a brand-new array each time, which is what made it rebuild
  // its document and drop the reader's selection.
  const displayContent = useMemo(
    () => parseCommentNoteContent(conversation.note || '', conversation.comment_id, 'display'),
    [conversation.note, conversation.comment_id]
  );

  const resolvedAuthor = useMemo(
    () =>
      resolveCommentAuthor(conversation, {
        userMap,
        contactMap,
      }),
    [conversation, userMap, contactMap]
  );
  const inboundSenderIdentity = useMemo(
    () => getInboundSenderIdentity(conversation.metadata),
    [conversation.metadata]
  );

  const isBundleMirror = Boolean(conversation.bundle_mirror_source);
  const isSystemAuthor = resolvedAuthor.source === 'system';

  // LEVERAGE: pattern comment-author-label — same author-label rules as resolveLatestActivityActor (lib/latestActivityActor.ts)
  const getAuthorName = () => {
    if (isSystemAuthor) {
      return isBundleMirror ? t('conversation.bundledUpdate') : t('conversation.systemAuthor', 'System');
    }
    if (resolvedAuthor.source === 'user') {
      return `${resolvedAuthor.displayName}${resolvedAuthor.userType === 'client' ? t('conversation.clientSuffix') : ''}`;
    }
    if (resolvedAuthor.source === 'unknown' && inboundSenderIdentity.fromAddress) {
      return inboundSenderIdentity.fromName || inboundSenderIdentity.fromAddress;
    }
    return resolvedAuthor.displayName;
  };

  // An unmatched inbound email still names its sender, so the avatar shows those
  // initials; the Unknown User placeholder is kept only when nothing identifies
  // the author. System-authored comments never reach this branch.
  const inboundSenderLabel = inboundSenderIdentity.fromName || inboundSenderIdentity.fromAddress;
  const unknownAuthorAvatarName = inboundSenderLabel || t('conversation.unknownUser');

  const getAuthorEmail = () => {
    if (isSystemAuthor) return null;
    // Service principals have only a synthetic placeholder address; never surface it.
    if (resolvedAuthor.authorKind === 'service') return null;
    if (resolvedAuthor.source === 'unknown' && inboundSenderIdentity.fromAddress) {
      return inboundSenderIdentity.fromAddress;
    }
    return resolvedAuthor.email ?? null;
  };

  const commentSource = useMemo(
    () => getCommentResponseSource(conversation),
    [conversation]
  );
  // Inbound-email comments can also be read as the message the sender wrote.
  const originalEmailSrc = useMemo(
    () => originalEmailSourceForComment(ticketId, conversation),
    [ticketId, conversation]
  );
  const authorEmail = getAuthorEmail();

  // One-off Cc/Bcc for this single comment. Bcc is MSP-only: the client-portal
  // loaders and actions strip it before the comment ever reaches this render.
  const emailRecipientLines = useMemo(() => {
    const lines: Array<{ label: string; names: string }> = [];
    // A reply the mailbox owner sent from their mail client. Stripped for client principals.
    const sentTo = mailboxOwnerReplyRecipients(conversation.metadata);
    if (sentTo.length > 0) {
      lines.push({ label: t('conversation.sentTo', 'Sent to'), names: sentTo.join(', ') });
    }
    const recipients = readCommentEmailRecipients(conversation.metadata);
    if (!recipients) return lines;
    const describe = (entry: { email: string; name?: string }) => entry.name || entry.email;
    if (recipients.cc.length > 0) {
      lines.push({ label: t('conversation.cc', 'Cc'), names: recipients.cc.map(describe).join(', ') });
    }
    if (recipients.bcc.length > 0) {
      lines.push({ label: t('conversation.bcc', 'Bcc'), names: recipients.bcc.map(describe).join(', ') });
    }
    return lines;
  }, [conversation.metadata, t]);
  const isDeleted = Boolean(conversation.deleted_at);
  const isEditingThisComment = isEditing && currentComment?.comment_id === conversation.comment_id;

  // The switcher joins the badge row beside the "via inbound email" badge that
  // explains it, instead of spending a line of its own above every message. A
  // deleted or open-in-the-editor comment has no body to read as mail.
  const emailView = useInboundEmailView({
    id: `${commentId}-original-email`,
    src: isDeleted || isEditingThisComment ? null : originalEmailSrc,
    labels: originalEmailToggleLabels(t),
  });

  // Only allow users to edit their own comments
  const canEdit = useMemo(() => {
    if (isDeleted) return false;
    if (conversation.is_system_generated) return false;
    // A co-managed collaborator's comment is owned by the sender's workspace; no local user may edit it.
    if (resolvedAuthor.source === 'collaborator') return false;
    // No handler means the host is showing the thread read-only.
    if (!onEdit) return false;
    // Portal projections deliberately remove user UUIDs. Their server-derived
    // capability preserves ownership controls without exposing that identity.
    if (conversation.portal_can_edit !== undefined) return conversation.portal_can_edit;
    return Boolean(currentUserId) && currentUserId === conversation.user_id;
  }, [conversation.user_id, conversation.portal_can_edit, resolvedAuthor.source, currentUserId, isDeleted, onEdit, onDelete]);

  const canDelete = useMemo(() => {
    if (isDeleted || conversation.is_system_generated || resolvedAuthor.source === 'collaborator' || !onDelete) return false;
    if (conversation.portal_can_delete !== undefined) return conversation.portal_can_delete;
    return Boolean(currentUserId) && currentUserId === conversation.user_id;
  }, [conversation.user_id, conversation.portal_can_delete, resolvedAuthor.source, currentUserId, isDeleted, onDelete]);

  const plainTextForCopy = useMemo(
    () => extractTicketRichTextPlainText(conversation.note),
    [conversation.note]
  );
  const canCopy = !isDeleted && plainTextForCopy.trim().length > 0;

  useEffect(() => () => {
    if (copyResetTimeoutRef.current !== null) {
      window.clearTimeout(copyResetTimeoutRef.current);
    }
  }, []);

  const handleCopyComment = useCallback(async () => {
    try {
      // Serialized on demand: only the copy click needs the HTML flavor.
      await writeCommentToClipboard(extractTicketRichTextHtml(conversation.note), plainTextForCopy);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }

    if (copyResetTimeoutRef.current !== null) {
      window.clearTimeout(copyResetTimeoutRef.current);
    }
    copyResetTimeoutRef.current = window.setTimeout(() => {
      copyResetTimeoutRef.current = null;
      setCopyState('idle');
    }, 2000);
  }, [conversation.note, plainTextForCopy]);

  const copyCommentLabel =
    copyState === 'copied'
      ? t('conversation.commentCopied', 'Copied')
      : copyState === 'error'
        ? t('conversation.commentCopyFailed', 'Copy failed')
        : t('conversation.copyCommentAriaLabel', 'Copy comment text');

  const handleSave = () => {
    if (!canEdit) return;
    // Client Portal: note only. Internal and resolution flags are MSP-only.
    const updates: Partial<IComment> = hideInternalTab
      ? { note: JSON.stringify(editedContent) }
      : {
          note: JSON.stringify(editedContent),
          is_internal: isInternalToggle,
          is_resolution: isResolutionToggle
        };

    onSave(updates);
  };

  const handleContentChange = (blocks: PartialBlock[]) => {
    setEditedContent(blocks);
    onContentChange(blocks);
  };
  const rescheduleTimeZone = conversation.scheduled_publish_tz || getUserTimeZone();
  const readRescheduleTime = (): { date?: Date; problem?: string } => {
    if (!reschedulePublishAt) return { problem: t('conversation.publishTimeRequired', 'Choose a publication time') };
    try {
      const date = zonedWallTimeToUtc(dateToWallTimeString(reschedulePublishAt), rescheduleTimeZone);
      return date.getTime() <= Date.now()
        ? { problem: t('conversation.publishTimeInPast', 'Choose a future publication time') }
        : { date };
    } catch {
      return { problem: t('conversation.publishTimeInvalid', 'Choose a valid publication time') };
    }
  };
  const handleReschedule = async () => {
    if (isScheduleMutating) return;
    const { date } = readRescheduleTime();
    if (!canEdit || !date) return;
    setIsScheduleMutating(true);
    try {
      await rescheduleScheduledComment(commentId, date.toISOString(), rescheduleTimeZone);
      runTicketRefresh(dataSource, 'reload');
    } catch {
      setRescheduleError(t('conversation.scheduledCommentChangeFailed', 'Unable to change this scheduled comment. Refresh and try again.'));
    } finally {
      setIsScheduleMutating(false);
    }
  };
  const handleCancelSchedule = async () => {
    if (!canEdit) return;
    if (!window.confirm(t('conversation.cancelScheduledCommentConfirm', 'Cancel this scheduled comment?'))) return;
    setScheduleError(null);
    setIsScheduleMutating(true);
    try {
      await cancelScheduledComment(commentId);
      runTicketRefresh(dataSource, 'reload');
    } catch {
      setScheduleError(t('conversation.scheduledCommentChangeFailed', 'Unable to change this scheduled comment. Refresh and try again.'));
    } finally {
      setIsScheduleMutating(false);
    }
  };

  const editorContent = useMemo(() => {
    if (!currentComment || !isEditing || !canEdit) return null;

    return (
      <div className="min-w-0 max-w-full">
        {/* Toggle switches above the editor - same pattern as TicketConversation */}
        <div className="flex items-center space-x-field mt-2 mb-field">
          {!hideInternalTab && (
            <div className="flex items-center space-x-toolbar">
              <Switch
                id={`${commentId}-edit-internal-toggle`}
                checked={isInternalToggle}
                onCheckedChange={setIsInternalToggle}
              />
              <Label htmlFor={`${commentId}-edit-internal-toggle`}>
                {isInternalToggle ? t('conversation.markedAsInternal', 'Marked as internal') : t('conversation.markAsInternal', 'Mark as internal')}
              </Label>
            </div>
          )}
          {!hideInternalTab && (
            <div className="flex items-center space-x-toolbar">
              <Switch
                id={`${commentId}-edit-resolution-toggle`}
                checked={isResolutionToggle}
                onCheckedChange={setIsResolutionToggle}
              />
              <Label htmlFor={`${commentId}-edit-resolution-toggle`}>
                {isResolutionToggle ? t('conversation.markedAsResolution', 'Marked as resolution') : t('conversation.markAsResolution', 'Mark as resolution')}
              </Label>
            </div>
          )}
        </div>
        <TextEditor
            allowFileAttachments
          {...withDataAutomationId({ id: `${commentId}-text-editor` })}
          roomName={`ticket-${ticketId}-comment-${currentComment.comment_id}`}
          initialContent={editedContent}
          onContentChange={handleContentChange}
          searchMentions={searchUsersForMentions}
          uploadFile={uploadFile}
        />

        <div className="flex justify-end space-x-toolbar mt-1 min-w-0 max-w-full">
          <Button
            id={`${commentId}-cancel-btn`}
            variant="outline"
            onClick={onClose}
          >
            {t('conversation.cancel', 'Cancel')}
          </Button>
          <Button
            id={`${commentId}-save-btn`}
            onClick={handleSave}
            disabled={false}
          >
            {t('common:actions.save')}
          </Button>
        </div>
      </div>
    );
  }, [
    currentComment,
    isEditing,
    canEdit,
    commentId,
    ticketId,
    editedContent,
    handleContentChange,
    handleSave,
    onClose,
    t,
    hideInternalTab,
    isInternalToggle,
    isResolutionToggle,
    uploadFile
  ]);
  // Reset editor content and toggles when entering edit mode - always use conversation values (persisted)
  // NOTE: Do NOT depend on currentComment values - that would reload unsaved edits after cancel.
  // We intentionally only use conversation values (the persisted values from the database).
  useEffect(() => {
    if (canEdit && isEditing && currentComment?.comment_id === conversation.comment_id) {
      // Reset toggles to persisted values
      setIsInternalToggle(conversation.is_internal ?? false);
      setIsResolutionToggle(conversation.is_resolution ?? false);

      setEditedContent(
        parseCommentNoteContent(conversation.note || '', conversation.comment_id, 'edit')
      );
    }
  }, [canEdit, isEditing, currentComment?.comment_id, conversation.comment_id, conversation.note, conversation.is_internal, conversation.is_resolution]);

  const { managesAnchors, focus, sharing: canViewSharing } = useContext(TicketConversationViewContext);
  const linked = focus?.commentId === conversation.comment_id && Boolean(focus);

  // A #comment-<id> deep link (search, notification) to a collapsed opener opens it, so the
  // linked comment is readable rather than a one-line stand-in.
  useEffect(() => {
    if (
      !managesAnchors && conversation.comment_id &&
      typeof window !== 'undefined' &&
      window.location.hash === `#comment-${conversation.comment_id}` &&
      isTicketOpenerComment(conversation)
    ) {
      setOpenerExpanded(true);
    }
  }, [conversation, managesAnchors]);

  useEffect(() => {
    if (managesAnchors || !conversation.comment_id || typeof window === 'undefined') {
      return;
    }

    const expectedHash = `#comment-${conversation.comment_id}`;
    if (window.location.hash !== expectedHash) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(commentId);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setIsSearchHighlighted(true);
    });

    // Keep the highlight until the user actually does something, so it stays
    // visible long enough to register no matter how long they take to look.
    // A generous fallback clears it if they never interact. Deliberately not
    // listening to 'scroll' — the smooth scrollIntoView above would otherwise
    // dismiss it immediately.
    const dismiss = () => setIsSearchHighlighted(false);
    const fallback = window.setTimeout(dismiss, 15000);
    window.addEventListener('pointerdown', dismiss, { once: true });
    window.addEventListener('keydown', dismiss, { once: true });

    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', dismiss);
    };
  }, [commentId, conversation.comment_id, managesAnchors]);

  const isOpenerComment = useMemo(() => isTicketOpenerComment(conversation), [conversation]);
  const isCurrentTicketComment = !conversation.ticket_id || conversation.ticket_id === ticketId;
  const publishedShareTicketId = isCurrentTicketComment && conversation.has_published_share_files
    ? conversation.ticket_id
    : undefined;
  const sharing = isCurrentTicketComment && canViewSharing &&
    (canViewSharing.hasNamedConversations || canViewSharing.ticketId === publishedShareTicketId) &&
    !hideInternalTab && !isDeleted && !conversation.is_system_generated &&
    (!conversation.publish_state || conversation.publish_state === 'published') && conversation.comment_id ? (
      <TicketMessageSharing id={commentId} commentId={conversation.comment_id} publishedShareTicketId={publishedShareTicketId}
        readOnly={dataSource.screen.readOnly} />
    ) : null;
  if (isOpenerComment && !linked && !openerExpanded && !isEditingThisComment) {
    // metadata.email is stripped for client principals, so its presence is what makes the
    // sender address (and the original-email switcher) an MSP-only detail.
    const hasEmailProvenance = Boolean(conversation.metadata?.email);
    return (
      <>
        <OpenerCommentRow
          id={commentId}
          senderName={getAuthorName()}
          senderAddress={hasEmailProvenance ? authorEmail : null}
          createdAt={conversation.created_at}
          attachmentCount={getTicketOpenerAttachmentCount(conversation)}
          variant={variant}
          accentBorderClassName={accentBorderClassName}
          onExpand={() => setOpenerExpanded(true)}
        />
        {sharing}
      </>
    );
  }

  return (
    <div
      {...withDataAutomationId({ id: commentId })}
      aria-current={linked ? 'true' : undefined}
      tabIndex={linked ? -1 : undefined}
      className={`group/comment w-full max-w-full min-w-0 ${
        // Compact (timeline) entries are a left accent rule, not a boxed card.
        isCompact ? 'border-l-2 rounded-r-md pl-3 pr-2 py-[calc(var(--ui-space-comment)/2-3px)] hover:bg-[rgb(var(--color-border-50))]' : 'rounded-lg border bg-white dark:bg-[rgb(var(--color-card))] p-2 mb-field shadow-sm'
      } ${
        accentBorderClassName ??
        'border-gray-200 dark:border-[rgb(var(--color-border-200))] hover:border-gray-300 dark:hover:border-[rgb(var(--color-border-300))]'
      } ${
        (linked || (!managesAnchors && isSearchHighlighted)) ? 'search-highlight ring-2 ring-yellow-400 bg-yellow-50' : ''
      }`}
    >
      <div className={`flex items-start min-w-0 max-w-full ${isCompact ? '' : 'mb-fact'}`}>
        <div className={isCompact ? 'mr-2' : 'mr-2'}>
          {/* Conditionally render SystemAvatar, UserAvatar or ContactAvatar */}
          {isSystemAuthor ? (
            <SystemAvatar
              {...withDataAutomationId({ id: `${commentId}-avatar` })}
              glyph={isBundleMirror ? 'bundle' : 'system'}
              label={isBundleMirror ? t('conversation.bundledUpdate') : t('conversation.systemAuthor', 'System')}
              size={isCompact ? 'sm' : 'md'}
            />
          ) : resolvedAuthor.source === 'unknown' ? (
            <UserAvatar
              {...withDataAutomationId({ id: `${commentId}-avatar` })}
              userId=""
              userName={unknownAuthorAvatarName}
              avatarUrl={null}
              size={isCompact ? 'sm' : 'md'}
            />
          ) : resolvedAuthor.source === 'contact' ? (
            <ContactAvatar
              {...withDataAutomationId({ id: `${commentId}-avatar` })}
              contactId={resolvedAuthor.contactId || conversation.contact_id || ''}
              contactName={resolvedAuthor.displayName}
              avatarUrl={resolvedAuthor.avatarUrl}
              size={isCompact ? 'sm' : 'md'}
            />
          ) : resolvedAuthor.avatarKind === 'contact' ? (
            <ContactAvatar
              {...withDataAutomationId({ id: `${commentId}-avatar` })}
              contactId={conversation.contact_id || resolvedAuthor.userId || ''}
              contactName={resolvedAuthor.displayName}
              avatarUrl={resolvedAuthor.avatarUrl}
              size={isCompact ? 'sm' : 'md'}
            />
          ) : (
            <UserAvatar
              {...withDataAutomationId({ id: `${commentId}-avatar` })}
              userId={resolvedAuthor.userId || ''}
              userName={resolvedAuthor.avatarName ?? resolvedAuthor.displayName}
              avatarUrl={resolvedAuthor.avatarUrl}
              size={isCompact ? 'sm' : 'md'}
            />
          )}
        </div>
        <div className="flex-grow min-w-0 max-w-full">
          <div className="flex justify-between items-start gap-toolbar min-w-0 max-w-full">
            <div className="min-w-0 flex-1">
              {/* Compact rows keep one header line at every width: name truncates,
                  the timestamp stays right-aligned. */}
              <div className={`flex items-center gap-toolbar min-w-0 ${isCompact ? 'text-sm flex-nowrap' : 'flex-wrap'}`}>
                <p {...withDataAutomationId({ id: `${commentId}-author-name` })} className={`font-semibold text-gray-800 dark:text-[rgb(var(--color-text-900))] min-w-0 ${isCompact ? 'truncate' : 'break-words'}`}>
                  {getAuthorName()}
                </p>
                {resolvedAuthor.authorKind === 'service' && <ServiceAuthorBadge />}
                <ViaPrincipalLabel principalName={conversation.via_principal_name} />
                {isBundleMirror && (
                  conversation.bundle_mirror_source?.master_ticket_id ? (
                    <a
                      {...withDataAutomationId({ id: `${commentId}-bundled-update-badge` })}
                      href={`/msp/tickets/${conversation.bundle_mirror_source.master_ticket_id}`}
                      className="inline-flex shrink-0 items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--color-text-600))] hover:underline"
                    >
                      {conversation.bundle_mirror_source.master_ticket_number
                        ? t('conversation.bundledUpdateFrom', { number: conversation.bundle_mirror_source.master_ticket_number })
                        : t('conversation.bundledUpdate')}
                    </a>
                  ) : (
                    <span
                      {...withDataAutomationId({ id: `${commentId}-bundled-update-badge` })}
                      className="inline-flex shrink-0 items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--color-text-600))]"
                    >
                      {conversation.bundle_mirror_source?.master_ticket_number
                        ? t('conversation.bundledUpdateFrom', { number: conversation.bundle_mirror_source.master_ticket_number })
                        : t('conversation.bundledUpdate')}
                    </span>
                  )
                )}
                {coManagedEnabled && conversation.audience && (
                  <span {...withDataAutomationId({ id: `${commentId}-audience-badge` })}>
                    <CommentAudienceBadge audience={conversation.audience} />
                  </span>
                )}
                {conversation.is_internal && (
                  <Tooltip content={t('conversation.internalCommentTooltip')}>
                    <span {...withDataAutomationId({ id: `${commentId}-internal-badge` })}>
                      <Lock className="h-4 w-4 text-amber-500" />
                    </span>
                  </Tooltip>
                )}
                {conversation.publish_state === 'scheduled' && conversation.scheduled_publish_at && (
                  <span
                    {...withDataAutomationId({ id: `${commentId}-scheduled-badge` })}
                    className="rounded border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--badge-warning-text))]"
                    title={t('conversation.publishesTimeZone', 'Publishes {{timeZone}}', {
                      timeZone: conversation.scheduled_publish_tz || 'UTC',
                    })}
                  >
                    {t('conversation.scheduled', 'Scheduled')} · {t('conversation.publishes', 'Publishes')}{' '}
                    {formatDate(new Date(conversation.scheduled_publish_at), { dateStyle: 'medium', timeStyle: 'short' })}{' '}
                    {conversation.scheduled_publish_tz || 'UTC'}
                  </span>
                )}
                {conversation.is_resolution && (
                  <Tooltip content={t('conversation.resolutionCommentTooltip')}>
                    <span {...withDataAutomationId({ id: `${commentId}-resolution-badge` })}>
                      <CheckCircle className="h-4 w-4 text-green-500" />
                    </span>
                  </Tooltip>
                )}
                {!conversation.is_internal && !conversation.is_resolution && (
                  <Tooltip content={t('conversation.clientCommentTooltip', 'Client-facing comment')}>
                    <span {...withDataAutomationId({ id: `${commentId}-client-badge` })}>
                      <MessageCircle className="h-4 w-4 text-blue-500" />
                    </span>
                  </Tooltip>
                )}
                {commentSource && (
                  <ResponseSourceBadge
                    size={isCompact ? 'icon' : 'sm'}
                    source={commentSource}
                    labels={{
                      clientPortal: t('responseSource.clientPortal', 'Received via client portal'),
                      inboundEmail: t('responseSource.inboundEmail', 'Received via inbound email'),
                    }}
                  />
                )}
                {timeEntries.map((entry, index) => {
                  const chipId = `${commentId}-time-chip${index > 0 ? `-${index + 1}` : ''}`;
                  const chipProps = {
                    ...withDataAutomationId({ id: chipId }),
                    className: 'inline-flex shrink-0 items-center gap-1 rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--color-text-600))]',
                    title: t('conversation.timeLog.chip', 'Time logged with this comment'),
                  };
                  const label = (
                    <>
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      {formatMinutesAsHoursAndMinutes(entry.minutes, {
                        hr: t('timeEntries.duration.hr', 'hr'),
                        hrs: t('timeEntries.duration.hrs', 'hrs'),
                        min: t('timeEntries.duration.min', 'min'),
                      })}
                    </>
                  );
                  return onOpenTimeEntry && currentUserId && conversation.user_id === currentUserId ? (
                    <Button
                      key={entry.entry_id}
                      id={chipId}
                      variant="link"
                      title={chipProps.title}
                      className={`${chipProps.className} h-auto`}
                      onClick={() => onOpenTimeEntry(entry.entry_id)}
                    >
                      {label}
                    </Button>
                  ) : (
                    <span key={entry.entry_id} {...chipProps}>{label}</span>
                  );
                })}
                {isOpenerComment && (
                  <Button
                    id={`${commentId}-opener-toggle`}
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto gap-1 p-0 text-sm font-medium"
                    aria-expanded={true}
                    onClick={() => setOpenerExpanded(false)}
                  >
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('conversation.opener.hide', 'Hide original email')}
                  </Button>
                )}
                {/* Compact: the Text/Email view switch appears on hover/focus only. */}
                {emailView.switcher && isCompact ? (
                  <span className="opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100">{emailView.switcher}</span>
                ) : emailView.switcher}
                {externalLinks.map((link) => (
                  <span
                    key={link.link_id}
                    id={`${commentId}-external-link-${link.link_id}`}
                    className="inline-flex items-center gap-1 rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-0.5 text-xs text-[rgb(var(--color-text-600))]"
                    title={link.display.label}
                  >
                    {link.display.href ? (
                      <a
                        href={link.display.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:underline"
                      >
                        {link.display.label} · {externalRecordReference(link)}
                      </a>
                    ) : (
                      <span>
                        {link.display.label} · {externalRecordReference(link)}
                      </span>
                    )}
                  </span>
                ))}
                {sharing}
                {canViewCommentMetadataDebug && isNonEmptyCommentMetadata(conversation.metadata) && (
                  <>
                    <Tooltip content={t('conversation.metadataDebug', 'View metadata (debug)')}>
                      <Button
                        id={`${commentId}-metadata-debug-trigger`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0 text-gray-400 hover:text-gray-600 dark:text-[rgb(var(--color-text-400))] dark:hover:text-[rgb(var(--color-text-200))]"
                        aria-label={t('conversation.metadataDebug', 'View metadata (debug)')}
                        onClick={() => setMetadataDebugOpen(true)}
                      >
                        <Cog className="h-4 w-4" />
                      </Button>
                    </Tooltip>
                    <CommentMetadataDebugModal
                      commentId={commentId}
                      metadata={conversation.metadata}
                      isOpen={metadataDebugOpen}
                      onClose={() => setMetadataDebugOpen(false)}
                    />
                  </>
                )}
                {isCompact && conversation.created_at && (
                  <span
                    {...withDataAutomationId({ id: `${commentId}-timestamp` })}
                    className="ml-auto shrink-0 text-xs font-normal text-gray-500 dark:text-[rgb(var(--color-text-400))] whitespace-nowrap"
                  >
                    {formatDate(new Date(conversation.created_at), {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                    {conversation.updated_at &&
                    new Date(conversation.updated_at).getTime() > new Date(conversation.created_at).getTime()
                      ? ` (${t('conversation.edited', 'Edited')})`
                      : ''}
                  </span>
                )}
              </div>
              {!isCompact && (
                <div className="flex flex-col min-w-0">
                  {authorEmail && (
                    <p
                      {...withDataAutomationId({ id: `${commentId}-author-email` })}
                      className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))] break-words min-w-0"
                    >
                      <a href={`mailto:${authorEmail}`} className="hover:text-indigo-600 break-words">
                        {authorEmail}
                      </a>
                    </p>
                  )}
                  <p {...withDataAutomationId({ id: `${commentId}-timestamp` })} className="text-xs text-gray-500 dark:text-[rgb(var(--color-text-300))]">
                    {conversation.created_at && (
                      <span>
                        {formatDate(new Date(conversation.created_at), { dateStyle: 'medium', timeStyle: 'short' })}
                        {conversation.updated_at &&
                         new Date(conversation.updated_at).getTime() > new Date(conversation.created_at).getTime() &&
                         ` (${t('conversation.edited', 'Edited')})`}
                      </span>
                    )}
                  </p>
                </div>
              )}
              {emailRecipientLines.length > 0 && (
                <div
                  {...withDataAutomationId({ id: `${commentId}-email-recipients` })}
                  className="flex flex-col min-w-0 text-xs text-gray-500 dark:text-[rgb(var(--color-text-400))]"
                >
                  {emailRecipientLines.map((line) => (
                    <span key={line.label} className="break-words min-w-0">
                      {line.label}: {line.names}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {(canCopy || (onReply && !isDeleted) || canEdit || canDelete || (isCompact && onToggleReaction)) && (
              <div className={`c-actions ${isCompact ? 'flex space-x-0.5' : 'space-x-toolbar'}`}>
                {/* Compact: with no reactions yet, React lives in the hover toolbar. */}
                {isCompact && onToggleReaction && conversation.comment_id && (reactions?.length ?? 0) === 0 ? (
                  <EmojiPickerPopover
                    id={`${commentId}-reaction-picker`}
                    onSelect={(emoji: string) => onToggleReaction(conversation.comment_id!, emoji)}
                  >
                    <Button
                      id={`${commentId}-add-reaction-button`}
                      variant="ghost"
                      size="sm"
                      className={iconActionClass}
                      aria-label={tCommon('reactions.add', 'React')}
                    >
                      <SmilePlus className="w-4 h-4" />
                    </Button>
                  </EmojiPickerPopover>
                ) : null}
                {canCopy && (
                  <Tooltip content={copyCommentLabel}>
                    <Button
                      id={`copy-comment-${conversation.comment_id}-button`}
                      variant="ghost"
                      size="sm"
                      className={iconActionClass}
                      onClick={() => void handleCopyComment()}
                      aria-label={copyCommentLabel}
                    >
                      {copyState === 'copied' ? (
                        <Check className="w-4 h-4 text-emerald-500" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                    </Button>
                  </Tooltip>
                )}
                {onReply && !isDeleted && (
                  <Button
                    id={`reply-comment-${conversation.comment_id}-button`}
                    variant="ghost"
                    size="sm"
                    className={iconActionClass}
                    onClick={() => onReply(conversation)}
                    aria-label={t('conversation.replyCommentAriaLabel', 'Reply to comment')}
                  >
                    <CornerUpLeft className="w-4 h-4" />
                  </Button>
                )}
                {(canEdit || canDelete) && (
                  <>
                    {conversation.publish_state === 'scheduled' && (
                      <>
                        <Button id={`reschedule-comment-${conversation.comment_id}-button`} variant="ghost" size="sm" className={textActionClass} disabled={isScheduleMutating} onClick={() => { setScheduleError(null); setReschedulePublishAt(undefined); setRescheduleError(null); setIsRescheduleOpen(true); }} aria-label={t('conversation.rescheduleComment', 'Reschedule comment')}>
                          {t('conversation.reschedule', 'Reschedule')}
                        </Button>
                        <Button id={`cancel-scheduled-comment-${conversation.comment_id}-button`} variant="ghost" size="sm" className={textActionClass} disabled={isScheduleMutating} onClick={() => void handleCancelSchedule()} aria-label={t('conversation.cancelScheduledComment', 'Cancel scheduled comment')}>
                          {t('conversation.cancel', 'Cancel')}
                        </Button>
                        {scheduleError && <p role="alert" className="text-sm text-[rgb(var(--color-accent-500))]">{scheduleError}</p>}
                      </>
                    )}
                    {canEdit && <Button
                      id={`edit-comment-${conversation.comment_id}-button`}
                      variant="ghost"
                      size="sm"
                      className={iconActionClass}
                      onClick={() => onEdit?.(conversation)}
                      aria-label={t('conversation.editCommentAriaLabel')}
                    >
                      <Pencil className="w-4 h-4" />
                    </Button>}
                    {canDelete && <Button
                      id={`delete-comment-${conversation.comment_id}-button`}
                      variant="ghost"
                      size="sm"
                      className={iconActionClass}
                      onClick={() => onDelete?.(conversation)}
                      aria-label={t('conversation.deleteCommentAriaLabel')}
                    >
                      <Trash className="w-4 h-4" />
                    </Button>}
                  </>
                )}
              </div>
            )}
          </div>
            {isDeleted ? (
              <div
                {...withDataAutomationId({ id: `${commentId}-content` })}
                className="mt-help text-sm text-gray-500 opacity-70"
              >
                {t('conversation.deletedPlaceholder', '[deleted]')}
              </div>
            ) : canEdit && isEditingThisComment ? (
              editorContent
            ) : (
              <div
                  {...withDataAutomationId({ id: `${commentId}-content` })}
                  className={`prose max-w-none w-full min-w-0 overflow-hidden break-words ${
                    isCompact
                      ? // Compact: shrink the editor's side-menu horizontal padding to the 4px
                        // node-selection ring width (offset by -mx-1 so text keeps its x),
                        // and count the 3px the editor puts above its first line.
                        'prose-sm mt-[calc(var(--ui-space-comment-name)-3px)] -mx-1 text-sm leading-snug [&_.bn-editor]:!px-1'
                      : 'mt-1'
                  }`}
                  style={{ overflowWrap: 'anywhere' }}
                >
                  <ClampedContent
                    id={`${commentId}-clamp`}
                    maxHeight={240}
                    showMoreLabel={t('conversation.showMore', 'Show more')}
                    showLessLabel={t('conversation.showLess', 'Show less')}
                  >
                    {emailView.body(
                      <RichTextViewer
                        key={`${conversation.comment_id}-${conversation.updated_at || conversation.created_at}`}
                        content={displayContent as any}
                        className="w-full min-w-0 max-w-full"
                      />
                    )}
                  </ClampedContent>
              </div>
          )}
          {reactions && onToggleReaction && !(isCompact && reactions.length === 0) && (
            <ReactionDisplay
              id={`${commentId}-reactions`}
              reactions={reactions}
              onToggle={(emoji) => onToggleReaction(conversation.comment_id!, emoji)}
              onAdd={(emoji) => onToggleReaction(conversation.comment_id!, emoji)}
              userNames={userNames}
            />
          )}
        </div>
      </div>
      <Dialog
        id={`reschedule-comment-${commentId}`}
        isOpen={canEdit && isRescheduleOpen}
        onClose={() => setIsRescheduleOpen(false)}
        title={t('conversation.rescheduleComment', 'Reschedule comment')}
        width="small"
        footer={
          <FormActions
            id="comment-item"
            cancelId={`reschedule-comment-${commentId}-close`}
            saveId={`reschedule-comment-${commentId}-save`}
            mode="create"
            saveLabel={t('conversation.reschedule', 'Reschedule')}
            isSaving={isScheduleMutating}
            onCancel={() => setIsRescheduleOpen(false)}
            form="comment-item-form"
          />
        }
      >
        <Form id="comment-item-form" onSubmit={() => void handleReschedule()} error={rescheduleError}>
          <FormField
            label={`${t('conversation.publishAt', 'Publish at')} (${rescheduleTimeZone})`}
            required
            error={readRescheduleTime().problem}
          >
            <DateTimePicker
              id={`reschedule-comment-${commentId}-at`}
              value={reschedulePublishAt}
              onChange={(date) => { setReschedulePublishAt(date); setRescheduleError(null); }}
              minDate={new Date()}
              clearable
            />
          </FormField>
          </Form>
      </Dialog>
    </div>
  );
};

export default CommentItem;
