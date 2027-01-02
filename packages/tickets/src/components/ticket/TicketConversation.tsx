'use client';

import { toast } from 'react-hot-toast';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import React, { useState, useMemo, useEffect, useCallback, useContext, useRef, Suspense } from 'react';
import dynamic from 'next/dynamic';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { CommentAudienceSelect, audienceIsInternal, defaultAudienceAmong, nativeComposerAudiences, useComposerAudiences, useDefaultComposerAudience, usePreferredComposerAudience, type ComposerAudience } from './CommentAudienceControl';
import { ArrowUpDown } from 'lucide-react';
import { IComment, ITicket, TicketCommentTimeEntryInput } from '@alga-psa/types';
import { IDocument } from '@alga-psa/types';
import { filterHiddenNoiseComments } from '../../lib/commentNoise';
import { PartialBlock } from '@blocknote/core';
import RichTextEditorSkeleton from '@alga-psa/ui/components/skeletons/RichTextEditorSkeleton';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CommentThreadDrawer from '@alga-psa/ui/components/CommentThreadDrawer';
import InlineReplyComposer from '@alga-psa/ui/components/InlineReplyComposer';
import { COMPOSER_MAX_HEIGHT } from '@alga-psa/ui/components/composerSizing';
import StickyComposerDock from '@alga-psa/ui/components/StickyComposerDock';
import { CommentThreadList, HybridThreadNode, buildCommentThreadGroups } from '@alga-psa/ui/components';

// Dynamic import for TextEditor
const TextEditor = dynamic(() => import('@alga-psa/ui/editor').then((mod) => mod.TextEditor), {
  loading: () => <RichTextEditorSkeleton height="200px" />,
  ssr: false
});

// Import DEFAULT_BLOCK statically since it's just a constant
export const DEFAULT_BLOCK: PartialBlock[] = [{
  type: "paragraph",
  props: {
    textAlignment: "left",
    backgroundColor: "default",
    textColor: "default"
  },
  content: [{
    type: "text",
    text: "",
    styles: {}
  }]
}];
import { useCannedResponseSnippets } from '../cannedResponses/useCannedResponseSnippets';
import CommentItem from './CommentItem';
import { CommentTimeLogControl, useCommentTimeLog } from './CommentTimeLogControl';
import type { OnPreparedDraftPublished } from './useAddTicketComment';
import { usePreparedDraftPrefill, type PreparedDraftPrefill } from './conversation/usePreparedDraftPrefill';
import { TicketConversationViewContext } from './TicketConversationViewContext';
import { useFocusComment, type FocusCommentRequest } from './useFocusComment';
import type { ITicketExternalLinkView } from '../../actions/externalLinks/externalLinkActions';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import styles from './TicketDetails.module.css';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { dateToWallTimeString, getUserTimeZone, zonedWallTimeToUtc } from '@alga-psa/core';
import { useDialogSubmitShortcut, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { useTicketDataSource } from './TicketDataSourceContext';
import { hasCommentCollaborationAttribution, type CommentContactAuthor, type CommentUserAuthor } from '../../lib/commentAuthorResolution';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useRegisterDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context/UnsavedChangesContext';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { useTicketRichTextUploadSession } from './useTicketRichTextUploadSession';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import {
  getStoredTicketConversationNewestFirst,
  setStoredTicketConversationNewestFirst,
} from './ticketConversationOrderPreference';
import { buildTicketThreadTabState } from './ticketConversationThreadTabs';
import type { IAggregatedReaction } from '@alga-psa/types';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from './TicketNotificationSuppressionControl';
import { useDefaultNotificationSuppression } from '../../lib/notificationSuppressionDefaults';
import {
  CommentEmailRecipientsControl,
  commentEmailRecipientsPayload,
  useCommentEmailRecipientSuggestions,
  useCommentEmailRecipientsDraft,
  type CommentEmailRecipientsPayload,
} from './CommentEmailRecipientsControl';

interface TicketConversationProps {
  id?: string;
  ticket: Pick<ITicket, 'client_id' | 'tenant' | 'ticket_id'>;
  conversations: IComment[];
  documents: IDocument[];
  userMap: Record<string, CommentUserAuthor>;
  contactMap: Record<string, CommentContactAuthor>;
  currentUser: { id: string; name?: string | null; email?: string | null; avatarUrl?: string | null } | null | undefined;
  activeTab: string;
  isEditing: boolean;
  currentComment: IComment | null;
  editorKey: number;
  prefill?: PreparedDraftPrefill;
  onNewCommentContentChange: (content: PartialBlock[]) => void;
  onAddNewComment: (
    isInternal: boolean,
    isResolution: boolean,
    /** Any status the picker selected — open or closed, never the current one. */
    statusAfterPostingId?: string | null,
    options?: TicketNotificationSuppressionValue,
    schedule?: { publishAt: string; timeZone: string } | null,
    emailRecipients?: CommentEmailRecipientsPayload,
    audienceId?: ComposerAudience | null,
    timeEntry?: TicketCommentTimeEntryInput,
    onPreparedDraftPublished?: OnPreparedDraftPublished,
  ) => Promise<boolean>;
  onAddReplyComment?: (
    content: PartialBlock[],
    parentCommentId: string,
    isInternal: boolean,
    emailRecipients?: CommentEmailRecipientsPayload,
  ) => Promise<boolean>;
  onTabChange: (tab: string) => void;
  onEdit: (conversation: IComment) => void;
  onSave: (updates: Partial<IComment>) => void;
  onClose: () => void;
  onDelete: (comment: IComment) => void;
  onContentChange: (content: PartialBlock[]) => void;
  hideInternalTab?: boolean; // Optional prop to hide the Internal tab
  defaultReplyInternal?: boolean;
  /**
   * Read-only: the thread is shown without any way to add to it. The client
   * portal uses this for a ticket a shared-workspace colleague can see but
   * not act on (FR-E7b) — the write path would refuse them anyway.
   */
  readOnly?: boolean;
  isSubmitting?: boolean; // Flag to indicate if a submission is in progress
  overrides?: Record<string, { note?: string; updated_at?: string }>; // Optional local overrides by comment_id
  externalComments?: Array<IComment & { child_ticket_id?: string; child_ticket_number?: string; child_ticket_title?: string; child_client_name?: string }>;
  /**
   * Every status of the ticket's board (open and closed), minus the current
   * one. Backs the "status after posting" picker shown to MSP agents on every
   * comment — not in the client portal (hideInternalTab).
   */
  statusAfterPostingOptions?: { value: string; label: string; is_closed?: boolean }[];
  onClipboardImageUploaded?: () => Promise<void> | void;
  uploadTicketAttachmentAction?: (
    formData: FormData,
    params: { userId: string; ticketId: string }
  ) => Promise<any>;
  deleteDraftTicketAttachmentImagesAction?: (input: {
    ticketId: string;
    documentIds: string[];
  }) => Promise<{ deletedDocumentIds: string[]; failures: Array<{ documentId: string; reason: string }> }>;
  resolveTicketAttachmentViewUrl?: (document: { document_id?: string; file_id?: string }) => string;
  defaultNewestFirst?: boolean;
  canViewCommentMetadataDebug?: boolean;
  reactionRefreshVersion?: number;
  /** Comment-level external links keyed by comment_id (read-only chips). */
  externalLinksByCommentId?: Record<string, ITicketExternalLinkView[]>;
  /**
   * Opt-in per-comment Cc/Bcc on public replies. The client portal reuses this
   * component and deliberately leaves it off.
   */
  allowEmailRecipients?: boolean;
  /** The viewer may log time with a comment (`time_entry:create` on a screen that shows time). */
  canLogTimeWithComment?: boolean;
  /** Minutes this ticket has been on screen, suggested when the author logs time. */
  getSuggestedMinutes?: () => number;
  /** Opens a time entry logged with one of the viewer's own comments. */
  onOpenTimeEntry?: (entryId: string) => void;
  focusComment?: FocusCommentRequest | null;
}

const ALL_COMMENTS_TAB_ID = 'all-comments';
const CLIENT_TAB_ID = 'client';
const INTERNAL_TAB_ID = 'internal';
const RESOLUTION_TAB_ID = 'resolution';
const NO_STATUS_CHANGE = '__no_status_change__';

const TicketConversation: React.FC<TicketConversationProps> = ({
  id,
  ticket,
  conversations,
  documents,
  userMap,
  contactMap,
  currentUser,
  activeTab,
  isEditing,
  currentComment,
  editorKey,
  prefill,
  onNewCommentContentChange,
  onAddNewComment,
  readOnly = false,
  onAddReplyComment,
  onTabChange,
  onEdit,
  onSave,
  onClose,
  onDelete,
  onContentChange,
  hideInternalTab = false,
  defaultReplyInternal = false,
  isSubmitting: isSubmittingFromParent = false,
  overrides = {},
  externalComments = [],
  statusAfterPostingOptions = [],
  onClipboardImageUploaded,
  uploadTicketAttachmentAction,
  deleteDraftTicketAttachmentImagesAction,
  resolveTicketAttachmentViewUrl,
  defaultNewestFirst = false,
  canViewCommentMetadataDebug = false,
  reactionRefreshVersion = 0,
  externalLinksByCommentId = {},
  allowEmailRecipients = false,
  canLogTimeWithComment = false,
  getSuggestedMinutes,
  onOpenTimeEntry,
  focusComment,
}) => {
  const { t } = useTranslation('features/tickets');
  const dataSource = useTicketDataSource();
  const { toggleCommentReaction, getCommentsReactionsBatch } = dataSource.comments;
  const { getContactAvatarUrlAction } = dataSource.avatars;
  const { getUserContactId, searchUsersForMentions } = dataSource.viewer;
  const { t: tCore } = useTranslation('common');
  const { deleteDocument } = useDocumentsCrossFeature();
  // Ensure we have a stable id for interactive element ids
  const compId = id || `ticket-${ticket.ticket_id || 'unknown'}-conversation`;
  const [showEditor, setShowEditor] = useState(false);
  // The composer owns its own in-flight state so every host (the client portal
  // passes no isSubmitting) gets a single submission and a pending button.
  const [isSubmittingComment, setIsSubmittingComment] = useState(false);
  const submitInFlightRef = useRef(false);
  const isSubmitting = isSubmittingFromParent || isSubmittingComment;
  // Which sticky slot the composer opens into — decided at open time so it
  // opens where the reader clicked and never moves mid-draft.
  const [editorPlacement, setEditorPlacement] = useState<'top' | 'bottom'>('top');
  const [reverseOrder, setReverseOrder] = useState(defaultNewestFirst);
  const [isInternalToggle, setIsInternalToggle] = useState(false);
  // Shared tickets, co_managed workspaces and seat tickets replace the Internal toggle with an audience
  // choice, driven by the data source's conversation config (never by a tenant-wide capability).
  const configuredAudiences = useComposerAudiences();
  const useAudienceComposer = configuredAudiences != null && !hideInternalTab;
  // The audience a fresh composer starts on: the data source's default, else the narrowest it offers.
  const defaultAudience = useDefaultComposerAudience();
  const preferredAudience = usePreferredComposerAudience();
  const [composerAudience, setComposerAudience] = useState<ComposerAudience | null>(defaultAudience);
  const [isResolutionToggle, setIsResolutionToggle] = useState(false);
  // "Status after posting": any status of the board, open or closed. Picking a
  // closed one takes over the resolution-close path (auto-enables the
  // resolution toggle); picking an open one is independent of resolution.
  const [statusAfterPostingId, setStatusAfterPostingId] = useState<string>(NO_STATUS_CHANGE);
  // A pick can outlive the options it was made from: the ticket's board can move
  // mid-draft (from this screen or a remote update), and a live-edit conflict or
  // a bundle lock empties the list outright. Every reader below goes through the
  // current options, so a status the screen no longer offers counts as "no
  // status change" instead of being submitted — the server would refuse it
  // inside the comment's own transaction and take the comment down with it.
  const selectedStatusAfterPostingOption = useMemo(
    () => statusAfterPostingOptions.find((option) => option.value === statusAfterPostingId),
    [statusAfterPostingOptions, statusAfterPostingId]
  );
  const statusAfterPostingSelection = selectedStatusAfterPostingOption ? statusAfterPostingId : NO_STATUS_CHANGE;
  const showTimeLog = canLogTimeWithComment && !hideInternalTab && !readOnly && dataSource.capabilities.commentTimeEntry;
  const timeLog = useCommentTimeLog(showTimeLog);
  const resetTimeLog = timeLog.reset;
  // A resolution closes the ticket through the native path, so it never offers
  // `shared_it` — and neither does a comment that carries a status change or time: a
  // `shared_it` message is written to the shared thread rather than this
  // ticket's own comment seam, which is the only path the paired status write
  // travels on.
  const composerNeedsNativeAudience = isResolutionToggle || statusAfterPostingSelection !== NO_STATUS_CHANGE || timeLog.isActive;
  const offeredAudiences = configuredAudiences == null ? [] : composerNeedsNativeAudience ? nativeComposerAudiences(configuredAudiences) : configuredAudiences;
  // The author's choice while it is offered; otherwise (none yet, audiences still loading, or a resolution that
  // narrowed the list) the default among what is offered. The author's choice is kept for when it is offered again.
  const chosenAudience = composerAudience != null && offeredAudiences.includes(composerAudience)
    ? composerAudience : defaultAudienceAmong(offeredAudiences, preferredAudience);
  // Fail closed: only when nothing at all is offered.
  const audienceMissing = useAudienceComposer && chosenAudience == null;
  // The Internal flag follows the audience actually shown, including a fallen-back default.
  useEffect(() => {
    if (useAudienceComposer && chosenAudience != null) setIsInternalToggle(audienceIsInternal(chosenAudience));
  }, [useAudienceComposer, chosenAudience]);
  const handleAudienceChange = (next: ComposerAudience) => {
    setComposerAudience(next);
    setIsInternalToggle(audienceIsInternal(next));
  };
  // One-off Cc/Bcc for the comment being composed. Separate drafts for the main
  // composer and the reply composer so one never leaks into the other.
  const emailRecipients = useCommentEmailRecipientsDraft();
  const replyEmailRecipients = useCommentEmailRecipientsDraft();
  const searchEmailRecipients = useCommentEmailRecipientSuggestions(ticket.client_id);
  const showEmailRecipients = allowEmailRecipients && !hideInternalTab;
  // Canned responses are an MSP-agent tool: this component is also the client portal's conversation view
  // (hideInternalTab), where customers must not see the library.
  const cannedResponseSnippets = useCannedResponseSnippets(ticket.ticket_id, !hideInternalTab);
  // A reply inherits is_internal from its parent, so the control only appears
  // under a public comment.
  const showReplyEmailRecipients = (parent?: IComment | null) =>
    showEmailRecipients && Boolean(parent) && !parent!.is_internal;
  const [isScheduleToggle, setIsScheduleToggle] = useState(false);
  const [scheduledPublishAt, setScheduledPublishAt] = useState<Date | undefined>(undefined);
  useEffect(() => {
    if (isInternalToggle) {
      setIsScheduleToggle(false);
      setScheduledPublishAt(undefined);
    }
  }, [isInternalToggle]);
  const scheduledInstant = useMemo(() => {
    if (!isScheduleToggle || !scheduledPublishAt) return null;
    try { return zonedWallTimeToUtc(dateToWallTimeString(scheduledPublishAt), getUserTimeZone()); } catch { return null; }
  }, [isScheduleToggle, scheduledPublishAt]);
  const isScheduleValid = () => !isScheduleToggle || Boolean(scheduledInstant && scheduledInstant.getTime() > Date.now());
  const scheduleIsValid = isScheduleValid();
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] = useState<TicketNotificationSuppressionValue>(
    defaultNotificationSuppression
  );
  const isClosedStatusValue = useCallback(
    (value: string) => statusAfterPostingOptions.some((option) => option.value === value && option.is_closed),
    [statusAfterPostingOptions]
  );
  // Every selected status offers the same notification choices. Public replies
  // still suppress the paired status notification to avoid duplicate delivery.
  const showStatusAfterPostingSuppression = statusAfterPostingSelection !== NO_STATUS_CHANGE;
  const handleStatusAfterPostingChange = (value: string) => {
    setStatusAfterPostingId(value);
    if (isClosedStatusValue(value)) {
      setIsResolutionToggle(true);
    }
  };
  // Turning resolution off while a closed status is selected leaves that
  // selection meaningless (closed statuses only ever reach the server through
  // the resolution-close path), so it resets with the toggle — wherever the
  // toggle is flipped from, including a composer tab change.
  const applyResolutionToggle = useCallback((checked: boolean) => {
    setIsResolutionToggle(checked);
    if (!checked) {
      setStatusAfterPostingId((current) => (isClosedStatusValue(current) ? NO_STATUS_CHANGE : current));
    }
  }, [isClosedStatusValue]);
  const handleScheduleToggleChange = (checked: boolean) => {
    setIsScheduleToggle(checked);
    // A scheduled comment publishes later, so neither a status nor time can ride
    // with it; both controls are disabled while scheduling and any pick is
    // dropped here rather than silently ignored at submit time.
    if (checked) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
    }
  };
  const [contactAvatarUrls, setContactAvatarUrls] = useState<Record<string, string | null>>({});
  const [reactionsMap, setReactionsMap] = useState<Record<string, IAggregatedReaction[]>>({});
  const [reactionUserNames, setReactionUserNames] = useState<Record<string, string>>({});
  const [openPanelCommentId, setOpenPanelCommentId] = useState<string | null>(null);
  const [replyingToCommentId, setReplyingToCommentId] = useState<string | null>(null);
  const drawerReturnFocusRef = useRef<HTMLElement | null>(null);

  const openCommentThreadPanel = useCallback((commentId: string) => {
    drawerReturnFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setOpenPanelCommentId(commentId);
  }, []);

  const closeCommentThreadPanel = useCallback(() => {
    const returnFocusTo = drawerReturnFocusRef.current;
    setOpenPanelCommentId(null);
    window.setTimeout(() => {
      if (returnFocusTo?.isConnected) {
        returnFocusTo.focus();
      }
      drawerReturnFocusRef.current = null;
    }, 0);
  }, []);

  // Whether the open composer holds typed text. Reported to the surrounding
  // Drawer/Dialog so Escape or an overlay click asks before dropping it.
  const [composeHasContent, setComposeHasContent] = useState(false);
  // LEVERAGE: pattern composer-dirty-guard — same track-content + two-guard shape as BentoTimelineTile and InlineReplyComposer
  useRegisterDismissGuard(showEditor && composeHasContent);
  // Full-page ticket view: no Dialog/Drawer to guard, so the page-level registry
  // makes prev/next ticket navigation confirm and reload/history chords blocked.
  useRegisterUnsavedChanges(`${compId}-compose`, showEditor && composeHasContent);

  const handleComposeContentChange = React.useCallback((content: PartialBlock[]) => {
    setComposeHasContent(hasEditorContent(content));
    onNewCommentContentChange(content);
  }, [onNewCommentContentChange]);

  // The composer remounts empty after a successful submit (editorKey bump).
  useEffect(() => {
    setComposeHasContent(false);
    resetTimeLog();
  }, [editorKey, resetTimeLog]);

  const { hidden: streamHidden, focus: linkedComment, prefill: navigatorPrefill, sharing, shareDialogOpen } =
    useContext(TicketConversationViewContext);
  const prepared = usePreparedDraftPrefill({
    id: compId, editorKey, prefill: !readOnly && !streamHidden && !hideInternalTab ? prefill ?? navigatorPrefill : undefined,
    hasContent: showEditor && composeHasContent,
    disabled: isSubmitting,
    scheduling: isScheduleToggle && !isInternalToggle,
    apply: (blocks) => {
      if (!showEditor) handleAddCommentClick('top');
      handleComposeContentChange(blocks);
    },
  });
  const resetPrepared = prepared.reset;

  const discardComposeEditor = React.useCallback(() => {
    resetPrepared();
    onNewCommentContentChange(DEFAULT_BLOCK);
    setComposeHasContent(false);
    setShowEditor(false);
    // Runs only when the discard really happens (not on 'keep editing'), so a host can drop what it staged beside the composer.
    dataSource.screen.onComposerCancel?.();
  }, [onNewCommentContentChange, dataSource.screen, resetPrepared]);

  const composeUploadSession = useTicketRichTextUploadSession({
    commentAttachments: true,
    componentLabel: 'TicketConversation',
    ticketId: ticket.ticket_id,
    userId: currentUser?.id,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: discardComposeEditor,
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
    deleteDocumentFn: deleteDocument,
  });

  const existingCommentUploadSession = useTicketRichTextUploadSession({
    commentAttachments: true,
    componentLabel: 'TicketConversation',
    ticketId: ticket.ticket_id,
    userId: currentUser?.id,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: () => { setReplyingToCommentId(null); closeCommentThreadPanel(); onClose(); },
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
    deleteDocumentFn: deleteDocument,
  });

  // Observed on the header row rather than the button itself: the button
  // unmounts while the editor is open, and an unmounted sentinel would report
  // "visible" and yank the collapsed bar out from under the reader.
  const headerAnchorRef = useRef<HTMLDivElement>(null);
  const [headerAnchorVisible, setHeaderAnchorVisible] = useState(true);

  useEffect(() => {
    const el = headerAnchorRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => setHeaderAnchorVisible(entry.isIntersecting),
      { threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleAddCommentClick = (placement: 'top' | 'bottom' = 'top') => {
    // Auto-check toggles based on which tab is active
    if (useAudienceComposer) {
      // Opening a fresh composer never carries a previous audience; an open draft keeps its choice.
      if (!showEditor) { setComposerAudience(defaultAudience); setIsInternalToggle(audienceIsInternal(defaultAudience)); }
    } else if (!hideInternalTab) {
      setIsInternalToggle(activeTab === INTERNAL_TAB_ID || (activeTab === ALL_COMMENTS_TAB_ID && defaultReplyInternal));
    }
    // Resolution marking is MSP-only; the portal's Resolution tab is view-only.
    if (!hideInternalTab) {
      applyResolutionToggle(activeTab === RESOLUTION_TAB_ID);
    }
    setEditorPlacement(placement);
    setShowEditor(true);
  };
  const submitBlocked = composeUploadSession.isUploading
    || !scheduleIsValid
    || audienceMissing
    || timeLog.blocksSubmit
    || (showEmailRecipients && !isInternalToggle && emailRecipients.hasErrors);
  const handleSubmitComment = async () => {
    if (composeUploadSession.isUploading || isSubmittingFromParent || submitInFlightRef.current) return;
    if (!isScheduleValid()) return;
    // Fail closed: a co-managed comment with no audience is never sent.
    if (audienceMissing || timeLog.blocksSubmit) return;
    submitInFlightRef.current = true;
    setIsSubmittingComment(true);
    let success = false;
    try {
      if (hideInternalTab) {
        // Client Portal: never internal, never a resolution (MSP-only).
        success = await onAddNewComment(false, false);
      } else {
        // Main App: Use toggle states for isInternal and isResolution. The
        // picker carries any status (open or closed); the server tells them
        // apart by looking the status up, same as closeStatusId used to mean
        // "a closed one was chosen".
        const selectedStatusId = statusAfterPostingSelection !== NO_STATUS_CHANGE ? statusAfterPostingSelection : null;
        const suppressionOptions = showStatusAfterPostingSuppression ? notificationSuppression : undefined;
        const scheduled = isScheduleToggle && !isInternalToggle && scheduledInstant;
        const audienceAndTime: [audienceId?: ComposerAudience | null, timeEntry?: TicketCommentTimeEntryInput,
          onPublished?: OnPreparedDraftPublished] = !scheduled && prepared.onPublished
          ? [useAudienceComposer ? chosenAudience : undefined, timeLog.input ?? undefined, prepared.onPublished]
          : timeLog.input
          ? [useAudienceComposer ? chosenAudience : undefined, timeLog.input]
          : useAudienceComposer ? [chosenAudience] : [];
        success = await onAddNewComment(
          isInternalToggle,
          isResolutionToggle,
          selectedStatusId,
          suppressionOptions,
          scheduled
            ? { publishAt: scheduled.toISOString(), timeZone: getUserTimeZone() }
            : null,
          // Never sent with an internal note, even though the draft is kept.
          showEmailRecipients && !isInternalToggle ? emailRecipients.payload : undefined,
          ...audienceAndTime,
        );
        if (success) {
          emailRecipients.reset();
          setIsInternalToggle(audienceIsInternal(defaultAudience));
          setComposerAudience(defaultAudience);
          setIsResolutionToggle(false);
          setStatusAfterPostingId(NO_STATUS_CHANGE);
          resetTimeLog();
          setNotificationSuppression(defaultNotificationSuppression());
          setIsScheduleToggle(false);
          setScheduledPublishAt(undefined);
        }
      }
      
      if (success) {
        console.log('Comment added successfully, closing editor');
        prepared.reset();
        composeUploadSession.resetDraftTracking();
        setShowEditor(false);
      } else {
        console.log('Comment addition failed, keeping editor open');
      }
    } catch (error) {
      console.error('Error during comment submission process:', error);
    } finally {
      submitInFlightRef.current = false;
      setIsSubmittingComment(false);
    }
  };

  const handleCancelComment = () => {
    composeUploadSession.requestDiscard();
  };

  const focusedComment = streamHidden ? null : linkedComment ?? focusComment;
  usePageCreateShortcut(() => { handleAddCommentClick(headerAnchorVisible ? 'top' : 'bottom'); }, { enabled: !showEditor && !readOnly && !streamHidden && !shareDialogOpen });
  useDialogSubmitShortcut(() => { void handleSubmitComment(); }, {
    active: showEditor && !streamHidden,
    enabled: !isSubmitting && !shareDialogOpen && !prepared.confirming && scheduleIsValid,
  });

  const conversationRef = useRef<HTMLDivElement>(null);
  useFocusComment(focusedComment, conversationRef, () => onTabChange(ALL_COMMENTS_TAB_ID));

  const toggleCommentOrder = () => {
    setReverseOrder((previousValue) => {
      const nextValue = !previousValue;
      setStoredTicketConversationNewestFirst(nextValue);
      return nextValue;
    });
  };
  // Removed renderButtonBar function as it's no longer needed
  const handleAddNewComment = async () => {
    if (composeUploadSession.isUploading) return;
    if (hideInternalTab) {
      await onAddNewComment(false, false);
    } else {
      const selectedStatusId = statusAfterPostingSelection !== NO_STATUS_CHANGE ? statusAfterPostingSelection : null;
      await onAddNewComment(
        isInternalToggle,
        isResolutionToggle,
        selectedStatusId,
        showStatusAfterPostingSuppression ? notificationSuppression : undefined,
        undefined,
        undefined,
        useAudienceComposer ? composerAudience : undefined,
      );
    }
  };

  const previousComposerTab = useRef(activeTab);
  // Explicit tab changes override visibility; loading settings must not change an open draft.
  useEffect(() => {
    if (showEditor && previousComposerTab.current !== activeTab) {
      if (!hideInternalTab && !useAudienceComposer) {
        setIsInternalToggle(activeTab === INTERNAL_TAB_ID || (activeTab === ALL_COMMENTS_TAB_ID && defaultReplyInternal));
      }
      // Resolution marking is MSP-only; the portal's Resolution tab is view-only.
      if (!hideInternalTab) {
        applyResolutionToggle(activeTab === RESOLUTION_TAB_ID);
      }
    }
    previousComposerTab.current = activeTab;
  }, [activeTab, showEditor, hideInternalTab, defaultReplyInternal, useAudienceComposer, applyResolutionToggle]);

  // Reset the status-after-posting selection when the editor closes. Unlike
  // the old close-status select, this is no longer tied to the resolution
  // toggle: an open-status pick is independent of "Mark as Resolution" and
  // must survive that toggle flipping on or off mid-draft.
  useEffect(() => {
    if (!showEditor) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [showEditor, resetTimeLog]);

  // ...and drop a pick the screen has stopped offering (the board moved, or a
  // live-edit conflict / bundle lock closed the picker), so the control shows
  // what will actually be submitted instead of an id resolved against a
  // different board.
  useEffect(() => {
    if (statusAfterPostingId !== NO_STATUS_CHANGE && !selectedStatusAfterPostingOption) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [statusAfterPostingId, selectedStatusAfterPostingOption]);

  useEffect(() => {
    setReverseOrder(getStoredTicketConversationNewestFirst(defaultNewestFirst));
  }, [defaultNewestFirst]);

  // Fetch contact avatar URLs for client users
  useEffect(() => {
    const fetchContactAvatarUrls = async () => {
      if (!ticket.tenant) return;
      
      const newContactAvatarUrls: Record<string, string | null> = {};
      const updatedUserMap = { ...userMap };
      
      // Find all client users in the conversations
      for (const conversation of conversations) {
        if (!hasCommentCollaborationAttribution(conversation) && conversation.user_id && userMap[conversation.user_id]?.user_type === 'client') {
          try {
            const contactId = await getUserContactId(conversation.user_id);
            
            if (contactId) {
              const avatarUrl = await getContactAvatarUrlAction(contactId, ticket.tenant);
              if (avatarUrl) {
                newContactAvatarUrls[conversation.user_id] = avatarUrl;
                
                updatedUserMap[conversation.user_id] = {
                  ...userMap[conversation.user_id],
                  avatarUrl: avatarUrl
                };
              }
            }
          } catch (error) {
            console.error(`Error fetching avatar URL for contact ${conversation.user_id}:`, error);
          }
        }
      }
      
      setContactAvatarUrls(newContactAvatarUrls);
      
      Object.keys(updatedUserMap).forEach(key => {
        if (updatedUserMap[key].avatarUrl !== userMap[key].avatarUrl) {
          userMap[key] = updatedUserMap[key];
        }
      });
    };
    
    fetchContactAvatarUrls();
  }, [conversations, ticket.tenant, userMap]);

  // Log when conversations prop changes
  useEffect(() => {
    try {
      if (process.env.NODE_ENV !== 'production') console.log('[TicketConversation] conversations changed', {
        count: conversations.length,
        items: conversations.map(c => ({ id: c.comment_id, updated_at: c.updated_at, noteLen: (c.note || '').length }))
      });
    } catch {}
  }, [conversations]);

  // Load reactions for all comments (stable dependency via sorted IDs string)
  const commentIdsKey = useMemo(
    () => conversations.map(c => c.comment_id).filter(Boolean).sort().join(','),
    [conversations]
  );
  useEffect(() => {
    if (!dataSource.capabilities.reactions) return;
    const commentIds = commentIdsKey.split(',').filter(Boolean);
    if (commentIds.length === 0) return;
    getCommentsReactionsBatch(commentIds)
      .then(({ reactions, userNames }) => {
        setReactionsMap(reactions);
        setReactionUserNames(prev => ({ ...prev, ...userNames }));
      })
      .catch((err) => console.error('[TicketConversation] Failed to load reactions:', err));
  }, [commentIdsKey, reactionRefreshVersion]);

  const handleToggleReaction = useCallback(async (commentId: string, emoji: string) => {
    try {
      const reactionResult = await toggleCommentReaction(commentId, emoji);
      // A refused write (e.g. read-only workspace) comes back as a returned action error, not `{ added }`.
      if (isActionMessageError(reactionResult) || isActionPermissionError(reactionResult)) {
        toast.error(getErrorMessage(reactionResult));
        return;
      }
      const { added } = reactionResult;
      if (added && currentUser?.id && currentUser.name) {
        setReactionUserNames(prev => prev[currentUser.id] ? prev : { ...prev, [currentUser.id]: currentUser.name! });
      }
      setReactionsMap((prev) => {
        const existing = prev[commentId] || [];
        const idx = existing.findIndex((r) => r.emoji === emoji);
        const userId = currentUser?.id || '';
        if (idx === -1 && added) {
          return { ...prev, [commentId]: [...existing, { emoji, count: 1, userIds: [userId], currentUserReacted: true }] };
        }
        if (idx !== -1) {
          const reaction = existing[idx];
          if (added) {
            const updated = { ...reaction, count: reaction.count + 1, userIds: [...reaction.userIds, userId], currentUserReacted: true };
            const newArr = [...existing];
            newArr[idx] = updated;
            return { ...prev, [commentId]: newArr };
          } else {
            if (reaction.count <= 1) {
              return { ...prev, [commentId]: existing.filter((_, i) => i !== idx) };
            }
            const updated = { ...reaction, count: reaction.count - 1, userIds: reaction.userIds.filter((id) => id !== userId), currentUserReacted: false };
            const newArr = [...existing];
            newArr[idx] = updated;
            return { ...prev, [commentId]: newArr };
          }
        }
        return prev;
      });
    } catch (err) {
      console.error('[TicketConversation] Failed to toggle reaction:', err);
    }
  }, [currentUser?.id, currentUser?.name]);

  const renderCommentItem = (conversation: IComment): React.JSX.Element => {
      const override = overrides[conversation.comment_id || ''];
      const mergedConversation = override
        ? { ...conversation, ...(override.note ? { note: override.note } : {}), ...(override.updated_at ? { updated_at: override.updated_at } : {}) }
        : conversation;
      if (process.env.NODE_ENV !== 'production') console.log('[TicketConversation][renderComments] Rendering', {
        comment_id: mergedConversation.comment_id,
        updated_at: mergedConversation.updated_at,
        noteLen: (mergedConversation.note || '').length,
      });
      return (
      <>
        <CommentItem
          id={mergedConversation.comment_id ? `comment-${mergedConversation.comment_id}` : `${id}-comment-unknown`}
          conversation={mergedConversation}
          currentUserId={readOnly ? null : currentUser?.id}
          isEditing={isEditing && currentComment?.comment_id === mergedConversation.comment_id}
          currentComment={currentComment}
          ticketId={ticket.ticket_id || ''}
          userMap={userMap}
          contactMap={contactMap}
          onContentChange={onContentChange}
          onSave={updates => { if (!existingCommentUploadSession.isUploading) onSave(updates); }}
          onClose={existingCommentUploadSession.requestDiscard}
          onEdit={readOnly || !dataSource.capabilities.commentOwnEdit ? undefined : () => onEdit(mergedConversation)}
          onDelete={readOnly || !dataSource.capabilities.commentOwnEdit ? undefined : onDelete}
          onReply={readOnly ? undefined : () => setReplyingToCommentId(mergedConversation.comment_id ?? null)}
          hideInternalTab={hideInternalTab}
          uploadFile={existingCommentUploadSession.uploadFile}
          reactions={dataSource.capabilities.reactions ? reactionsMap[mergedConversation.comment_id || ''] || [] : undefined}
          onToggleReaction={dataSource.capabilities.reactions && dataSource.capabilities.reactionToggle ? handleToggleReaction : undefined}
          userNames={reactionUserNames}
          canViewCommentMetadataDebug={canViewCommentMetadataDebug}
          externalLinks={externalLinksByCommentId[mergedConversation.comment_id || ''] ?? []}
          onOpenTimeEntry={readOnly ? undefined : onOpenTimeEntry}
        />
        {replyingToCommentId === mergedConversation.comment_id && mergedConversation.comment_id && (
          <InlineReplyComposer
            id={`${compId}-reply-${mergedConversation.comment_id}`}
            parentCommentId={mergedConversation.comment_id}
            roomName={`ticket-${ticket.ticket_id}-reply-${mergedConversation.comment_id}`}
            initialInternal={Boolean(mergedConversation.is_internal)}
            showInternalToggle={false}
            uploadFile={existingCommentUploadSession.uploadFile}
            searchMentions={searchUsersForMentions}
            snippets={cannedResponseSnippets}
            footerActions={showReplyEmailRecipients(mergedConversation) ? (
              <>
                <CommentEmailRecipientsControl
                  idPrefix={`${compId}-reply-${mergedConversation.comment_id}`}
                  variant="toggle"
                  value={replyEmailRecipients.draft}
                  onChange={replyEmailRecipients.setDraft}
                  expanded={replyEmailRecipients.expanded}
                  onExpandedChange={replyEmailRecipients.setExpanded}
                />
                <CommentEmailRecipientsControl
                  idPrefix={`${compId}-reply-${mergedConversation.comment_id}`}
                  variant="rows"
                  value={replyEmailRecipients.draft}
                  onChange={replyEmailRecipients.setDraft}
                  expanded={replyEmailRecipients.expanded}
                  onExpandedChange={replyEmailRecipients.setExpanded}
                  searchSuggestions={searchEmailRecipients}
                />
              </>
            ) : undefined}
            submitDisabled={showReplyEmailRecipients(mergedConversation) && replyEmailRecipients.hasErrors}
            onSubmit={async ({ content, parentCommentId, isInternal }) => {
              if (existingCommentUploadSession.isUploading) return;
              const success = await onAddReplyComment?.(
                content,
                parentCommentId,
                isInternal,
                isInternal ? undefined : replyEmailRecipients.payload,
              );
              if (success) {
                replyEmailRecipients.reset();
                existingCommentUploadSession.resetDraftTracking();
                setReplyingToCommentId(null);
              }
            }}
            onCancel={existingCommentUploadSession.requestDiscard}
          />
        )}
      </>
    );
  };

  const renderComments = (comments: IComment[]): React.ReactNode => {
    return (
      <CommentThreadList<IComment>
        comments={comments}
        newestFirst={reverseOrder}
        getCommentId={(comment) => comment.comment_id}
        getThreadId={(comment) => comment.thread_id || comment.comment_id}
        getParentCommentId={(comment) => comment.parent_comment_id}
        getCreatedAt={(comment) => comment.created_at}
        renderThreadGroup={(group) => (
          <HybridThreadNode<IComment>
            key={`${group.threadId}-${group.replyCount}`}
            group={group}
            comment={group.root}
            getCommentId={(comment) => comment.comment_id}
            renderComment={(comment) => renderCommentItem(comment)}
            onOpenPanel={openCommentThreadPanel}
            autoCollapseAfter={3}
            revealCommentId={linkedComment?.commentId}
          />
        )}
      />
    );
  };

  const visibleConversations = useMemo(
    () => filterHiddenNoiseComments(conversations, linkedComment?.commentId),
    [conversations, linkedComment?.commentId]
  );

  const threadGroups = useMemo(
    () => buildCommentThreadGroups<IComment>({
      comments: visibleConversations,
      getCommentId: (comment) => comment.comment_id,
      getThreadId: (comment) => comment.thread_id || comment.comment_id,
      getParentCommentId: (comment) => comment.parent_comment_id,
      getCreatedAt: (comment) => comment.created_at,
    }),
    [visibleConversations]
  );

  const threadTabState = useMemo(
    () => buildTicketThreadTabState(threadGroups, hideInternalTab),
    [threadGroups, hideInternalTab]
  );
  const openPanelThreadGroup = openPanelCommentId
    ? threadGroups.find((group) =>
      group.comments.some((comment) => comment.comment_id === openPanelCommentId)
    ) ?? null
    : null;
  const openPanelComment = openPanelCommentId && openPanelThreadGroup
    ? openPanelThreadGroup.comments.find((comment) => comment.comment_id === openPanelCommentId) ?? openPanelThreadGroup.root
    : null;

  const renderExternalComments = (): React.JSX.Element | null => {
    if (!externalComments || externalComments.length === 0) {
      return null;
    }

    const commentsToRender = reverseOrder ? [...externalComments].reverse() : externalComments;
    return (
      <div className="mt-block" id={`${compId}-external-comments`}>
        <div className="text-xs text-gray-500 mb-head">
          {t('conversation.inboundChildReplies')}
        </div>
        {commentsToRender.map((conversation) => {
          const key = `ext-${conversation.child_ticket_id || 'unknown'}-${conversation.comment_id || conversation.created_at || ''}`;
          return (
            <div key={key} className="mb-head">
              <div className="text-xs text-gray-600 mb-label">
                {conversation.child_client_name ? `${conversation.child_client_name} • ` : ''}
                {conversation.child_ticket_number ? t('conversation.ticketPrefix', { number: conversation.child_ticket_number }) : t('conversation.childTicket')}
                {conversation.child_ticket_title ? ` • ${conversation.child_ticket_title}` : ''}
              </div>
              <CommentItem
                key={key}
                id={`${compId}-external-comment-${conversation.comment_id}`}
                conversation={conversation}
                currentUserId={null}
                isEditing={false}
                currentComment={null}
                ticketId={ticket.ticket_id || ''}
                userMap={userMap}
                contactMap={contactMap}
                onContentChange={() => {}}
                onSave={() => {}}
                onClose={() => {}}
                onEdit={() => {}}
                onDelete={() => {}}
                hideInternalTab={hideInternalTab}
                canViewCommentMetadataDebug={canViewCommentMetadataDebug}
                externalLinks={externalLinksByCommentId[conversation.comment_id || ''] ?? []}
              />
            </div>
          );
        })}
      </div>
    );
  };

  // Build tab content array based on hideInternalTab
  const baseTabs = [
    {
      id: ALL_COMMENTS_TAB_ID,
      label: `${t('conversation.allComments', 'All comments')} (${threadTabState.counts.all})`,
      content: (
        <ReflectionContainer id={`${id}-all-comments`} label={t('conversation.allComments', 'All comments')}>
          {renderComments(hideInternalTab
            // For client portal, "All Comments" should exclude internal comments (same as "Client Visible")
            ? threadTabState.allTabComments
            // For MSP portal, "All Comments" includes all comments
            : threadTabState.allTabComments)}
          {!hideInternalTab && renderExternalComments()}
        </ReflectionContainer>
      )
    },
    {
      id: CLIENT_TAB_ID,
      label: `${t('conversation.client', 'Client')} (${threadTabState.counts.client})`,
      content: (
        <ReflectionContainer id={`${id}-client-visible-comments`} label={t('conversation.clientComments', 'Client comments')}>
          {renderComments(threadTabState.clientTabComments)}
          {renderExternalComments()}
        </ReflectionContainer>
      )
    },
    {
      id: INTERNAL_TAB_ID,
      label: `${t('conversation.internal', 'Internal')} (${threadTabState.counts.internal})`,
      content: (
        <ReflectionContainer id={`${id}-internal-comments`} label={t('conversation.internalComments', 'Internal comments')}>
          <h3 className="text-lg font-medium mb-head">{t('conversation.internalComments', 'Internal comments')}</h3>
          {renderComments(threadTabState.internalTabComments)}
        </ReflectionContainer>
      )
    },
    {
      id: RESOLUTION_TAB_ID,
      label: `${t('conversation.resolution', 'Resolution')} (${threadTabState.counts.resolution})`,
      content: (
        <ReflectionContainer id={`${id}-resolution-comments`} label={t('conversation.resolutionComments', 'Resolution comments')}>
          <h3 className="text-lg font-medium mb-head">{t('conversation.resolutionComments', 'Resolution comments')}</h3>
          {renderComments(threadTabState.resolutionTabComments)}
        </ReflectionContainer>
      )
    }
  ];

  // Filter and order tabs based on hideInternalTab
  let tabContent;
  if (hideInternalTab) {
    // For client portal, only show "All Comments" (index 0) and "Resolution" (index 3) tabs
    tabContent = [
      baseTabs[0], // All Comments
      baseTabs[3]  // Resolution
    ];
  } else {
    // For MSP portal, show all tabs
    tabContent = baseTabs;
  }

  const tabStyles = {
    trigger: "px-4 py-2 text-sm font-medium text-gray-500 hover:text-gray-700 hover:border-gray-300 focus:outline-none focus:text-gray-700 focus:border-gray-300 border-b-2 border-transparent",
    activeTrigger: "data-[state=active]:border-indigo-500 data-[state=active]:text-indigo-600"
  };


  // Closed, it sits beside the status select; open, its fields take a row of their own.
  const timeLogControl = showTimeLog && ticket.ticket_id ? (
    <CommentTimeLogControl
      idPrefix={compId}
      ticketId={ticket.ticket_id}
      state={timeLog}
      disabled={isSubmitting}
      isScheduled={isScheduleToggle}
      getSuggestedMinutes={getSuggestedMinutes}
    />
  ) : null;

  // One composer, rendered into whichever sticky slot was asked for.
  const composerBlock = (
    <div className='flex items-start min-w-0 max-w-full'>
      <div className="mr-toolbar">
        {/* Use UserAvatar component for current user */}
        <UserAvatar
          {...withDataAutomationId({ id: `${id}-current-user-avatar` })}
          userId={currentUser?.id || ''}
          userName={currentUser?.name || ''}
          avatarUrl={userMap[currentUser?.id || '']?.avatarUrl || currentUser?.avatarUrl || null}
          size="md"
        />
      </div>
      <div className='flex-grow min-w-0 max-w-full'>
        {/* Toggle switches above the editor */}
        <div className="flex flex-wrap items-center gap-field mb-field ml-toolbar">
          {useAudienceComposer && (
            <CommentAudienceSelect
              id={`${compId}-audience-select`}
              audiences={offeredAudiences}
              value={chosenAudience}
              onChange={handleAudienceChange}
              disabled={isSubmitting}
            />
          )}
          {!hideInternalTab && !useAudienceComposer && (
            <div className="flex items-center space-x-toolbar">
              <Switch
                id={`${compId}-internal-toggle`}
                checked={isInternalToggle}
                onCheckedChange={setIsInternalToggle}
              />
              <Label htmlFor={`${id}-internal-toggle`}>
                {isInternalToggle ? t('conversation.markedAsInternal', 'Marked as internal') : t('conversation.markAsInternal', 'Mark as internal')}
              </Label>
            </div>
          )}
          {!hideInternalTab && !isInternalToggle && (
            <div className="flex items-center space-x-toolbar">
              <Switch
                id={`${compId}-schedule-toggle`}
                checked={isScheduleToggle}
                onCheckedChange={handleScheduleToggleChange}
              />
              <Label htmlFor={`${compId}-schedule-toggle`}>
                {t('conversation.schedule', 'Schedule')}
              </Label>
            </div>
          )}
          {!hideInternalTab && (
            <div className="flex items-center space-x-toolbar">
              <Switch
                id={`${compId}-resolution-toggle`}
                checked={isResolutionToggle}
                onCheckedChange={applyResolutionToggle}
              />
              <Label htmlFor={`${compId}-resolution-toggle`}>
                {isResolutionToggle ? t('conversation.markedAsResolution', 'Marked as resolution') : t('conversation.markAsResolution', 'Mark as resolution')}
              </Label>
            </div>
          )}

          {/* Absent where the comment writer cannot carry a status (co-managed shared conversation). */}
          {!hideInternalTab && !readOnly && dataSource.capabilities.commentStatusChange && (
            <div className="flex flex-wrap items-start gap-field">
              <div className="flex max-w-fit flex-[1_1_18rem] items-center gap-toolbar">
                <Label htmlFor={`${compId}-status-after-posting-select`}>
                  {t('tickets.conversation.statusAfterPosting', 'Status after posting')}
                </Label>
                <CustomSelect
                  id={`${compId}-status-after-posting-select`}
                  value={statusAfterPostingSelection}
                  options={[
                    {
                      value: NO_STATUS_CHANGE,
                      label: t('tickets.conversation.noStatusChange', 'Do not change status'),
                    },
                    ...statusAfterPostingOptions,
                  ]}
                  onValueChange={handleStatusAfterPostingChange}
                  className="!w-64"
                  disabled={statusAfterPostingOptions.length === 0 || isScheduleToggle}
                />
              </div>
              {!timeLog.isActive && timeLogControl}
              {showStatusAfterPostingSuppression && (
                <TicketNotificationSuppressionControl
                  idPrefix={`${compId}-status-after-posting-suppression`}
                  value={notificationSuppression}
                  onChange={setNotificationSuppression}
                  disabled={statusAfterPostingSelection === NO_STATUS_CHANGE}
                />
              )}
            </div>
          )}
          {(timeLog.isActive || !dataSource.capabilities.commentStatusChange) && timeLogControl}
        </div>
        {!hideInternalTab && !isInternalToggle && isScheduleToggle && (
          <div className="mb-field ml-toolbar flex flex-wrap items-center gap-toolbar">
            <DateTimePicker
              id={`${compId}-scheduled-publish-at`}
              label={`${t('conversation.publishAt', 'Publish at')} (${getUserTimeZone()})`}
              value={scheduledPublishAt}
              onChange={setScheduledPublishAt}
              minDate={new Date()}
              clearable
            />
            {scheduledPublishAt && !scheduleIsValid && (
              <span className="text-sm text-[rgb(var(--color-accent-500))]">
                {t('conversation.invalidScheduleTime', 'Choose an unambiguous future time in this time zone.')}
              </span>
            )}
            {scheduleIsValid && scheduledInstant && (
              <span className="text-sm text-[rgb(var(--color-text-600))]">
                {t('conversation.resolvedPublishInstant', 'Resolved instant')}: {scheduledInstant.toISOString()}
              </span>
            )}
          </div>
        )}
        {showEmailRecipients && (
          <CommentEmailRecipientsControl
            idPrefix={compId}
            variant="rows"
            value={emailRecipients.draft}
            onChange={emailRecipients.setDraft}
            isInternal={isInternalToggle}
            disabled={isSubmitting}
            expanded={emailRecipients.expanded}
            onExpandedChange={emailRecipients.setExpanded}
            searchSuggestions={searchEmailRecipients}
          />
        )}
        {prepared.fileNotice}
        <Suspense fallback={<RichTextEditorSkeleton height="200px" title={t('conversation.commentEditor', 'Comment editor')} />}>
          <TextEditor
            allowFileAttachments
            {...withDataAutomationId({ id: `${compId}-editor` })}
            key={prepared.editorKey}
            roomName={`ticket-${ticket.ticket_id}`}
            initialContent={prepared.initialContent ?? DEFAULT_BLOCK}
            onContentChange={handleComposeContentChange}
            searchMentions={searchUsersForMentions}
            uploadFile={composeUploadSession.uploadFile}
            snippets={cannedResponseSnippets}
            maxHeight={COMPOSER_MAX_HEIGHT}
            footerActions={showEmailRecipients ? (
              <CommentEmailRecipientsControl
                idPrefix={compId}
                variant="toggle"
                value={emailRecipients.draft}
                onChange={emailRecipients.setDraft}
                isInternal={isInternalToggle}
                disabled={isSubmitting}
                expanded={emailRecipients.expanded}
                onExpandedChange={emailRecipients.setExpanded}
              />
            ) : undefined}
            autoFocus
          />
        </Suspense>
        <div className="flex justify-end space-x-toolbar mt-fact">
          {isScheduleToggle ? (
            <Button
              id={`${compId}-add-comment-btn`}
              onClick={handleSubmitComment}
              disabled={isSubmitting || submitBlocked}
            >
              {isSubmitting ? tCore('common.loading', 'Loading...') : t('conversation.schedule', 'Schedule')}
            </Button>
          ) : (
            <CreateButton
              id={`${compId}-add-comment-btn`}
              onClick={handleSubmitComment}
              disabled={submitBlocked}
              busy={isSubmitting}
              label={t('conversation.addComment', 'Add comment')}
            />
          )}
          <Button
            id={`${compId}-cancel-comment-btn`}
            onClick={handleCancelComment}
            variant="outline"
            disabled={isSubmitting}
          >
            {tCore('common.cancel', 'Cancel')}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div {...withDataAutomationId({ id })} ref={conversationRef} className={`${styles['card']}`}>
      <div className="p-card">
        <div ref={headerAnchorRef} className="flex justify-between items-center mb-head">
          <h2 className="text-xl font-bold">{t('conversation.comments', 'Comments')}</h2>
          {!showEditor && !readOnly && (
            <CreateButton
              id={`${compId}-show-comment-editor-btn`}
              onClick={() => handleAddCommentClick('top')}
              label={t('conversation.addComment', 'Add comment')}
            />
          )}
        </div>
        {prepared.control}
        <StickyComposerDock
          id={`${compId}-composer-top`}
          side="top"
          visible={!readOnly && showEditor && editorPlacement === 'top'}
          expanded
        >
          <div className="p-tile">{composerBlock}</div>
        </StickyComposerDock>
        <CustomTabs
          tabs={tabContent}
          value={activeTab}
          tabStyles={tabStyles}
          onTabChange={onTabChange}
          extraContent={
            <button
              id={`${compId}-toggle-order-btn`}
              onClick={toggleCommentOrder}
              className="flex items-center gap-toolbar text-sm font-medium text-gray-500 hover:text-gray-700 border-b-2 border-transparent px-tile-x py-list-row ml-auto"
            >
              <ArrowUpDown className="w-4 h-4" />
              <span>{reverseOrder ? t('conversation.newestFirst', 'Newest first') : t('conversation.oldestFirst', 'Oldest first')}</span>
            </button>
          }
        />
        {/* Collapsed bar, once the header button is off-screen. Opens the
            composer right here rather than sending the reader back up. */}
        <StickyComposerDock
          id={`${compId}-composer-dock`}
          visible={!readOnly && (showEditor ? editorPlacement === 'bottom' : !headerAnchorVisible)}
          expanded={showEditor && editorPlacement === 'bottom'}
          placeholder={t('conversation.typeComment', 'Type your comment here...')}
          onExpand={() => handleAddCommentClick('bottom')}
        >
          <div className="p-tile">{composerBlock}</div>
        </StickyComposerDock>
      </div>
      <ConfirmationDialog
        id={`${compId}-clipboard-draft-cancel-dialog`}
        isOpen={composeUploadSession.showDraftCancelDialog}
        onClose={() => composeUploadSession.setShowDraftCancelDialog(false)}
        onConfirm={composeUploadSession.deleteTrackedDraftClipboardImages}
        onCancel={composeUploadSession.keepDraftClipboardImages}
        title={t('conversation.clipboardDraftCancelTitle', 'Pasted images detected')}
        message={t(
          'conversation.clipboardDraftCancelMessage',
          'This draft includes pasted images that were already uploaded as ticket documents. Keep them, or delete them permanently?'
        )}
        confirmLabel={t('conversation.deleteUploadedImages', 'Delete images')}
        thirdButtonLabel={t('conversation.keepUploadedImages', 'Keep images')}
        cancelLabel={t('common.continueEditing', 'Continue editing')}
        isConfirming={composeUploadSession.isDeletingDraftImages}
      />
      <CommentThreadDrawer<IComment>
        id={`${compId}-comment-thread-drawer`}
        isOpen={Boolean(openPanelThreadGroup) && (!sharing || !streamHidden)}
        onClose={existingCommentUploadSession.requestDiscard}
        group={openPanelThreadGroup}
        getCommentId={(comment) => comment.comment_id}
        renderComment={(comment) => renderCommentItem(comment)}
        canReply={!readOnly}
        replyParentCommentId={openPanelComment?.comment_id ?? null}
        replyRoomName={(parentCommentId) => `ticket-${ticket.ticket_id}-reply-${parentCommentId}`}
        initialInternal={Boolean(openPanelComment?.is_internal ?? openPanelThreadGroup?.root.is_internal)}
        showInternalToggle={false}
        uploadFile={existingCommentUploadSession.uploadFile}
        replyFooterActions={showReplyEmailRecipients(openPanelComment ?? openPanelThreadGroup?.root) ? (
          <>
            <CommentEmailRecipientsControl
              idPrefix={`${compId}-comment-thread-drawer`}
              variant="toggle"
              value={replyEmailRecipients.draft}
              onChange={replyEmailRecipients.setDraft}
              expanded={replyEmailRecipients.expanded}
              onExpandedChange={replyEmailRecipients.setExpanded}
            />
            <CommentEmailRecipientsControl
              idPrefix={`${compId}-comment-thread-drawer`}
              variant="rows"
              value={replyEmailRecipients.draft}
              onChange={replyEmailRecipients.setDraft}
              expanded={replyEmailRecipients.expanded}
              onExpandedChange={replyEmailRecipients.setExpanded}
              searchSuggestions={searchEmailRecipients}
            />
          </>
        ) : undefined}
        replySubmitDisabled={
          showReplyEmailRecipients(openPanelComment ?? openPanelThreadGroup?.root)
          && replyEmailRecipients.hasErrors
        }
        onSubmitReply={async ({ content, parentCommentId, isInternal }) => {
          if (existingCommentUploadSession.isUploading) return;
          const success = await onAddReplyComment?.(
            content,
            parentCommentId,
            isInternal,
            isInternal ? undefined : replyEmailRecipients.payload,
          );
          if (success) {
            replyEmailRecipients.reset();
            existingCommentUploadSession.resetDraftTracking();
            closeCommentThreadPanel();
          }
        }}
      />
    </div>
  );
};

export default TicketConversation;
