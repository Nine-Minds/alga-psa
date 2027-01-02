'use client';

import { toast } from 'react-hot-toast';
import { CommentAudienceSelect, audienceIsInternal, defaultAudienceAmong, nativeComposerAudiences, useComposerAudiences, useDefaultComposerAudience, usePreferredComposerAudience, type ComposerAudience } from '../CommentAudienceControl';
import React, { use, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import type { PartialBlock } from '@blocknote/core';
import { Activity, AlertTriangle, ArrowDownUp, CheckCircle, Clock, Lock, MessageSquare, MessageSquarePlus, PencilLine, Timer } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import RichTextEditorSkeleton from '@alga-psa/ui/components/skeletons/RichTextEditorSkeleton';
import { buildCommentThreadGroups, HybridThreadNode, type CommentThreadGroup } from '@alga-psa/ui/components';
import InlineReplyComposer from '@alga-psa/ui/components/InlineReplyComposer';
import { COMPOSER_MAX_HEIGHT } from '@alga-psa/ui/components/composerSizing';
import { useRegisterDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context/UnsavedChangesContext';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { ClampedContent } from '@alga-psa/ui/components/ClampedContent';
import StickyComposerDock from '@alga-psa/ui/components/StickyComposerDock';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useDialogSubmitShortcut, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { searchUsersForMentions } from '@alga-psa/user-composition/actions';
import type { IAggregatedReaction, IComment, TicketCommentTimeEntryInput } from '@alga-psa/types';
import { useCannedResponseSnippets } from '../../cannedResponses/useCannedResponseSnippets';
import CommentItem from '../CommentItem';
import { CommentTimeLogControl, useCommentTimeLog } from '../CommentTimeLogControl';
import type { OnPreparedDraftPublished } from '../useAddTicketComment';
import { usePreparedDraftPrefill, type PreparedDraftPrefill } from '../conversation/usePreparedDraftPrefill';
import { TicketConversationViewContext } from '../TicketConversationViewContext';
import { useFocusComment, type FocusCommentRequest } from '../useFocusComment';
import { DEFAULT_BLOCK } from '../TicketConversation';
import {
  CommentEmailRecipientsControl,
  useCommentEmailRecipientSuggestions,
  useCommentEmailRecipientsDraft,
  type CommentEmailRecipientsPayload,
} from '../CommentEmailRecipientsControl';
import { useTicketRichTextUploadSession } from '../useTicketRichTextUploadSession';
import type { TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';
import { useTicketDataSource } from '../TicketDataSourceContext';
import { setTicketLayoutPreference } from '../../../actions/ticketLayoutPreference';
import {
  toggleCommentReaction,
  getCommentsReactionsBatch,
} from '../../../actions/comment-actions/commentReactionActions';
import { resolveCommentAuthor, type CommentUserAuthor, type CommentContactAuthor } from '../../../lib/commentAuthorResolution';
import { ticketActivityAttribution } from '../../../lib/ticketActivityAttribution';
import { isTicketOpenerComment } from '../../../lib/ticketOpenerComment';
import { contactGroupNotifiedLabel } from '../../../lib/contactGroupNotifiedLabel';
import type { TicketReactionsBootstrap } from '../../../lib/ticketScreenBootstrap';
import { filterHiddenNoiseComments } from '../../../lib/commentNoise';
import { BentoTile, BentoTileEmpty, BentoTileEmptyScope } from '@alga-psa/ui/components/bento/BentoTile';
import { Badge } from '@alga-psa/ui/components/Badge';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from '../TicketNotificationSuppressionControl';
import { useDefaultNotificationSuppression } from '../../../lib/notificationSuppressionDefaults';
import { dateToWallTimeString, getUserTimeZone, workedMinutes, zonedWallTimeToUtc } from '@alga-psa/core';

const TextEditor = dynamic(() => import('@alga-psa/ui/editor').then((mod) => mod.TextEditor), {
  loading: () => <RichTextEditorSkeleton height="120px" />,
  ssr: false,
});

import {
  laneForEntryType,
  sortTimelineNodes,
  laneCounts,
  filterByLane,
  isReplyEchoEvent,
  dayLabel,
  shouldLeaveRepliesForFocus,
  type Lane,
  type LaneFilter,
} from './timelineHelpers';
import { bundleMembershipWording, describeFieldChangeValue, foldFieldChangeText, watcherDisplay } from '../timelineFieldValue';
import { isOpenerOnlyThreadGroup } from '../../../lib/ticketOpenerComment';
import { describeSlaTimelineEvent, isSlaCorrection } from '../../../lib/slaTimelineEvents';

export type AggregatedChildClientComment = IComment & {
  child_ticket_id?: string;
  child_ticket_number?: string;
  child_ticket_title?: string;
  child_client_name?: string;
};

interface TimelineNode {
  key: string;
  lane: Lane;
  occurredAt: string;
  sortId: string;
  comment?: IComment;
  externalComment?: AggregatedChildClientComment;
  entry?: TicketTimelineEntry;
  excludeFromReplies?: boolean;
  /** A reply threaded under the opener, shown on the spine only under the Replies filter. */
  promotedChild?: boolean;
}

interface BentoTimelineTileProps {
  id: string;
  ticketId: string;
  conversations: IComment[];
  /** Read-only client replies aggregated from bundled child tickets (master view only). */
  externalComments?: AggregatedChildClientComment[];
  userMap: Record<string, CommentUserAuthor>;
  contactMap: Record<string, CommentContactAuthor>;
  contactFirstName?: string | null;
  ticketCreatedAt?: string | null;
  /** Bumped by the parent whenever a save/comment lands so the stream refetches. */
  refreshKey?: number | string;
  initialOrder?: 'asc' | 'desc';
  // Composer plumbing — same pipeline TicketConversation uses.
  editorKey: number;
  prefill?: PreparedDraftPrefill;
  defaultReplyInternal?: boolean;
  isSubmitting?: boolean;
  onNewCommentContentChange: (content: PartialBlock[]) => void;
  onAddNewComment: (
    isInternal: boolean,
    isResolution: boolean,
    statusAfterPostingId?: string | null,
    options?: TicketNotificationSuppressionValue,
    schedule?: { publishAt: string; timeZone: string } | null,
    emailRecipients?: CommentEmailRecipientsPayload,
    audienceId?: ComposerAudience | null,
    timeEntry?: TicketCommentTimeEntryInput,
    onPreparedDraftPublished?: OnPreparedDraftPublished,
  ) => Promise<boolean>;
  /**
   * Every status of the ticket's board (open and closed), minus the current
   * one. Backs the composer's "status after posting" picker; a closed pick
   * takes the resolution-close path, exactly as the conversation view's
   * picker does.
   */
  statusAfterPostingOptions?: { value: string; label: string; is_closed?: boolean }[];
  /** Threaded reply pipeline (same handler the conversation view gets). */
  onAddReplyComment?: (
    content: PartialBlock[],
    parentCommentId: string,
    isInternal: boolean,
    emailRecipients?: CommentEmailRecipientsPayload,
  ) => Promise<boolean>;
  /** Server-started non-comment timeline entries; resolved via use() so the tile suspends into its skeleton. */
  initialEntries?: Promise<TicketTimelineEntry[]>;
  /** Server-started reactions batch (decoration; resolved in an effect, never suspends). */
  initialReactions?: Promise<TicketReactionsBootstrap>;
  // Comment affordances (reactions, edit, delete) — same handlers the
  // conversation view receives from TicketDetails.
  currentUser?: { id: string; name: string; email?: string } | null;
  isEditing: boolean;
  currentComment: IComment | null;
  onContentChange: (content: PartialBlock[]) => void;
  onSaveComment: (updates: Partial<IComment>) => void;
  onCloseEdit: () => void;
  onEditComment: (comment: IComment) => void;
  onDeleteComment: (comment: IComment) => void;
  reactionRefreshVersion?: number;
  canViewCommentMetadataDebug?: boolean;
  onClipboardImageUploaded?: () => void;
  uploadTicketAttachmentAction?: (
    formData: FormData,
    params: { userId: string; ticketId: string }
  ) => Promise<any>;
  deleteDraftTicketAttachmentImagesAction?: (input: {
    ticketId: string;
    documentIds: string[];
  }) => Promise<{ deletedDocumentIds: string[]; failures: Array<{ documentId: string; reason: string }> }>;
  resolveTicketAttachmentViewUrl?: (document: { document_id?: string; file_id?: string }) => string;
  /** Opt-in per-comment Cc/Bcc on public replies (MSP only). */
  allowEmailRecipients?: boolean;
  /** The ticket's client, used to rank its contacts first in suggestions. */
  clientId?: string | null;
  /** The viewer may log time with a comment (`time_entry:create` on a screen that shows time). */
  canLogTimeWithComment?: boolean;
  /** Minutes this ticket has been on screen, suggested when the author logs time. */
  getSuggestedMinutes?: () => number;
  /** Opens a time entry logged with one of the viewer's own comments. */
  onOpenTimeEntry?: (entryId: string) => void;
  focusComment?: FocusCommentRequest | null;
  className?: string;
}

const NO_STATUS_CHANGE = '__no_status_change__';

type FormatDate = (date: Date | string, options?: Intl.DateTimeFormatOptions) => string;

// The clock is 12h or 24h by COUNTRY, not by reading language, so this goes
// through the central formatter rather than handing the locale tag to Intl.
function formatClock(iso: string, formatDate: FormatDate): string {
  return formatDate(new Date(iso), { hour: 'numeric', minute: '2-digit' });
}

function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

// Theme-aware classification chip; the Badge component renders a `div`, which
// is invalid inside the timeline row's `<p>`, so this mirrors its token classes.
function billabilityChipClasses(isBillable: boolean): string {
  return isBillable
    ? 'border-[rgb(var(--badge-success-border))] bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))]'
    : 'border-[rgb(var(--badge-default-border))] bg-[rgb(var(--badge-default-bg))] text-[rgb(var(--badge-default-text))]';
}

type Translator = (key: string, ...args: [fallback: string] | [fallback: string, opts: Record<string, unknown>]) => string;

// English defaults for the curated ticket fields the activity log can change,
// keyed by the field name after stripping a trailing `_id`. Unknown fields fall
// back to a humanized version of the raw token so nothing ever breaks.
const TIMELINE_FIELD_LABELS: Record<string, string> = {
  title: 'title',
  status: 'status',
  priority: 'priority',
  assigned_to: 'assignee',
  assigned_team: 'team',
  board: 'board',
  category: 'category',
  subcategory: 'subcategory',
  client: 'client',
  contact_name: 'contact',
  contact: 'contact',
  contact_group: 'contact group',
  due_date: 'due date',
  response_state: 'response state',
  closed_at: 'closed date',
  closed_by: 'closed by',
  url: 'URL',
  master_ticket: 'bundle master',
  location: 'location',
  itil_impact: 'ITIL impact',
  itil_urgency: 'ITIL urgency',
  description: 'description',
};

// English defaults for the TICKET_* activity event types, keyed by the name
// after stripping the `TICKET_` prefix and lowercasing.
const TIMELINE_EVENT_LABELS: Record<string, string> = {
  created: 'created',
  updated: 'updated',
  status_changed: 'status changed',
  closed: 'closed',
  reopened: 'reopened',
  priority_changed: 'priority changed',
  assigned: 'assigned',
  unassigned: 'unassigned',
  board_moved: 'board moved',
  response_state_changed: 'response state changed',
  comment_added: 'comment added',
  comment_updated: 'comment updated',
  internal_note_added: 'internal note added',
  customer_replied: 'customer replied',
  message_added: 'message added',
  document_attached: 'document attached',
  document_removed: 'document removed',
  inbound_email_received: 'inbound email received',
  bundle_reopened: 'bundle reopened',
  bundle_membership_changed: 'bundle membership changed',
  checklist_item_completed: 'checklist item completed',
  checklist_item_uncompleted: 'checklist item uncompleted',
  checklist_template_applied: 'checklist template applied',
  close_rules_overridden: 'close rules overridden',
  close_rules_bypassed: 'close rules bypassed',
  auto_close_warning_sent: 'auto-close warning sent',
  watcher_added: 'watcher added',
  watcher_paused: 'watcher paused',
  watcher_resumed: 'watcher resumed',
  watcher_removed: 'watcher removed',
};

/** Localized label for a changed ticket field; humanizes unknown tokens. */
function fieldLabel(field: string, t: Translator): string {
  const normalized = field.replace(/_id$/, '');
  const known = TIMELINE_FIELD_LABELS[normalized];
  if (known) return t(`bento.timeline.field.${normalized}`, known);
  return normalized.replace(/_/g, ' ');
}

/** Localized label for a TICKET_* event type; humanizes unknown tokens. */
function eventLabel(eventType: string, t: Translator): string {
  const normalized = eventType.replace(/^TICKET_/, '').toLowerCase();
  const known = TIMELINE_EVENT_LABELS[normalized];
  if (known) return t(`bento.timeline.event.${normalized}`, known);
  return normalized.replace(/_/g, ' ');
}

const WATCHER_EVENT_WORDING: Record<string, { key: string; fallback: string }> = {
  TICKET_WATCHER_ADDED: { key: 'bento.timeline.watcherAdded', fallback: '{{actor}} added {{watcher}} to the watch list' },
  TICKET_WATCHER_PAUSED: { key: 'bento.timeline.watcherPaused', fallback: '{{actor}} paused {{watcher}} on the watch list' },
  TICKET_WATCHER_RESUMED: { key: 'bento.timeline.watcherResumed', fallback: '{{actor}} resumed {{watcher}} on the watch list' },
  TICKET_WATCHER_REMOVED: { key: 'bento.timeline.watcherRemoved', fallback: '{{actor}} removed {{watcher}} from the watch list' },
};

/** Compact one-line description of a system (activity) entry. */
export function describeSystemEntry(entry: TicketTimelineEntry, t: Translator, formatDate?: FormatDate): string {
  const activity = entry.activity;
  if (!activity) return t('bento.timeline.ticketUpdated', 'Ticket updated');
  const actor = ticketActivityAttribution(activity) || t('bento.timeline.systemActor', 'System');

  if (activity.event_type === 'TICKET_CONTACT_GROUP_NOTIFIED') {
    return contactGroupNotifiedLabel(activity, (key, { defaultValue, ...options }) => t(key, defaultValue, options));
  }

  // Bundle propagation carries its own outcome in `details`; a bare event label
  // ("bundle status propagated") cannot say whether children were touched.
  // Mirrors TicketActivityTimeline.describeActivity.
  // LEVERAGE: pattern propagation-event-labels — this branch duplicates the
  // TICKET_BUNDLE_STATUS_PROPAGATED wording in TicketActivityTimeline.tsx; the
  // two timeline renderers could share one event-label function.
  if (activity.event_type === 'TICKET_BUNDLE_STATUS_PROPAGATED') {
    const details = (activity.details ?? {}) as {
      action?: string;
      propagated?: boolean;
      child_ticket_ids?: string[];
    };
    if (details.propagated === false) {
      return t(
        'bento.timeline.bundleStatusNotPropagated',
        '{{actor}} changed the bundle master status (children not updated)',
        { actor },
      );
    }
    const count = details.child_ticket_ids?.length ?? 0;
    return details.action === 'reopen'
      ? t(
          'bento.timeline.bundleStatusReopened',
          '{{actor}} reopened the bundle master and {{count}} child ticket(s)',
          { actor, count },
        )
      : t(
          'bento.timeline.bundleStatusClosed',
          '{{actor}} closed the bundle master and {{count}} child ticket(s)',
          { actor, count },
        );
  }

  // Duplicate events name the other ticket. Missing/empty number falls through to
  // the generic event label. Mirrors TicketActivityTimeline.describeActivity.
  // String literals, not TICKET_ACTIVITY_EVENT: that constant is only exported from
  // the shared ticketActivity index, which also pulls in server-only writers.
  // LEVERAGE: pattern duplicate-event-labels — these branches duplicate the
  // TICKET_DUPLICATED_FROM/TO wording in TicketActivityTimeline.tsx; same shared
  // event-label function as propagation-event-labels would cover both.
  if (activity.event_type === 'TICKET_CREATED_FROM_TEMPLATE') {
    const details = (activity.details ?? {}) as { template_name?: string | null };
    const name = details.template_name?.trim();
    if (name) {
      return t('bento.timeline.createdFromTemplate', '{{actor}} created this ticket from template "{{name}}"', { actor, name });
    }
  }
  if (activity.event_type === 'TICKET_DUPLICATED_FROM') {
    const details = (activity.details ?? {}) as { source_ticket_number?: string | number | null };
    const number = details.source_ticket_number == null ? '' : String(details.source_ticket_number).trim();
    if (number) {
      return t(
        'bento.timeline.duplicatedFrom',
        '{{actor}} created this ticket as a duplicate of #{{number}}',
        { actor, number },
      );
    }
  }
  if (activity.event_type === 'TICKET_DUPLICATED_TO') {
    const details = (activity.details ?? {}) as { duplicate_ticket_number?: string | number | null };
    const number = details.duplicate_ticket_number == null ? '' : String(details.duplicate_ticket_number).trim();
    if (number) {
      return t(
        'bento.timeline.duplicatedTo',
        '{{actor}} duplicated this ticket as #{{number}}',
        { actor, number },
      );
    }
  }

  // Watcher events name the person as recorded on the row (name, else email), never an ID.
  const watcherEvent = WATCHER_EVENT_WORDING[activity.event_type];
  if (watcherEvent) {
    const watcher = watcherDisplay(activity.details) ?? t('bento.timeline.watcherFallback', 'a watcher');
    return t(watcherEvent.key, watcherEvent.fallback, { actor, watcher });
  }

  // A bundle move names the master by ticket number ("added to bundle under T-1001").
  const bundleMove = bundleMembershipWording(activity.changes, activity.details);
  if (bundleMove) {
    const other = t('bento.timeline.bundleMasterFallback', 'another ticket');
    switch (bundleMove.kind) {
      case 'joined':
        return t('bento.timeline.bundleJoined', '{{actor}} added this ticket to the bundle under {{master}}', { actor, master: bundleMove.to ?? other });
      case 'left':
        return t('bento.timeline.bundleLeft', '{{actor}} removed this ticket from the bundle (was under {{master}})', { actor, master: bundleMove.from ?? other });
      case 'promoted':
        return t('bento.timeline.bundlePromoted', '{{actor}} made this ticket the bundle master (was under {{master}})', { actor, master: bundleMove.from ?? other });
      default:
        return t('bento.timeline.bundleMasterChanged', '{{actor}} changed the bundle master from {{from}} to {{to}}', { actor, from: bundleMove.from ?? other, to: bundleMove.to ?? other });
    }
  }

  const changes = activity.changes ?? {};
  const dateFormatter = formatDate
    ? (date: Date) => formatDate(date, { year: 'numeric', month: 'short', day: 'numeric' })
    : undefined;
  const changeLines = Object.entries(changes).map(([field, change]) => {
    const fieldName = fieldLabel(field, t);
    if (field === 'description') {
      return t('bento.timeline.descriptionEdited', '{{actor}} edited the description', { actor });
    }
    const text = describeFieldChangeValue(field, change, dateFormatter);
    return foldFieldChangeText(text, {
      value: ({ from, to }) => from != null
        ? t('bento.timeline.fieldChanged', '{{actor}} changed {{field}}: {{from}} → {{to}}', { actor, field: fieldName, from, to })
        : t('bento.timeline.fieldSet', '{{actor}} set {{field}} to {{to}}', { actor, field: fieldName, to }),
      cleared: () => t('bento.timeline.fieldCleared', '{{actor}} cleared {{field}}', { actor, field: fieldName }),
      plain: () => t('bento.timeline.fieldChangedPlain', '{{actor}} changed {{field}}', { actor, field: fieldName }),
    });
  });
  const eventName = eventLabel(activity.event_type, t);
  return changeLines.length > 0
    ? changeLines.join(', ')
    : t('bento.timeline.actorEvent', '{{actor}} · {{eventName}}', { actor, eventName });
}

/** Timeline spine pins. Defined once so the palette-class ceiling does not grow when lanes reuse a colour. */
const PIN_RESOLVED = 'bg-green-50 dark:bg-green-500/15 ring-green-200 dark:ring-green-500/40 text-green-600 dark:text-green-400';
const PIN_INTERNAL = 'bg-amber-50 dark:bg-amber-500/15 ring-amber-200 dark:ring-amber-500/40 text-amber-600 dark:text-amber-400';
const PIN_BREACH = 'bg-red-50 dark:bg-red-500/15 ring-red-200 dark:ring-red-500/40 text-red-600 dark:text-red-400';

/** Lane border-color classes for a comment (client / internal / resolution). */
function commentAccentClasses(comment: IComment | undefined): string {
  if (!comment) return '';
  if (comment.is_resolution) return 'border-green-400 dark:border-green-500/50';
  if (comment.is_internal) return 'border-amber-400 dark:border-amber-500/50';
  return 'border-[rgb(var(--color-secondary-400))]';
}

/**
 * Per-entry spine pin + lane accent. The pin (a small ringed circle on the
 * timeline spine) carries the lane colour and icon; `accent` is border-color
 * classes passed into the comment card so its full border tints to the lane.
 */
function laneVisual(node: TimelineNode): { pin: string; icon: React.ReactNode; accent: string } {
  const iconCls = 'h-3 w-3';
  if (node.lane === 'reply') {
    const comment =
      node.comment ??
      (node.externalComment
        ? { ...node.externalComment, is_internal: false, is_resolution: false }
        : undefined);
    const accent = commentAccentClasses(comment);
    if (comment?.is_resolution) {
      return {
        pin: PIN_RESOLVED,
        icon: <CheckCircle className={iconCls} />,
        accent,
      };
    }
    if (comment?.is_internal) {
      return {
        pin: PIN_INTERNAL,
        icon: <Lock className={iconCls} />,
        accent,
      };
    }
    return {
      pin: 'chip-secondary ring-[rgb(var(--color-secondary-200))] dark:ring-[rgb(var(--color-secondary-400)/0.4)]',
      icon: <MessageSquare className={iconCls} />,
      accent,
    };
  }
  if (node.lane === 'time') {
    return {
      pin: 'chip-primary ring-[rgb(var(--color-primary-200))] dark:ring-[rgb(var(--color-primary-400)/0.4)]',
      icon: <Clock className={iconCls} />,
      accent: '',
    };
  }
  if (node.lane === 'alert') {
    return {
      pin: PIN_BREACH,
      icon: <AlertTriangle className={iconCls} />,
      accent: '',
    };
  }
  const slaEvent = node.entry?.slaEvent;
  if (slaEvent) {
    // A correction is a person's decision and reads as one; alerts and recorded outcomes keep the
    // SLA engine's tone, a breach in the same red as the alert the technician received.
    if (isSlaCorrection(slaEvent)) {
      return {
        pin: PIN_INTERNAL,
        icon: <PencilLine className={iconCls} />,
        accent: '',
      };
    }
    const breached = slaEvent.alert?.type === 'breach' || slaEvent.outcome?.met === false;
    return {
      pin: breached
        ? PIN_BREACH
        : 'bg-[rgb(var(--color-border-100))] ring-[rgb(var(--color-border-200))] text-[rgb(var(--color-text-500))]',
      icon: <Timer className={iconCls} />,
      accent: '',
    };
  }
  return {
    pin: 'bg-[rgb(var(--color-border-100))] ring-[rgb(var(--color-border-200))] text-[rgb(var(--color-text-500))]',
    icon: <Activity className={iconCls} />,
    accent: '',
  };
}

export function BentoTimelineTile({
  id,
  ticketId,
  conversations,
  externalComments = [],
  userMap,
  contactMap,
  contactFirstName,
  ticketCreatedAt,
  refreshKey = 0,
  initialOrder = 'asc',
  editorKey,
  prefill,
  defaultReplyInternal = false,
  isSubmitting,
  onNewCommentContentChange,
  onAddNewComment,
  statusAfterPostingOptions = [],
  onAddReplyComment,
  initialEntries,
  initialReactions,
  currentUser,
  isEditing,
  currentComment,
  onContentChange,
  onSaveComment,
  onCloseEdit,
  onEditComment,
  onDeleteComment,
  reactionRefreshVersion = 0,
  canViewCommentMetadataDebug,
  onClipboardImageUploaded,
  uploadTicketAttachmentAction,
  deleteDraftTicketAttachmentImagesAction,
  resolveTicketAttachmentViewUrl,
  allowEmailRecipients = false,
  clientId,
  canLogTimeWithComment = false,
  getSuggestedMinutes,
  onOpenTimeEntry,
  focusComment,
  className,
}: BentoTimelineTileProps) {
  const { t } = useTranslation('features/tickets');
  const { t: tCommon } = useTranslation('common');
  const cannedResponseSnippets = useCannedResponseSnippets(ticketId, true);
  const dataSource = useTicketDataSource();
  // The timeline reads through the data source (a shared ticket never reads the home tenant) and a read-only screen has no composer.
  const { getTicketTimelineEntries } = dataSource.activity;
  const readOnly = dataSource.screen.readOnly === true;
  const { locale } = useFormatters();
  // dayLabel runs at module scope: without these it formats in the browser's
  // locale and hardcodes an English "Today".
  const dayLabelOptions = useMemo(
    () => ({ locale, todayLabel: tCommon('time.today', 'Today') }),
    [locale, tCommon],
  );
  const laneFilters = useMemo<{ value: LaneFilter; label: string }[]>(
    () => [
      { value: 'everything', label: t('bento.timeline.filterEverything', 'Everything') },
      { value: 'reply', label: t('bento.timeline.filterReplies', 'Replies') },
      { value: 'time', label: t('bento.timeline.filterTime', 'Time') },
      { value: 'system', label: t('bento.timeline.filterSystem', 'System') },
      { value: 'alert', label: t('bento.timeline.filterAlerts', 'Alerts') },
    ],
    [t],
  );
  // Server-started entries resolve via use(): first paint streams in behind
  // the tile's <Suspense> skeleton with no client request.
  const initialSystemEntries = initialEntries ? use(initialEntries) : null;
  const [systemEntries, setSystemEntries] = useState<TicketTimelineEntry[]>(initialSystemEntries ?? []);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const skipFirstEntriesFetch = useRef(Boolean(initialEntries));
  const skipFirstReactionsFetch = useRef(Boolean(initialReactions));
  const { hidden: streamHidden, focus: linkedComment, prefill: navigatorPrefill, shareDialogOpen } = useContext(TicketConversationViewContext);
  const focusedComment = streamHidden ? null : linkedComment ?? focusComment;
  const [filter, setFilter] = useState<LaneFilter>('everything');
  const [order, setOrder] = useState<'asc' | 'desc'>(initialOrder);
  // One-off Cc/Bcc for the comment being composed; separate drafts for the
  // main composer and the inline reply.
  const emailRecipients = useCommentEmailRecipientsDraft();
  const replyEmailRecipients = useCommentEmailRecipientsDraft();
  const searchEmailRecipients = useCommentEmailRecipientSuggestions(clientId);
  // Visibility and resolution are independent, same as the legacy composer: an
  // internal note can also be the resolution.
  const [composerVisibility, setComposerVisibility] = useState<'client' | 'internal'>(defaultReplyInternal ? 'internal' : 'client');
  // Shared tickets, co_managed workspaces and seat tickets replace the Client/Internal lane switch with an
  // audience choice. The data source's conversation config decides, never a tenant-wide capability.
  const configuredAudiences = useComposerAudiences();
  // The audience a fresh composer starts on: the data source's default, else the narrowest it offers.
  const defaultAudience = useDefaultComposerAudience();
  const preferredAudience = usePreferredComposerAudience();
  const [composerAudience, setComposerAudience] = useState<ComposerAudience | null>(defaultAudience);
  const [isResolutionToggle, setIsResolutionToggle] = useState(false);
  // "Status after posting": any status of the board, open or closed. A closed
  // pick takes over the resolution-close path (auto-enables the resolution
  // toggle); an open pick rides along with the comment on its own.
  const [statusAfterPostingId, setStatusAfterPostingId] = useState<string>(NO_STATUS_CHANGE);
  // A pick can outlive the options it was made from: the ticket's board can move
  // mid-draft (from this screen or a remote update), and a live-edit conflict or
  // a bundle lock empties the list outright. Every reader below goes through the
  // current options, so a status the screen no longer offers counts as "no
  // status change" instead of being sent — the server would refuse it inside the
  // comment's own transaction and take the comment down with it.
  const selectedStatusAfterPostingOption = useMemo(
    () => statusAfterPostingOptions.find((option) => option.value === statusAfterPostingId),
    [statusAfterPostingOptions, statusAfterPostingId]
  );
  const statusAfterPostingSelection = selectedStatusAfterPostingOption ? statusAfterPostingId : NO_STATUS_CHANGE;
  const showTimeLog = canLogTimeWithComment && !readOnly && dataSource.capabilities.commentTimeEntry;
  const timeLog = useCommentTimeLog(showTimeLog);
  const resetTimeLog = timeLog.reset;
  // A resolution closes the ticket through the native path, so it never offers
  // `shared_it` — and neither does a comment that carries a status change or time: a
  // `shared_it` message is written to the shared thread rather than this
  // ticket's own comment seam, which is the only path the status write travels.
  const composerNeedsNativeAudience = isResolutionToggle || statusAfterPostingSelection !== NO_STATUS_CHANGE || timeLog.isActive;
  const offeredAudiences = configuredAudiences == null ? [] : composerNeedsNativeAudience ? nativeComposerAudiences(configuredAudiences) : configuredAudiences;
  // The author's choice while it is offered; otherwise (none yet, audiences still loading, or a resolution that
  // narrowed the list) the default among what is offered. The author's choice is kept for when it is offered again.
  const chosenAudience = composerAudience != null && offeredAudiences.includes(composerAudience)
    ? composerAudience : defaultAudienceAmong(offeredAudiences, preferredAudience);
  // Fail closed: only when nothing at all is offered.
  const audienceMissing = configuredAudiences != null && chosenAudience == null;
  // The lane follows the audience actually shown, including a fallen-back default.
  useEffect(() => {
    if (configuredAudiences != null && chosenAudience != null) setComposerVisibility(audienceIsInternal(chosenAudience) ? 'internal' : 'client');
  }, [configuredAudiences, chosenAudience]);
  const handleAudienceChange = useCallback((next: ComposerAudience) => {
    setComposerAudience(next);
    setComposerVisibility(audienceIsInternal(next) ? 'internal' : 'client');
  }, []);
  const [isScheduleToggle, setIsScheduleToggle] = useState(false);
  const [scheduledPublishAt, setScheduledPublishAt] = useState<Date | undefined>(undefined);
  useEffect(() => {
    if (composerVisibility === 'internal') {
      setIsScheduleToggle(false);
      setScheduledPublishAt(undefined);
    }
  }, [composerVisibility]);
  const scheduledInstant = useMemo(() => {
    if (!isScheduleToggle || !scheduledPublishAt) return null;
    try {
      return zonedWallTimeToUtc(dateToWallTimeString(scheduledPublishAt), getUserTimeZone());
    } catch {
      return null;
    }
  }, [isScheduleToggle, scheduledPublishAt]);
  const isClientComposer = composerVisibility === 'client';
  const scheduleIsValid = !isClientComposer || !isScheduleToggle || Boolean(scheduledInstant && scheduledInstant.getTime() > Date.now());
  const [hasDraft, setHasDraft] = useState(false);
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
  const handleStatusAfterPostingChange = useCallback((value: string) => {
    setStatusAfterPostingId(value);
    if (isClosedStatusValue(value)) {
      setIsResolutionToggle(true);
    }
  }, [isClosedStatusValue]);
  // Turning resolution off drops a closed pick with it: closed statuses only
  // ever reach the server through the resolution-close path.
  const applyResolutionToggle = useCallback((checked: boolean) => {
    setIsResolutionToggle(checked);
    if (!checked) {
      setStatusAfterPostingId((current) => (isClosedStatusValue(current) ? NO_STATUS_CHANGE : current));
    }
  }, [isClosedStatusValue]);
  // A scheduled comment publishes later, so neither a status nor time can ride
  // with it; both controls are disabled while scheduling and any pick is dropped
  // here rather than silently ignored at send time.
  const handleScheduleToggleChange = useCallback((checked: boolean) => {
    setIsScheduleToggle(checked);
    if (checked) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
    }
  }, [resetTimeLog]);
  const [reactionsMap, setReactionsMap] = useState<Record<string, IAggregatedReaction[]>>({});
  const [reactionUserNames, setReactionUserNames] = useState<Record<string, string>>({});
  // Threading: which comment currently has its inline reply composer open.
  const [replyingToCommentId, setReplyingToCommentId] = useState<string | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  // Composer is collapsed until asked for. Both slots are sticky, so a
  // half-typed draft follows the reader down a long timeline either way.
  const [showComposer, setShowComposer] = useState(false);
  // Whether the open composer holds text a reader would be upset to lose. Unlike
  // hasDraft (which only gates Send and never resets on clearing), this tracks the
  // editor's current content. It lives here, not in a slot, so it covers both the
  // top slot and the bottom dock, which render the same composer.
  const [composeHasContent, setComposeHasContent] = useState(false);
  // LEVERAGE: pattern composer-dirty-guard — track hasEditorContent(content) + useRegisterDismissGuard + useRegisterUnsavedChanges; same shape as TicketConversation and InlineReplyComposer
  useRegisterDismissGuard(showComposer && composeHasContent);
  useRegisterUnsavedChanges(`${id}-compose`, showComposer && composeHasContent);
  const [composerPlacement, setComposerPlacement] = useState<'top' | 'bottom'>('top');
  // Proxy for "the tile header is still on screen" — the header itself lives
  // inside BentoTile, so the filter row directly beneath it is the sentinel.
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

  const openComposer = useCallback((placement: 'top' | 'bottom') => {
    if (configuredAudiences != null) {
      if (!showComposer) { setComposerAudience(defaultAudience); setComposerVisibility(audienceIsInternal(defaultAudience) ? 'internal' : 'client'); }
    } else if (!showComposer && defaultReplyInternal) setComposerVisibility('internal');
    setComposerPlacement(placement);
    setShowComposer(true);
  }, [showComposer, defaultReplyInternal, configuredAudiences, defaultAudience]);

  const { deleteDocument } = useDocumentsCrossFeature();
  const prepared = usePreparedDraftPrefill({
    id, editorKey, prefill: !readOnly && !streamHidden ? prefill ?? navigatorPrefill : undefined,
    hasContent: showComposer && composeHasContent,
    disabled: isSubmitting,
    scheduling: isScheduleToggle && isClientComposer,
    apply: (blocks) => {
      if (!showComposer) openComposer('top');
      onNewCommentContentChange(blocks);
      setHasDraft(true);
      setComposeHasContent(hasEditorContent(blocks));
    },
  });
  const { onPublished: onPreparedDraftPublished, reset: resetPrepared } = prepared;

  const composeUploadSession = useTicketRichTextUploadSession({
    commentAttachments: true,
    componentLabel: 'BentoTimelineTile-compose',
    ticketId,
    userId: currentUser?.id,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: () => {
      resetPrepared();
      onNewCommentContentChange(DEFAULT_BLOCK);
      setHasDraft(false); setComposeHasContent(false); setShowComposer(false); setIsScheduleToggle(false); setScheduledPublishAt(undefined);
      setIsResolutionToggle(false);
      // onDiscard runs only on a real discard (not on submit, not on "Continue editing"), so the host
      // can drop staged state (e.g. co-managed attach-picker files) that must not outlive a cancelled draft.
      dataSource.screen.onComposerCancel?.();
    },
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
    deleteDocumentFn: deleteDocument,
  });
  const editUploadSession = useTicketRichTextUploadSession({
    commentAttachments: true,
    componentLabel: 'BentoTimelineTile',
    ticketId,
    userId: currentUser?.id,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: () => { setReplyingToCommentId(null); onCloseEdit(); },
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
    deleteDocumentFn: deleteDocument,
  });

  // Reactions for all visible comments (same pattern as the conversation view).
  const commentIdsKey = useMemo(
    () => conversations.map((comment) => comment.comment_id).filter(Boolean).sort().join(','),
    [conversations],
  );
  useEffect(() => {
    if (!initialReactions) return;
    let cancelled = false;
    initialReactions.then(({ reactions, userNames }) => {
      if (cancelled) return;
      setReactionsMap(reactions);
      setReactionUserNames((prev) => ({ ...prev, ...userNames }));
    });
    return () => {
      cancelled = true;
    };
  }, [initialReactions]);

  useEffect(() => {
    if (skipFirstReactionsFetch.current) {
      skipFirstReactionsFetch.current = false;
      return;
    }
    const commentIds = commentIdsKey.split(',').filter(Boolean);
    if (commentIds.length === 0) return;
    getCommentsReactionsBatch(commentIds)
      .then(({ reactions, userNames }) => {
        setReactionsMap(reactions);
        setReactionUserNames((prev) => ({ ...prev, ...userNames }));
      })
      .catch((err) => console.error('[BentoTimelineTile] Failed to load reactions:', err));
  }, [commentIdsKey, reactionRefreshVersion]);

  const handleToggleReaction = useCallback(
    async (commentId: string, emoji: string) => {
      try {
        const reactionResult = await toggleCommentReaction(commentId, emoji);
      // A refused write (e.g. read-only workspace) comes back as a returned action error, not `{ added }`.
      if (isActionMessageError(reactionResult) || isActionPermissionError(reactionResult)) {
        toast.error(getErrorMessage(reactionResult));
        return;
      }
      const { added } = reactionResult;
        if (added && currentUser?.id && currentUser.name) {
          setReactionUserNames((prev) =>
            prev[currentUser.id] ? prev : { ...prev, [currentUser.id]: currentUser.name },
          );
        }
        setReactionsMap((prev) => {
          const existing = prev[commentId] || [];
          const idx = existing.findIndex((reaction) => reaction.emoji === emoji);
          const userId = currentUser?.id || '';
          if (idx === -1 && added) {
            return {
              ...prev,
              [commentId]: [...existing, { emoji, count: 1, userIds: [userId], currentUserReacted: true }],
            };
          }
          if (idx !== -1) {
            const reaction = existing[idx];
            if (added) {
              const updated = {
                ...reaction,
                count: reaction.count + 1,
                userIds: [...reaction.userIds, userId],
                currentUserReacted: true,
              };
              const next = [...existing];
              next[idx] = updated;
              return { ...prev, [commentId]: next };
            }
            if (reaction.count <= 1) {
              return { ...prev, [commentId]: existing.filter((_, i) => i !== idx) };
            }
            const updated = {
              ...reaction,
              count: reaction.count - 1,
              userIds: reaction.userIds.filter((id) => id !== userId),
              currentUserReacted: false,
            };
            const next = [...existing];
            next[idx] = updated;
            return { ...prev, [commentId]: next };
          }
          return prev;
        });
      } catch (err) {
        console.error('[BentoTimelineTile] Failed to toggle reaction:', err);
      }
    },
    [currentUser?.id, currentUser?.name],
  );

  useEffect(() => setOrder(initialOrder), [initialOrder]);

  useEffect(() => {
    if (skipFirstEntriesFetch.current) {
      skipFirstEntriesFetch.current = false;
      return;
    }
    let cancelled = false;
    getTicketTimelineEntries(ticketId, { order: 'asc', includeTimeEntries: true, includeAlerts: true, includeSlaEvents: true })
      .then((entries) => {
        if (cancelled) return;
        if (isActionMessageError(entries) || isActionPermissionError(entries)) {
          setSystemEntries([]);
          setFetchError(getErrorMessage(entries));
          return;
        }
        // Comments render from the richer local `conversations` payload; the
        // action's comment entries would duplicate them.
        setSystemEntries(entries.filter((entry) => entry.type !== 'comment'));
        setFetchError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setFetchError(err instanceof Error ? err.message : t('bento.timeline.loadError', 'Could not load the timeline'));
      });
    return () => {
      cancelled = true;
    };
  }, [ticketId, refreshKey, getTicketTimelineEntries]);

  // ---- Threading: nested threads anchored at their root on the spine ----
  // Same noise suppression as the conversation view: empty / reply-token-only
  // inbound-email comments stay out of the timeline.
  const threadGroups = useMemo(
    () =>
      buildCommentThreadGroups<IComment>({
        comments: filterHiddenNoiseComments(conversations, linkedComment?.commentId),
        getCommentId: (comment) => comment.comment_id,
        getThreadId: (comment) => comment.thread_id || comment.comment_id,
        getParentCommentId: (comment) => comment.parent_comment_id,
        getCreatedAt: (comment) => comment.created_at,
      }),
    [conversations, linkedComment?.commentId],
  );

  const groupByCommentId = useMemo(() => {
    const map = new Map<string, CommentThreadGroup<IComment>>();
    for (const group of threadGroups) {
      for (const comment of group.comments) {
        if (comment.comment_id) map.set(comment.comment_id, group);
      }
    }
    return map;
  }, [threadGroups]);

  const nodes = useMemo<TimelineNode[]>(() => {
    // Only thread roots occupy the spine; replies nest under their root via
    // HybridThreadNode. Each thread anchors at its root's timestamp.
    const commentNodes: TimelineNode[] = threadGroups.map((group) => ({
      key: `comment-${group.root.comment_id}`,
      lane: 'reply',
      occurredAt:
        typeof group.root.created_at === 'string'
          ? group.root.created_at
          : new Date(group.root.created_at as unknown as string).toISOString(),
      sortId: group.root.comment_id ?? '',
      comment: group.root,
      excludeFromReplies: isTicketOpenerComment(group.root),
    }));

    // Standalone read-only replies aggregated from bundled child tickets.
    // Never merged into master threadGroups or reaction fetches.
    const externalCommentNodes: TimelineNode[] = externalComments.map((extComment, index) => {
      const childId = extComment.child_ticket_id || 'unknown';
      const commentId = extComment.comment_id || `${extComment.created_at || ''}-${index}`;
      return {
        key: `ext-comment-${childId}-${commentId}`,
        lane: 'reply',
        occurredAt:
          typeof extComment.created_at === 'string'
            ? extComment.created_at
            : new Date(extComment.created_at as unknown as string).toISOString(),
        sortId: `ext-${childId}-${commentId}`,
        externalComment: extComment,
      };
    });

    // System events that only restate a reply ("message added") are dropped:
    // the reply is on the spine, and keeping them made lane counts disagree.
    const entryNodes: TimelineNode[] = systemEntries
      .filter((entry) => !isReplyEchoEvent(entry.activity?.event_type))
      .map((entry) => ({
      key: `${entry.type}-${entry.sortId}`,
      lane: laneForEntryType(entry.type),
      occurredAt: entry.occurredAt,
      sortId: entry.sortId,
      entry,
    }));

    return sortTimelineNodes([...commentNodes, ...externalCommentNodes, ...entryNodes], order);
  }, [threadGroups, externalComments, systemEntries, order]);

  // The Replies filter hides the opening email, so replies threaded under it go on the spine as their
  // own nodes there. Everything keeps them nested under the opener.
  const openerChildNodes = useMemo<TimelineNode[]>(
    () =>
      threadGroups
        .filter(({ root }) => isTicketOpenerComment(root))
        .flatMap((group) =>
          group.comments
            .filter((comment) => comment !== group.root && !isTicketOpenerComment(comment))
            .map((comment) => ({
              key: `comment-${comment.comment_id}`,
              lane: 'reply' as const,
              occurredAt:
                typeof comment.created_at === 'string'
                  ? comment.created_at
                  : new Date(comment.created_at as unknown as string).toISOString(),
              sortId: comment.comment_id ?? '',
              comment,
              promotedChild: true,
            })),
        ),
    [threadGroups],
  );

  const counts = useMemo(() => {
    const base = laneCounts(nodes);
    return { ...base, reply: base.reply + openerChildNodes.length };
  }, [nodes, openerChildNodes]);

  const visible = useMemo(
    () =>
      filter === 'reply' && openerChildNodes.length > 0
        ? sortTimelineNodes([...filterByLane(nodes, 'reply'), ...openerChildNodes], order)
        : filterByLane(nodes, filter),
    [nodes, openerChildNodes, filter, order],
  );

  const hiddenFromReplies = useMemo(
    () => new Set(nodes.filter((n) => n.excludeFromReplies).map((n) => n.comment?.comment_id ?? '')),
    [nodes],
  );

  // Clamp threshold scales with the reader's screen: ~1.5 viewports of
  // timeline before the "Show all activity" fold. SSR fallback of 1000px is
  // replaced on mount.
  const [historyClampHeight, setHistoryClampHeight] = useState(1000);
  useEffect(() => {
    const update = () => setHistoryClampHeight(Math.max(800, Math.round(window.innerHeight * 1.3)));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);


  const toggleOrder = useCallback(() => {
    const next = order === 'asc' ? 'desc' : 'asc';
    setOrder(next);
    // Fire-and-forget persistence; the toggle already applied locally.
    void setTicketLayoutPreference({ timelineOrder: next })
      .then((result) => {
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          console.warn('[BentoTimelineTile] Failed to save timeline order:', getErrorMessage(result));
        }
      })
      .catch(() => undefined);
  }, [order]);

  const streamRef = useRef<HTMLOListElement>(null);
  useFocusComment(focusedComment, streamRef, () =>
    setFilter((current) =>
      current === 'reply' && !shouldLeaveRepliesForFocus(current, focusedComment?.commentId ?? '', hiddenFromReplies)
        ? current
        : 'everything',
    ),
  );

  const handleSend = useCallback(async () => {
    const isResolution = isResolutionToggle;
    // One picker carries any status (open or closed); the server tells them
    // apart by looking the status up, the same way closeStatusId used to mean
    // "a closed one was chosen".
    const selectedStatusId = statusAfterPostingSelection !== NO_STATUS_CHANGE ? statusAfterPostingSelection : null;
    const suppressionOptions = showStatusAfterPostingSuppression ? notificationSuppression : undefined;
    if (composeUploadSession.isUploading) return;
    // Fail closed: a co-managed comment with no audience is never sent.
    if (audienceMissing || timeLog.blocksSubmit) return false;
    const scheduled = isScheduleToggle && composerVisibility === 'client' && scheduledInstant;
    const audienceAndTime: [audienceId?: ComposerAudience | null, timeEntry?: TicketCommentTimeEntryInput,
      onPublished?: OnPreparedDraftPublished] = !scheduled && onPreparedDraftPublished
      ? [configuredAudiences != null ? chosenAudience : undefined, timeLog.input ?? undefined, onPreparedDraftPublished]
      : timeLog.input
      ? [configuredAudiences != null ? chosenAudience : undefined, timeLog.input]
      : configuredAudiences != null ? [chosenAudience] : [];
    const success = await onAddNewComment(
      composerVisibility === 'internal',
      isResolution,
      selectedStatusId,
      suppressionOptions,
      scheduled
        ? { publishAt: scheduled.toISOString(), timeZone: getUserTimeZone() }
        : null,
      // Never sent with an internal note, even though the draft is kept.
      allowEmailRecipients && composerVisibility !== 'internal' ? emailRecipients.payload : undefined,
      ...audienceAndTime,
    );
    // An unconfirmed publish (false) leaves the composer, draft and audience untouched.
    if (success) {
      resetPrepared();
      setComposerAudience(defaultAudience);
      emailRecipients.reset();
      setHasDraft(false);
      setComposeHasContent(false);
      setShowComposer(false);
      setIsResolutionToggle(false);
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
      setNotificationSuppression(defaultNotificationSuppression());
      setIsScheduleToggle(false);
      setScheduledPublishAt(undefined);
      composeUploadSession.resetDraftTracking();
    }
    return success;
  }, [onPreparedDraftPublished, resetPrepared, composeUploadSession.isUploading, onAddNewComment, composerVisibility, audienceMissing, configuredAudiences, chosenAudience, isResolutionToggle, statusAfterPostingSelection, showStatusAfterPostingSuppression, notificationSuppression, isScheduleToggle, scheduledInstant, composeUploadSession, allowEmailRecipients, emailRecipients, defaultAudience, timeLog.blocksSubmit, timeLog.input, resetTimeLog]);

  // The composer remounts empty after a successful submit (editorKey bump).
  useEffect(() => {
    setComposeHasContent(false);
    resetTimeLog();
  }, [editorKey, resetTimeLog]);

  const handleCancelCompose = useCallback(async () => {
    await composeUploadSession.requestDiscard();
  }, [composeUploadSession]);

  // The picker is independent of the resolution toggle (an open pick survives
  // it flipping), so it resets with the composer closing instead.
  useEffect(() => {
    if (!showComposer) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [showComposer, resetTimeLog]);

  // ...and a pick the screen has stopped offering (the board moved, or a
  // live-edit conflict / bundle lock closed the picker) is dropped where it is
  // made, so the control shows what will actually be sent instead of an id
  // resolved against a different board.
  useEffect(() => {
    if (statusAfterPostingId !== NO_STATUS_CHANGE && !selectedStatusAfterPostingOption) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [statusAfterPostingId, selectedStatusAfterPostingOption]);

  // Keyboard parity with the conversation view: "c" focuses the composer, and
  // mod+s/mod+Enter sends the draft. The dialog scope only activates while a
  // draft exists, so page-scope shortcuts keep working on a pristine composer.
  usePageCreateShortcut(() => {
    if (!showComposer) openComposer(headerAnchorVisible ? 'top' : 'bottom');
    // Focus after the composer has mounted; no scrolling — it opens where the
    // reader already is.
    requestAnimationFrame(() => {
      composerRef.current
        ?.querySelector<HTMLElement>('[contenteditable="true"]')
        ?.focus({ preventScroll: true });
    });
  }, { enabled: !streamHidden && !shareDialogOpen && !prepared.confirming });
  useDialogSubmitShortcut(() => { void handleSend(); }, {
    active: hasDraft && !streamHidden,
    enabled: !isSubmitting && !composeUploadSession.isUploading && hasDraft && scheduleIsValid && !timeLog.blocksSubmit
      && !shareDialogOpen && !prepared.confirming,
  });

  const renderExternalComment = (extComment: AggregatedChildClientComment): React.ReactNode => {
    const childTicketId = extComment.child_ticket_id ?? '';
    const commentId = extComment.comment_id ?? 'unknown';
    const itemIdPrefix = `${id}-external-comment-${childTicketId || 'unknown'}-${commentId}`;
    const ticketLabel = extComment.child_ticket_number
      ? t('conversation.ticketPrefix', 'Ticket {{number}}', { number: extComment.child_ticket_number })
      : t('conversation.childTicket', 'Child ticket');
    const displayComment: IComment = {
      ...extComment,
      is_internal: false,
      is_resolution: false,
    };

    return (
      <div id={itemIdPrefix} className="space-y-fact">
        <div className="flex flex-wrap items-center gap-x-line gap-y-fact text-xs text-[rgb(var(--color-text-500))]">
          <span
            id={`${itemIdPrefix}-badge`}
            className="inline-flex shrink-0 items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-toolbar py-title text-[11px] font-medium text-[rgb(var(--color-text-600))]"
          >
            {t('conversation.inboundChildReplies', 'Inbound replies on child tickets (view-only)')}
          </span>
          {extComment.child_client_name ? (
            <>
              <span className="font-medium text-[rgb(var(--color-text-700))]">
                {extComment.child_client_name}
              </span>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          {childTicketId ? (
            <a
              id={`${itemIdPrefix}-ticket-link`}
              href={`/msp/tickets/${childTicketId}`}
              className="font-medium text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-400))] hover:underline"
            >
              {ticketLabel}
            </a>
          ) : (
            <span className="font-medium text-[rgb(var(--color-text-700))]">{ticketLabel}</span>
          )}
          {extComment.child_ticket_title ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate text-[rgb(var(--color-text-600))]">
                {extComment.child_ticket_title}
              </span>
            </>
          ) : null}
        </div>
        <CommentItem
          variant="compact"
          accentBorderClassName={commentAccentClasses(displayComment) || undefined}
          id={`${itemIdPrefix}-item`}
          conversation={displayComment}
          currentUserId={null}
          isEditing={false}
          currentComment={null}
          ticketId={ticketId}
          userMap={userMap}
          contactMap={contactMap}
          onContentChange={() => {}}
          onSave={() => {}}
          onClose={() => {}}
          canViewCommentMetadataDebug={canViewCommentMetadataDebug}
        />
      </div>
    );
  };

  // A single comment card plus, when it's the active reply target, an inline
  // reply composer beneath it. Used for every node in a nested thread.
  const renderThreadComment = (comment: IComment): React.ReactNode => {
    const commentId = comment.comment_id ?? '';
    const accent = commentAccentClasses(comment);
    return (
      <>
        <CommentItem
          variant="compact"
          accentBorderClassName={accent || undefined}
          id={commentId ? `${id}-comment-${commentId}` : `${id}-comment-unknown`}
          conversation={comment}
          currentUserId={currentUser?.id}
          isEditing={isEditing && currentComment?.comment_id === commentId}
          currentComment={currentComment}
          ticketId={ticketId}
          userMap={userMap}
          contactMap={contactMap}
          onContentChange={onContentChange}
          onSave={updates => { if (!editUploadSession.isUploading) onSaveComment(updates); }}
          onClose={editUploadSession.requestDiscard}
          onEdit={dataSource.capabilities.commentOwnEdit ? () => onEditComment(comment) : undefined}
          onDelete={dataSource.capabilities.commentOwnEdit ? onDeleteComment : undefined}
          onReply={
            !readOnly && onAddReplyComment && commentId
              ? () => setReplyingToCommentId(commentId)
              : undefined
          }
          uploadFile={editUploadSession.uploadFile}
          reactions={reactionsMap[commentId] || []}
          onToggleReaction={dataSource.capabilities.reactionToggle ? handleToggleReaction : undefined}
          userNames={reactionUserNames}
          canViewCommentMetadataDebug={canViewCommentMetadataDebug}
          onOpenTimeEntry={readOnly ? undefined : onOpenTimeEntry}
        />
      </>
    );
  };

  // The active reply target: rendered as a screen-wide sticky dock at the
  // bottom of the tile (like the add-comment dock) rather than inline under
  // the comment, so the composer stays visible however tall the comment is.
  const replyTargetComment = replyingToCommentId
    ? conversations.find((comment) => comment.comment_id === replyingToCommentId) ?? null
    : null;
  const replyTargetName = replyTargetComment
    ? resolveCommentAuthor(replyTargetComment, { userMap, contactMap }).displayName
    : null;

  // Closed, it sits beside the status select; open, its fields take a row of their own.
  const timeLogControl = showTimeLog ? (
    <CommentTimeLogControl
      idPrefix={`${id}-composer`}
      ticketId={ticketId}
      state={timeLog}
      disabled={isSubmitting}
      isScheduled={isScheduleToggle}
      getSuggestedMinutes={getSuggestedMinutes}
    />
  ) : null;

  const composer = (
    <div id={`${id}-composer`} ref={composerRef} className="p-tile">
      {isClientComposer ? (
        <p className="text-xs font-medium text-[rgb(var(--color-text-500))] mb-head">
          {contactFirstName
            ? t('bento.timeline.replyTo', 'Reply to {{name}}', { name: contactFirstName })
            : t('bento.timeline.writeReply', 'Write a reply')}
        </p>
      ) : null}
      {allowEmailRecipients && (
        <CommentEmailRecipientsControl
          idPrefix={`${id}-composer`}
          variant="rows"
          value={emailRecipients.draft}
          onChange={emailRecipients.setDraft}
          isInternal={composerVisibility === 'internal'}
          disabled={isSubmitting}
          expanded={emailRecipients.expanded}
          onExpandedChange={emailRecipients.setExpanded}
          searchSuggestions={searchEmailRecipients}
        />
      )}
      {prepared.fileNotice}
      <TextEditor
            allowFileAttachments
        {...withDataAutomationId({ id: `${id}-composer-editor` })}
        key={prepared.editorKey}
        roomName={`ticket-${ticketId}`}
        initialContent={prepared.initialContent ?? DEFAULT_BLOCK}
        onContentChange={(content: PartialBlock[]) => {
          onNewCommentContentChange(content);
          setHasDraft(true);
          setComposeHasContent(hasEditorContent(content));
        }}
        searchMentions={searchUsersForMentions}
        uploadFile={composeUploadSession.uploadFile}
        snippets={cannedResponseSnippets}
        maxHeight={COMPOSER_MAX_HEIGHT}
        footerActions={allowEmailRecipients ? (
          <CommentEmailRecipientsControl
            idPrefix={`${id}-composer`}
            variant="toggle"
            value={emailRecipients.draft}
            onChange={emailRecipients.setDraft}
            isInternal={composerVisibility === 'internal'}
            disabled={isSubmitting}
            expanded={emailRecipients.expanded}
            onExpandedChange={emailRecipients.setExpanded}
          />
        ) : undefined}
        autoFocus
      />
      <div className="flex items-center gap-toolbar mt-field">
        {configuredAudiences != null ? (
          <CommentAudienceSelect
            id={`${id}-composer-audience`}
            audiences={offeredAudiences}
            value={chosenAudience}
            onChange={handleAudienceChange}
            disabled={isSubmitting}
          />
        ) : (
        <div
          role="group"
          aria-label={t('bento.timeline.replyVisibility', 'Reply visibility')}
          className="inline-flex items-center gap-title rounded-lg bg-[rgb(var(--color-border-100))] p-title text-xs font-medium"
        >
          {(
            [
              { value: 'client', label: t('bento.timeline.modeClient', 'Client') },
              { value: 'internal', label: t('bento.timeline.modeInternal', 'Internal') },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              id={`${id}-composer-lane-${option.value}`}
              type="button"
              aria-pressed={composerVisibility === option.value}
              className={`px-inset-x py-fact rounded-md transition-colors ${
                composerVisibility === option.value
                  ? 'bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-900))] shadow-sm'
                  : 'text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-700))]'
              }`}
              onClick={() => setComposerVisibility(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        )}
        <div className="flex items-center gap-toolbar">
          <Switch
            id={`${id}-composer-resolution-toggle`}
            checked={isResolutionToggle}
            onCheckedChange={applyResolutionToggle}
          />
          <Label htmlFor={`${id}-composer-resolution-toggle`}>
            {isResolutionToggle
              ? t('conversation.markedAsResolution', 'Marked as resolution')
              : t('conversation.markAsResolution', 'Mark as resolution')}
          </Label>
        </div>
        {isClientComposer ? (
          <div className="flex items-center gap-toolbar">
            <Switch
              id={`${id}-composer-schedule-toggle`}
              checked={isScheduleToggle}
              onCheckedChange={handleScheduleToggleChange}
            />
            <Label htmlFor={`${id}-composer-schedule-toggle`}>
              {t('conversation.schedule', 'Schedule')}
            </Label>
          </div>
        ) : null}
        {!timeLog.isActive && !dataSource.capabilities.commentStatusChange && timeLogControl}
        <div className="flex-1" />
        <Button
          id={`${id}-composer-cancel`}
          size="sm"
          variant="outline"
          onClick={handleCancelCompose}
          disabled={isSubmitting}
        >
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button
          id={`${id}-composer-send`}
          size="sm"
          onClick={handleSend}
          disabled={
            isSubmitting
            || composeUploadSession.isUploading
            || !hasDraft
            || !scheduleIsValid
            || audienceMissing
            || timeLog.blocksSubmit
            || (allowEmailRecipients && composerVisibility !== 'internal' && emailRecipients.hasErrors)
          }
        >
          {isSubmitting
            ? t('bento.timeline.sending', 'Sending…')
            : isClientComposer && isScheduleToggle
              ? t('conversation.schedule', 'Schedule')
              : t('bento.timeline.send', 'Send')}
        </Button>
      </div>
      {isClientComposer && isScheduleToggle ? (
        <div className="mt-field flex flex-wrap items-center gap-toolbar border-t border-[rgb(var(--color-border-100))] pt-block">
          <DateTimePicker
            id={`${id}-composer-scheduled-publish-at`}
            label={`${t('conversation.publishAt', 'Publish at')} (${getUserTimeZone()})`}
            value={scheduledPublishAt}
            onChange={setScheduledPublishAt}
            minDate={new Date()}
            clearable
          />
          {scheduledPublishAt && !scheduleIsValid ? (
            <span className="text-sm text-[rgb(var(--color-accent-500))]">
              {t('conversation.invalidScheduleTime', 'Choose an unambiguous future time in this time zone.')}
            </span>
          ) : null}
          {scheduleIsValid && scheduledInstant ? (
            <span className="text-sm text-[rgb(var(--color-text-600))]">
              {t('conversation.resolvedPublishInstant', 'Resolved instant')}: {scheduledInstant.toISOString()}
            </span>
          ) : null}
        </div>
      ) : null}
      {/* Absent where the comment writer cannot carry a status (co-managed shared conversation). */}
      {dataSource.capabilities.commentStatusChange ? (
      <div
        id={`${id}-composer-status-after-posting-options`}
        className="mt-field flex flex-wrap items-start gap-field border-t border-[rgb(var(--color-border-100))] pt-block"
      >
        <div className="flex max-w-fit flex-[1_1_18rem] items-center gap-toolbar">
          <Label htmlFor={`${id}-composer-status-after-posting-select`}>
            {t('bento.timeline.statusAfterPosting', 'Status after posting')}
          </Label>
          <CustomSelect
            id={`${id}-composer-status-after-posting-select`}
            value={statusAfterPostingSelection}
            options={[
              {
                value: NO_STATUS_CHANGE,
                label: t('bento.timeline.noStatusChange', 'Do not change status'),
              },
              ...statusAfterPostingOptions,
            ]}
            onValueChange={handleStatusAfterPostingChange}
            className="!w-64"
            disabled={statusAfterPostingOptions.length === 0 || isScheduleToggle}
          />
        </div>
        {!timeLog.isActive && timeLogControl}
        {showStatusAfterPostingSuppression ? (
          <TicketNotificationSuppressionControl
            idPrefix={`${id}-composer-status-after-posting-suppression`}
            value={notificationSuppression}
            onChange={setNotificationSuppression}
            disabled={statusAfterPostingSelection === NO_STATUS_CHANGE}
          />
        ) : null}
      </div>
      ) : null}
      {timeLog.isActive ? <div className="mt-block">{timeLogControl}</div> : null}
    </div>
  );

  let lastDay: string | null = null;

  return (
    <BentoTile
      id={id}
      title={t('bento.timeline.title', 'Timeline')}
      icon={<Activity className="h-4 w-4" />}
      error={fetchError}
      className={className}
      action={
        <button
          id={`${id}-order-toggle`}
          type="button"
          className="inline-flex items-center gap-toolbar text-xs font-medium text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-700))]"
          onClick={toggleOrder}
          aria-label={t('bento.timeline.toggleSortOrder', 'Toggle sort order')}
        >
          <ArrowDownUp className="h-3.5 w-3.5" />
          {order === 'asc'
            ? t('bento.timeline.oldestFirst', 'Oldest first')
            : t('bento.timeline.newestFirst', 'Newest first')}
        </button>
      }
    >
      <div ref={headerAnchorRef} id={`${id}-filters`} className="flex flex-wrap items-center gap-toolbar mb-tile-head">
        {laneFilters.map((laneFilter) => {
          const count =
            laneFilter.value === 'everything' ? nodes.length : counts[laneFilter.value as Lane];
          // Empty lanes add nothing to filter by; keep the active one so it can be cleared.
          if (count === 0 && laneFilter.value !== 'everything' && filter !== laneFilter.value) return null;
          return (
            <button
              key={laneFilter.value}
              id={`${id}-filter-${laneFilter.value}`}
              type="button"
              aria-pressed={filter === laneFilter.value}
              className={`px-inset-x py-title rounded-full border text-xs font-medium transition-colors ${
                filter === laneFilter.value
                  ? 'bg-[rgb(var(--color-primary-500))] text-white border-transparent'
                  : 'bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-500))] border-[rgb(var(--color-border-200))] hover:text-[rgb(var(--color-text-700))]'
              }`}
              onClick={() => setFilter(laneFilter.value)}
            >
              {laneFilter.label} ({count})
            </button>
          );
        })}
      </div>

      {/* The reply entry point reads as the composer itself (same affordance as
          the docked composer), not as a competing primary button. It sits at the
          newest end of the history: here for newest-first, docked at the bottom
          for oldest-first. */}
      {!readOnly && !showComposer && order === 'desc' && (
        <button
          id={`${id}-add-comment-btn`}
          type="button"
          onClick={() => openComposer('top')}
          className="mb-tile-head flex h-[calc(var(--ui-control-height)+4px)] w-full cursor-text items-center gap-toolbar rounded-lg border border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-card))] px-inset-x text-left text-sm text-[rgb(var(--color-text-500))] transition-colors hover:border-[rgb(var(--color-primary-400))] focus:outline-none focus:border-[rgb(var(--color-primary-500))] focus:ring-2 focus:ring-[rgb(var(--color-primary-200))]"
        >
          <MessageSquarePlus className="h-4 w-4 flex-shrink-0" />
          {contactFirstName
            ? t('bento.timeline.replyTo', 'Reply to {{name}}', { name: contactFirstName })
            : t('bento.timeline.writeReply', 'Write a reply')}
        </button>
      )}

      {prepared.control}
      <StickyComposerDock
        id={`${id}-composer-top`}
        side="top"
        visible={!readOnly && showComposer && composerPlacement === 'top'}
        expanded
      >
        {composer}
      </StickyComposerDock>

      {visible.length === 0 ? (
        <BentoTileEmptyScope>
        <BentoTileEmpty id={`${id}-empty`}>
          {nodes.length === 0
            ? t('bento.timeline.nothingYet', 'Nothing yet. The ticket was opened {{when}}.', {
                when: ticketCreatedAt ? dayLabel(ticketCreatedAt, undefined, dayLabelOptions) : t('bento.timeline.recently', 'recently'),
              })
            : t('bento.timeline.nothingInLane', 'Nothing in this lane yet.')}
        </BentoTileEmpty>
        </BentoTileEmptyScope>
      ) : (
        // Height-based history clamp: a long timeline collapses to about 1.5
        // viewports of content regardless of how items mix (one-line events vs
        // tall comments). The visible top follows the chosen sort order.
        // Disabled while an inline reply composer is open — its position:
        // sticky can't escape an overflow-hidden clamp — and once a linked comment
        // was asked for, which may sit below the fold.
        <ClampedContent
          id={`${id}-history-clamp`}
          maxHeight={historyClampHeight}
          disabled={Boolean(focusedComment)}
          showMoreLabel={t('bento.timeline.showAllActivity', 'Show all activity')}
          showLessLabel={t('bento.timeline.collapseActivity', 'Collapse older activity')}
        >
        <ol id={`${id}-stream`} ref={streamRef} className="relative">
          {/* Continuous spine: a single line down the pin gutter (left-3 = the
              centre of the w-6 gutter), behind the coloured pins. */}
          <div
            aria-hidden
            className="absolute top-2 bottom-2 left-3 w-px bg-[rgb(var(--color-border-200))]"
          />
          {visible.map((node) => {
            const day = dayLabel(node.occurredAt, undefined, dayLabelOptions);
            const showBreak = day !== lastDay;
            lastDay = day;
            const v = laneVisual(node);
            return (
              <li key={node.key}>
                {showBreak ? (
                  <div className="relative flex items-center gap-toolbar pt-block pb-fact first:pt-0">
                    <div className="w-6 shrink-0" />
                    <Badge variant="default-muted" size="sm" className="uppercase tracking-wider">
                      {day}
                    </Badge>
                    <div className="flex-1 h-px bg-[rgb(var(--color-border-100))]" />
                  </div>
                ) : null}
                <div className="flex gap-toolbar">
                  <div className="flex-shrink-0 w-6 flex justify-center pt-fact">
                    {/* Replies carry their author's avatar; the spine pin marks only
                        avatar-less entries (time, system, alerts). */}
                    {node.lane === 'reply' ? null : (
                      <div
                        className={`relative w-6 h-6 rounded-full ring-1 flex items-center justify-center flex-shrink-0 ${v.pin}`}
                      >
                        {v.icon}
                      </div>
                    )}
                  </div>
                  <div className="flex-1 min-w-0 pb-fact">
                    {node.lane === 'reply' && node.externalComment ? (
                      renderExternalComment(node.externalComment)
                    ) : node.lane === 'reply' && node.comment ? (() => {
                      const rootComment = node.comment;
                      const rootId = rootComment.comment_id ?? '';
                      const group = rootId ? groupByCommentId.get(rootId) : undefined;
                      if (!group || node.promotedChild) {
                        return renderThreadComment(rootComment);
                      }
                      return (
                        <HybridThreadNode<IComment>
                          group={group}
                          comment={group.root}
                          getCommentId={(comment) => comment.comment_id}
                          renderComment={(comment) => renderThreadComment(comment)}
                          autoCollapseAfter={3}
                          revealCommentId={linkedComment?.commentId}
                          maxIndentDepth={1}
                        />
                      );
                    })() : (
                      <TimelineNodeView id={`${id}-node`} node={node} t={t} />
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
        </ClampedContent>
      )}

      {!readOnly && replyTargetComment && replyingToCommentId && (
        <div id={`${id}-reply-dock`} className="sticky bottom-2 z-20 pt-tile-head">
          <div className="max-h-[70vh] overflow-y-auto rounded-lg bg-[rgb(var(--color-card))] shadow-lg">
            <p className="px-inset-x pt-head text-xs font-medium text-[rgb(var(--color-text-500))]">
              {t('bento.timeline.replyingToComment', 'Replying to {{name}}', {
                name: replyTargetName ?? t('bento.timeline.someone', 'Someone'),
              })}
            </p>
            <InlineReplyComposer
              id={`${id}-reply-${replyingToCommentId}`}
              parentCommentId={replyingToCommentId}
              roomName={`ticket-${ticketId}-reply-${replyingToCommentId}`}
              initialInternal={Boolean(replyTargetComment.is_internal)}
              showInternalToggle={false}
              isSubmitting={isSubmitting}
              uploadFile={editUploadSession.uploadFile}
              searchMentions={searchUsersForMentions}
              snippets={cannedResponseSnippets}
              footerActions={allowEmailRecipients && !replyTargetComment.is_internal ? (
                <>
                  <CommentEmailRecipientsControl
                    idPrefix={`${id}-reply-${replyingToCommentId}`}
                    variant="toggle"
                    value={replyEmailRecipients.draft}
                    onChange={replyEmailRecipients.setDraft}
                    expanded={replyEmailRecipients.expanded}
                    onExpandedChange={replyEmailRecipients.setExpanded}
                  />
                  <CommentEmailRecipientsControl
                    idPrefix={`${id}-reply-${replyingToCommentId}`}
                    variant="rows"
                    value={replyEmailRecipients.draft}
                    onChange={replyEmailRecipients.setDraft}
                    expanded={replyEmailRecipients.expanded}
                    onExpandedChange={replyEmailRecipients.setExpanded}
                    searchSuggestions={searchEmailRecipients}
                  />
                </>
              ) : undefined}
              submitDisabled={
                allowEmailRecipients
                && !replyTargetComment.is_internal
                && replyEmailRecipients.hasErrors
              }
              onSubmit={async ({ content, parentCommentId, isInternal }) => {
                if (editUploadSession.isUploading) return;
                const success = await onAddReplyComment?.(
                  content,
                  parentCommentId,
                  isInternal,
                  isInternal ? undefined : replyEmailRecipients.payload,
                );
                if (success) {
                  replyEmailRecipients.reset();
                  editUploadSession.resetDraftTracking();
                  setReplyingToCommentId(null);
                }
              }}
              onCancel={editUploadSession.requestDiscard}
            />
          </div>
        </div>
      )}

      <StickyComposerDock
        id={`${id}-composer-dock`}
        visible={!readOnly && !replyingToCommentId && (showComposer ? composerPlacement === 'bottom' : order === 'asc' || !headerAnchorVisible)}
        expanded={showComposer && composerPlacement === 'bottom'}
        placeholder={
          contactFirstName
            ? t('bento.timeline.replyTo', 'Reply to {{name}}', { name: contactFirstName })
            : t('bento.timeline.writeReply', 'Write a reply')
        }
        onExpand={() => openComposer('bottom')}
      >
        {composer}
      </StickyComposerDock>
    </BentoTile>
  );
}

// Compact single-line rows for the non-comment lanes. The lane icon is drawn
// by the spine pin in the gutter, so these render just the text + timestamp.
function TimelineNodeView({ id, node, t }: { id: string; node: TimelineNode; t: Translator }) {
  const { formatDate } = useFormatters();
  if (node.lane === 'time' && node.entry?.timeEntry) {
    const timeEntry = node.entry.timeEntry;
    // Worked duration is elapsed time; billability is the separate billing value.
    const isBillable = timeEntry.billable_duration > 0;
    return (
      <div id={`${id}-${node.sortId}`} className="flex gap-toolbar items-baseline pt-fact">
        <p className="text-sm text-[rgb(var(--color-text-600))] min-w-0">
          <span className="font-semibold text-[rgb(var(--color-text-800))]">
            {timeEntry.user_display_name || t('bento.timeline.someone', 'Someone')}
          </span>{' '}
          {t('bento.timeline.logged', 'logged')}{' '}
          <span className="chip-primary inline-block rounded px-fact text-xs font-semibold">
            {formatMinutes(workedMinutes(timeEntry))}
          </span>{' '}
          <span
            className={`inline-block rounded-full border px-fact align-middle text-[10px] font-semibold ${billabilityChipClasses(isBillable)}`}
          >
            {isBillable
              ? t('timeEntries.billable', 'Billable')
              : t('timeEntries.nonBillable', 'Non-billable')}
          </span>
          {timeEntry.notes ? <> — {timeEntry.notes}</> : null}
        </p>
        <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))]">
          {formatClock(node.occurredAt, formatDate)}
        </span>
      </div>
    );
  }

  if (node.lane === 'alert' && node.entry?.alert) {
    const alert = node.entry.alert;
    return (
      <div id={`${id}-${node.sortId}`} className="flex gap-toolbar items-baseline pt-fact">
        <p className="text-sm text-[rgb(var(--color-text-600))] min-w-0">
          <span className="font-semibold text-[rgb(var(--color-text-800))]">
            {alert.device_name || t('bento.timeline.monitoringActor', 'Monitoring')}
          </span>
          {alert.message ? <> — {alert.message}</> : null}
          {alert.occurrence_count && alert.occurrence_count > 1 ? (
            <span className="text-xs text-[rgb(var(--color-text-400))]"> {t('bento.timeline.occurrence', '(occurrence {{count}})', { count: alert.occurrence_count })}</span>
          ) : null}
        </p>
        <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))]">
          {formatClock(node.occurredAt, formatDate)}
        </span>
      </div>
    );
  }

  // SLA alerts, recorded outcomes and corrections share the system lane so they read in one
  // sequence. A correction is never truncated: its reason and before → after are the point.
  if (node.entry?.slaEvent) {
    const sla = describeSlaTimelineEvent(
      node.entry.slaEvent,
      t,
      (iso) => formatDate(new Date(iso), { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    );
    return (
      <div id={`${id}-${node.sortId}`} className="flex gap-toolbar items-baseline pt-line">
        <div className="min-w-0 text-xs text-[rgb(var(--color-text-500))]">
          <p className={sla.isCorrection ? 'font-semibold text-[rgb(var(--color-text-800))]' : undefined}>
            {sla.title}
          </p>
          {sla.changes.map((change) => (
            <p key={change.field} className="text-[rgb(var(--color-text-700))]">{change.text}</p>
          ))}
          {sla.reason ? (
            <p className="whitespace-pre-wrap break-words text-[rgb(var(--color-text-600))]">
              {t('slaHistory.correction.reason', 'Reason: {{reason}}', { reason: sla.reason })}
            </p>
          ) : null}
        </div>
        <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))]">
          {formatClock(node.occurredAt, formatDate)}
        </span>
      </div>
    );
  }

  // System lane (activity rows).
  return (
    <div id={`${id}-${node.sortId}`} className="flex gap-toolbar items-baseline pt-fact">
      <p className="text-xs text-[rgb(var(--color-text-500))] min-w-0 truncate">
        {node.entry ? describeSystemEntry(node.entry, t, formatDate) : t('bento.timeline.ticketUpdated', 'Ticket updated')}
      </p>
      <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))]">
        {formatClock(node.occurredAt, formatDate)}
      </span>
    </div>
  );
}

export default BentoTimelineTile;
