'use client';

import { assignableAgentsOf } from '../../../lib/assignableAgents';
import { ticketCreatorName } from '../ticketCreatorName';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PartialBlock } from '@blocknote/core';
import { Pencil, SlidersHorizontal, Flame, Save, CheckCircle, Plus, Tag } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import UserAndTeamPicker, { type GetTeamAvatarUrlsBatch } from '@alga-psa/ui/components/UserAndTeamPicker';
import type { GetUserAvatarUrlsBatch } from '@alga-psa/ui/components/UserPicker';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { TagManager } from '@alga-psa/tags/components';
import type { ITag, ITicket, ITeam, ITicketResource, IUser, IUserWithRoles } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { BentoTile } from '@alga-psa/ui/components/bento/BentoTile';
import { hasDescriptionContent } from './descriptionContent';
import { RichTextViewer, TextEditor } from '@alga-psa/ui/editor';
import { FieldConflictBanner } from '@alga-psa/ui/presence/FieldConflictBanner';
import { useTicketDataSource } from '../TicketDataSourceContext';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { computeSlaClocks, formatSlaLabel, type TicketSlaFields } from './slaClocks';
import { useTeamAvatarUrl } from './useTeamAvatarUrl';
import type { TicketLiveConflictState } from '../ticketLiveFields';
import { useInboundEmailView } from '@alga-psa/ui/components/EmailHtmlViewer';
import {
  originalEmailSourceForTicket,
  originalEmailToggleLabels,
} from '../../../lib/inboundEmailOriginalView';
import { parseTicketRichTextContent, serializeTicketRichTextContent } from '../../../lib/ticketRichText';
import { useTicketRichTextUploadSession } from '../useTicketRichTextUploadSession';
import type { BoardCategoryData } from '../../../actions/ticketCategoryActions';
import { useRegisterUnsavedChanges, useOptionalActivityCrossFeature } from '@alga-psa/ui/context';
import { useDefaultNotificationSuppression } from '../../../lib/notificationSuppressionDefaults';
import { useRegisterDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { buildTicketAssignmentKey } from '../../../lib/ticketAssignmentKey';
import { savedAssigneeName, unresolvedAssigneeLabel } from '../../../lib/assigneeDisplay';
import { usePageSaveShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from '../TicketNotificationSuppressionControl';
import { CategoryPicker } from '../../CategoryPicker';
import { filterPrioritiesForBoard } from '../../../lib/boardDefaultPriority';

interface HeroSelectOption {
  value: string;
  label: string;
  is_closed?: boolean;
  board_id?: string | null;
  color?: string | null;
  is_from_itil_standard?: boolean;
}

type HeroPendingChanges = Record<string, string | null>;

const trackedHeroFields = [
  'title',
  'status_id',
  'priority_id',
  'board_id',
  'category_id',
  'subcategory_id',
  'assigned_to',
  'due_date',
  'response_state',
] as const;

interface BentoHeroProps {
  id: string;
  /** Observed by TicketDetails' sticky header to float the title on scroll. */
  titleRef?: React.Ref<HTMLHeadingElement>;
  ticket: ITicket & TicketSlaFields & { source?: string | null; created_by_display_name?: string | null; escalated?: boolean; escalation_level?: number | null };
  statusOptions: HeroSelectOption[];
  priorityOptions: HeroSelectOption[];
  boardOptions: HeroSelectOption[];
  agentOptions: HeroSelectOption[];
  /** Full user objects backing the assignee picker (individual agents). */
  availableAgents: IUserWithRoles[];
  /** Seat technicians of the ticket's own client, listed apart in the assignee picker. Absent: no group. */
  clientItUserIds?: readonly string[];
  /** Teams selectable as the assignee (renders the assigned-team badge too). */
  teams?: ITeam[];
  /** Extra assigned agents; surfaced as a compact "+N" indicator. */
  additionalAgents?: ITicketResource[];
  /** Immediately reassigns the ticket to a team (server re-expands members). */
  onAssignTeam?: (teamId: string) => Promise<void> | void;
  /** Batch avatar loaders threaded to the assignee picker. */
  getUserAvatarUrlsBatch?: GetUserAvatarUrlsBatch;
  getTeamAvatarUrlsBatch?: GetTeamAvatarUrlsBatch;
  onSelectChange: (field: keyof ITicket, newValue: string | null) => Promise<void> | void;
  /**
   * Coalesced multi-field save. Hero edits are buffered as a pending diff and
   * flushed here on explicit Save as ONE combined update (one server write +
   * one live broadcast + one timeline row). Falls back to per-field
   * onSelectChange when absent.
   */
  onBatchSelectChange?: (
    changes: Record<string, unknown>,
    options?: TicketNotificationSuppressionValue
  ) => Promise<boolean | void> | boolean | void;
  /** Persists the description on its own; used only when no batch handler exists. */
  onUpdateDescription?: (content: string) => Promise<boolean>;
  responseStateTrackingEnabled?: boolean;
  hideSlaStatus?: boolean;
  /** Locks workflow fields when the ticket is a bundle child. */
  workflowLocked?: boolean;
  /** Opens the drawer hosting the full details form. */
  onOpenAllFields: () => void;
  // Tags
  tags?: ITag[];
  /** Server answer for the "My group" chip; see ActivityGroupControlRenderProps.initialOnMyList. */
  initialOnMyActivityList?: boolean | null;
  onTagsChange?: (tags: ITag[]) => void;
  /** Rendered create-task / link-task actions (injected node). */
  taskActions?: React.ReactNode;
  /** Rendered quick-invoice action (injected node). */
  quickInvoiceActions?: React.ReactNode;
  /** Composition-supplied "Receive equipment" action (assets live outside this package). */
  receiveEquipmentActions?: React.ReactNode;
  /** Created/Updated stamps shown on the metadata line under the title. */
  heroMeta?: React.ReactNode;
  /** Secondary ticket actions (overflow menu), rendered last in the action cluster. */
  moreActions?: React.ReactNode;
  /** Compact stopwatch chip, first in the action cluster. */
  timerControl?: React.ReactNode;
  /** "Contact · Client", shown in the meta line when the hero is narrow (the Contact tile is far below). */
  customerLabel?: string | null;
  /** Opens the dedicated resolution-and-close dialog. */
  onResolveAndClose?: () => void;
  resolveAndCloseDisabled?: boolean;
  // Live collaboration signals (subset of the full TicketInfo treatment).
  liveHighlightedFields?: string[];
  liveFrozenFields?: string[];
  /** Per-field conflict state (someone else saved while this field was in play). */
  liveFieldConflicts?: Partial<Record<string, TicketLiveConflictState>>;
  /** Re-assert the local value for a conflicted field (dismisses the banner). */
  onKeepLiveConflict?: (field: string) => void;
  /** Accept the remote value for a conflicted field (dismisses the banner). */
  onTakeLiveConflict?: (field: string) => void;
  /** Display names of other users currently editing each field. */
  liveEditingUsers?: Partial<Record<string, string[]>>;
  /** Broadcasts which field this user is editing (null on blur). */
  onLiveEditingFieldChange?: (field: string | null) => void;
  /** Reports locally dirty hero fields for live update conflict/highlight filtering. */
  onLiveDirtyFieldsChange?: (fields: string[]) => void;
  // Description editing (same pipeline TicketInfo uses for pasted images).
  /** Who opened the ticket; rendered as the description caption. */
  createdByUser?: IUser | null;
  /** Current user id; required for clipboard-image uploads. */
  userId?: string;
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
}

function HeroField({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`min-w-0 ${className ?? ''}`}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-0.5">
        {label}
      </div>
      {children}
    </div>
  );
}

/**
 * Grid layout hero band: the fields a technician touches constantly, editable
 * in place. Edits buffer into a pending diff and persist together via the
 * Save Changes bar (mirroring the entry hero). Everything else lives behind
 * "All fields".
 */
export function BentoHero({
  id,
  titleRef,
  ticket,
  statusOptions,
  priorityOptions,
  boardOptions,
  agentOptions,
  availableAgents,
  clientItUserIds,
  teams,
  additionalAgents,
  onAssignTeam,
  getUserAvatarUrlsBatch,
  getTeamAvatarUrlsBatch,
  onSelectChange,
  onBatchSelectChange,
  onUpdateDescription,
  responseStateTrackingEnabled,
  hideSlaStatus,
  workflowLocked,
  onOpenAllFields,
  tags,
  initialOnMyActivityList,
  onTagsChange,
  heroMeta,
  moreActions,
  timerControl,
  customerLabel,
  onResolveAndClose,
  resolveAndCloseDisabled = false,
  liveHighlightedFields = [],
  liveFrozenFields = [],
  liveFieldConflicts,
  onKeepLiveConflict,
  onTakeLiveConflict,
  liveEditingUsers,
  onLiveEditingFieldChange,
  onLiveDirtyFieldsChange,
  createdByUser,
  userId,
  onClipboardImageUploaded,
  uploadTicketAttachmentAction,
  deleteDraftTicketAttachmentImagesAction,
  resolveTicketAttachmentViewUrl,
}: BentoHeroProps) {
  const { t } = useTranslation('features/tickets');
  const dataSource = useTicketDataSource();
  const { getTicketStatuses, getTicketCategoriesByBoard } = dataSource.options;
  const { searchUsersForMentions } = dataSource.viewer;
  const activityCrossFeature = useOptionalActivityCrossFeature();
  // A local creator is a user row; a shared ticket's creator arrives as an attributed display name (null-safe either way).
  const openedByName = ticketCreatorName(createdByUser, ticket);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] =
    useState<TicketNotificationSuppressionValue>(() => defaultNotificationSuppression());
  const saveSuccessTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // "Keep yours" on a live conflict re-saves the last value THIS user set for a
  // field (the remote value is already applied to `ticket`).
  const lastLocalEditRef = React.useRef<Record<string, string | null | undefined>>({});

  const buildOriginalTicketValues = useCallback((): HeroPendingChanges => {
    const values: HeroPendingChanges = {};
    for (const field of trackedHeroFields) {
      const raw = ticket[field as keyof ITicket] as unknown;
      values[field] = raw == null ? null : (raw as string);
    }
    return values;
  }, [ticket]);

  const [originalTicketValues, setOriginalTicketValues] = useState<HeroPendingChanges>(() => buildOriginalTicketValues());
  const [pendingChanges, setPendingChanges] = useState<HeroPendingChanges>({});
  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [hasDescriptionContentChanged, setHasDescriptionContentChanged] = useState(false);
  const hasUnsavedChanges = Object.keys(pendingChanges).length > 0 || hasDescriptionContentChanged;
  const hasActiveLiveConflict = Boolean(liveFieldConflicts && Object.keys(liveFieldConflicts).length > 0);

  useRegisterUnsavedChanges(`ticket-bento-hero-${id}`, hasUnsavedChanges);

  useEffect(() => {
    if (!hasUnsavedChanges) {
      setOriginalTicketValues(buildOriginalTicketValues());
    }
  }, [buildOriginalTicketValues, hasUnsavedChanges]);

  useEffect(() => {
    onLiveDirtyFieldsChange?.(Object.keys(pendingChanges));
  }, [onLiveDirtyFieldsChange, pendingChanges]);

  useEffect(() => {
    return () => {
      onLiveDirtyFieldsChange?.([]);
      if (saveSuccessTimeoutRef.current) {
        clearTimeout(saveSuccessTimeoutRef.current);
      }
    };
  }, [onLiveDirtyFieldsChange]);

  // Displayed value for a field: the pending override (present even when null,
  // e.g. cleared due date / "no reply needed") wins over the persisted value.
  const displayValue = (field: keyof ITicket): string | null => {
    const key = field as string;
    if (key in pendingChanges) return pendingChanges[key];
    const raw = ticket[field] as unknown;
    return raw == null ? null : (raw as string);
  };

  const handlePendingChange = useCallback((field: keyof ITicket, value: string | null) => {
    const key = field as string;
    lastLocalEditRef.current[field as string] = value;
    setPendingChanges((prev) => {
      const originalValue = originalTicketValues[key] ?? null;
      if (value === originalValue) {
        const { [key]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: value };
    });
  }, [originalTicketValues]);

  // A live conflict (F7) supersedes any buffered/optimistic local edit for that
  // field: refreshTicketSnapshot has already written the authoritative remote
  // value into `ticket`, and the user now resolves via the Keep/Take banner
  // (backed by lastLocalEditRef, not pendingEdits). Drop the override so "Take
  // theirs" isn't masked by a stale local value, and drop it from the buffer so
  // a not-yet-flushed edit can't silently re-clobber the remote value.
  useEffect(() => {
    const conflicted = liveFieldConflicts ? Object.keys(liveFieldConflicts) : [];
    if (conflicted.length === 0) return;
    setPendingChanges((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const field of conflicted) {
        if (field in next) {
          delete next[field];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [liveFieldConflicts]);

  const [titleDraft, setTitleDraft] = useState(ticket.title ?? '');

  // --- Description (entry-view parity: same editor + clipboard pipeline) ---
  const { deleteDocument } = useDocumentsCrossFeature();
  const originalDescriptionRef = useRef<PartialBlock[] | null>(null);
  const [descriptionContent, setDescriptionContent] = useState<PartialBlock[]>(() =>
    parseTicketRichTextContent(ticket.attributes?.description as string | object | undefined),
  );
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [descriptionOverflows, setDescriptionOverflows] = useState(false);
  const descriptionBodyRef = useRef<HTMLDivElement>(null);
  // Only the view mode offers it: the editor owns the stored body, not the archive.
  const originalEmailSrc = useMemo(() => originalEmailSourceForTicket(ticket), [ticket]);

  const discardDescriptionEdit = useCallback(() => {
    const originalDescription =
      originalDescriptionRef.current ??
      parseTicketRichTextContent(ticket.attributes?.description as string | object | undefined);
    setDescriptionContent(originalDescription);
    setHasDescriptionContentChanged(false);
    setIsEditingDescription(false);
  }, [ticket.attributes?.description]);

  const descriptionUploadSession = useTicketRichTextUploadSession({
    componentLabel: 'BentoHero',
    ticketId: ticket.ticket_id,
    userId,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: discardDescriptionEdit,
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
    deleteDocumentFn: deleteDocument,
  });

  // The persisted description wins whenever this user isn't editing it, so live
  // updates from other sessions land without clobbering an in-flight draft.
  useEffect(() => {
    if (isEditingDescription) return;
    const parsedDescription = parseTicketRichTextContent(
      ticket.attributes?.description as string | object | undefined,
    );
    setDescriptionContent(parsedDescription);
    originalDescriptionRef.current = parsedDescription;
    setHasDescriptionContentChanged(false);
  }, [ticket.attributes?.description, isEditingDescription]);

  const hasDescription = useMemo(() => hasDescriptionContent(descriptionContent), [descriptionContent]);

  // The switcher rides the heading row, so the clamped box below measures only
  // the body; the editor owns the stored text, so no original is offered there.
  const emailView = useInboundEmailView({
    id: `${id}-description-original-email`,
    src: !isEditingDescription && hasDescription ? originalEmailSrc : null,
    labels: originalEmailToggleLabels(t),
    switcherClassName: 'ml-auto',
  });

  useEffect(() => {
    const el = descriptionBodyRef.current;
    if (!el || descriptionExpanded) return;
    const check = () => setDescriptionOverflows(el.scrollHeight > el.clientHeight + 4);
    check();
    // The body grows after this effect runs — a late image, or the original-email
    // frame resolving its height — and the box is already clamped, so `el` itself
    // never resizes. Observe what grows inside it instead.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    for (const child of Array.from(el.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [descriptionContent, descriptionExpanded, hasDescription, originalEmailSrc]);

  const responseStateOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'awaiting_internal', label: t('bento.hero.responseWaitingOnUs', 'Waiting on us') },
      { value: 'awaiting_client', label: t('bento.hero.responseWaitingOnClient', 'Waiting on client') },
      { value: 'none', label: t('bento.hero.responseNone', 'No reply needed') },
    ],
    [t],
  );

  // The title reflects its pending override while a save is in flight, so the
  // draft (re)opens on whatever is currently shown, not the stale persisted one.
  const displayedTitle = displayValue('title') ?? '';

  // A description or title being edited holds typed text: tell the surrounding
  // Drawer/Dialog so Escape / overlay click / X ask before throwing it away.
  useRegisterDismissGuard(
    hasDescriptionContentChanged || (isEditingTitle && titleDraft.trim() !== displayedTitle.trim()),
  );
  useEffect(() => {
    if (!isEditingTitle) setTitleDraft(displayedTitle);
  }, [displayedTitle, isEditingTitle]);

  const isFrozen = (field: string) => liveFrozenFields.includes(field);
  const fieldWrapClass = (field: string) =>
    liveHighlightedFields.includes(field)
      ? 'rounded-md ring-2 ring-[rgb(var(--color-primary-300))] transition-shadow'
      : '';

  const effectiveBoardId = displayValue('board_id');
  const [boardScopedStatusOptions, setBoardScopedStatusOptions] = useState<HeroSelectOption[]>(() =>
    statusOptions.filter((option) => option.board_id === ticket.board_id || option.value === ticket.status_id),
  );
  const [boardCategories, setBoardCategories] = useState<BoardCategoryData['categories']>([]);
  const [savedBoardConfig, setSavedBoardConfig] = useState<BoardCategoryData['boardConfig'] | null>(null);
  const [pendingBoardConfig, setPendingBoardConfig] = useState<BoardCategoryData['boardConfig'] | null>(null);
  const [isLoadingStatusOptions, setIsLoadingStatusOptions] = useState(false);
  const [isLoadingBoardConfig, setIsLoadingBoardConfig] = useState(false);
  const fetchingBoardIdRef = useRef<string | null>(null);
  const ignoredPriorityResetBoardRef = useRef<string | null>(null);

  const requiresDestinationStatusSelection = Boolean(
    pendingChanges.board_id
      && pendingChanges.board_id !== originalTicketValues.board_id
      && !pendingChanges.status_id,
  );

  useEffect(() => {
    let isMounted = true;

    const loadBoardStatuses = async () => {
      if (!effectiveBoardId) {
        setBoardScopedStatusOptions([]);
        return;
      }

      setIsLoadingStatusOptions(true);
      try {
        const statuses = await getTicketStatuses(effectiveBoardId);
        if (!isMounted) return;
        setBoardScopedStatusOptions(
          statuses.map((status) => ({
            value: status.status_id,
            label: status.name ?? '',
            is_closed: status.is_closed,
            board_id: effectiveBoardId,
          })),
        );
      } catch (error) {
        console.error('[BentoHero] Failed to load board statuses:', error);
        if (isMounted) {
          setBoardScopedStatusOptions([]);
        }
      } finally {
        if (isMounted) {
          setIsLoadingStatusOptions(false);
        }
      }
    };

    loadBoardStatuses();

    return () => {
      isMounted = false;
    };
  }, [effectiveBoardId]);

  useEffect(() => {
    let isMounted = true;

    const loadBoardCategories = async () => {
      if (!effectiveBoardId) {
        setBoardCategories([]);
        setPendingBoardConfig(null);
        return;
      }

      fetchingBoardIdRef.current = effectiveBoardId;
      setIsLoadingBoardConfig(true);
      try {
        const data = await getTicketCategoriesByBoard(effectiveBoardId);
        if (!isMounted || fetchingBoardIdRef.current !== effectiveBoardId) return;
        const categories = Array.isArray(data.categories) ? data.categories : [];
        setBoardCategories(categories);
        if (effectiveBoardId === ticket.board_id) {
          setSavedBoardConfig(data.boardConfig);
          setPendingBoardConfig(null);
        } else {
          setPendingBoardConfig(data.boardConfig);
        }
      } catch (error) {
        console.error('[BentoHero] Failed to load board categories:', error);
        if (isMounted) {
          setBoardCategories([]);
          if (effectiveBoardId !== ticket.board_id) {
            setPendingBoardConfig(null);
          }
        }
      } finally {
        if (isMounted) {
          setIsLoadingBoardConfig(false);
        }
      }
    };

    loadBoardCategories();

    return () => {
      isMounted = false;
    };
  }, [effectiveBoardId, ticket.board_id]);

  useEffect(() => {
    if (!pendingChanges.board_id || !pendingBoardConfig || !savedBoardConfig) {
      return;
    }

    if (ignoredPriorityResetBoardRef.current === pendingChanges.board_id) {
      return;
    }

    if (savedBoardConfig.priority_type !== pendingBoardConfig.priority_type) {
      handlePendingChange('priority_id', null);
    }
  }, [handlePendingChange, pendingBoardConfig, pendingChanges.board_id, savedBoardConfig]);

  const displayedStatusId = displayValue('status_id');
  const displayedCategoryId = displayValue('subcategory_id') || displayValue('category_id');
  const baseScopedStatusOptions = boardScopedStatusOptions.length > 0
    ? boardScopedStatusOptions
    : statusOptions.filter((option) => option.board_id === effectiveBoardId || option.value === displayedStatusId);
  // The displayed status must stay in the list even when the board fetch
  // returns only board-scoped rows (global/legacy statuses live on no board);
  // otherwise the select renders blank for a perfectly valid ticket.
  const scopedStatusOptions =
    displayedStatusId && !baseScopedStatusOptions.some((option) => option.value === displayedStatusId)
      ? [...baseScopedStatusOptions, ...statusOptions.filter((option) => option.value === displayedStatusId)]
      : baseScopedStatusOptions;

  // Priority options may carry the priority color; render it as a dot. A board
  // only offers the priority family its priority_type declares, so a custom board
  // hides leftover ITIL priorities — except the one this ticket already carries.
  const effectiveBoardConfig = pendingBoardConfig ?? savedBoardConfig;
  const displayedPriorityId = displayValue('priority_id');
  const priorityJsxOptions = useMemo<SelectOption[]>(
    () =>
      filterPrioritiesForBoard(
        priorityOptions.filter((option) => option.value !== 'all'),
        effectiveBoardConfig?.priority_type,
        { keep: (option) => option.value === displayedPriorityId }
      )
        .map((option) => ({
          value: option.value,
          textValue: option.label,
          label: (
            <span className="inline-flex items-center gap-2 min-w-0">
              <span
                className="inline-block w-2 h-2 rounded-full flex-shrink-0"
                style={{ backgroundColor: option.color || 'rgb(var(--color-border-400))' }}
              />
              <span className="truncate">{option.label}</span>
            </span>
          ),
        })),
    [priorityOptions, effectiveBoardConfig?.priority_type, displayedPriorityId],
  );

  // D5: an ITIL ticket may hold a priority with no Impact/Urgency — a direct priority change
  // clears the pair — and the hero is where that priority is changed.
  const itilAssessmentMissing =
    effectiveBoardConfig?.priority_type === 'itil' && !(ticket.itil_impact && ticket.itil_urgency);

  // The team currently assigned to the ticket, resolved from the teams pool so
  // the picker can sit beside a compact team badge (mirrors the legacy layout).
  const assignedTeam = useMemo(
    () => (ticket.assigned_team_id ? teams?.find((team) => team.team_id === ticket.assigned_team_id) ?? null : null),
    [teams, ticket.assigned_team_id],
  );
  const assignedTeamAvatarUrl = useTeamAvatarUrl(assignedTeam?.team_id, assignedTeam?.tenant, getTeamAvatarUrlsBatch);

  const dueRaw = displayValue('due_date');
  const dueDate = dueRaw ? new Date(dueRaw as unknown as string) : undefined;

  const handleDueDateChange = (date: Date | undefined) => {
    if (!date) {
      handlePendingChange('due_date', null);
      return;
    }
    // Preserve the existing time-of-day when only the date changes.
    const next = new Date(date);
    if (dueDate && !Number.isNaN(dueDate.getTime())) {
      next.setHours(dueDate.getHours(), dueDate.getMinutes(), 0, 0);
    }
    handlePendingChange('due_date', next.toISOString());
  };

  // Re-derive the SLA countdown once a minute so "2h left" doesn't go stale
  // while the screen sits open (mirrors SlaClocksTile).
  const [slaTick, setSlaTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setSlaTick((n) => n + 1), 60_000);
    return () => clearInterval(interval);
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const slaClocks = useMemo(() => computeSlaClocks(ticket), [ticket, slaTick]);

  const committingTitleRef = React.useRef(false);
  const commitTitle = async () => {
    // Enter calls this, which unmounts the input and fires onBlur → a second
    // call; guard so the title is only submitted once.
    if (committingTitleRef.current) return;
    committingTitleRef.current = true;
    setIsEditingTitle(false);
    const next = titleDraft.trim();
    try {
      if (next && next !== displayedTitle) {
        handlePendingChange('title', next);
      } else {
        setTitleDraft(displayedTitle);
      }
    } finally {
      committingTitleRef.current = false;
    }
  };

  const handleBoardChange = useCallback((value: string) => {
    ignoredPriorityResetBoardRef.current = null;
    handlePendingChange('board_id', value);
    if (value === (originalTicketValues.board_id ?? null)) {
      // Returning to the saved board: drop the board-driven overrides instead
      // of leaving cleared values staged — {status_id: null} with no pending
      // board would pass the destination-status gate yet always fail to save.
      // Must read the latest staged state (not this render's closure): the
      // async priority-type reset may have staged priority_id in a commit
      // this handler's render never saw.
      setPendingChanges((prev) => {
        const next = { ...prev };
        delete next.status_id;
        delete next.category_id;
        delete next.subcategory_id;
        if (next.priority_id === null) {
          delete next.priority_id;
        }
        return next;
      });
    } else {
      handlePendingChange('status_id', null);
      handlePendingChange('category_id', null);
      handlePendingChange('subcategory_id', null);
    }
  }, [handlePendingChange, originalTicketValues]);

  const handleSaveChanges = useCallback(async () => {
    if (!hasUnsavedChanges || requiresDestinationStatusSelection || hasActiveLiveConflict) {
      return;
    }

    setIsSaving(true);
    try {
      const changes: Record<string, unknown> = { ...pendingChanges };
      // attributes also carries the watch list, so merge onto the LATEST
      // persisted attributes rather than a buffered copy.
      if (hasDescriptionContentChanged) {
        changes.attributes = {
          ...(ticket.attributes ?? {}),
          description: serializeTicketRichTextContent(descriptionContent),
        };
      }
      const saveOptions = notificationSuppression.suppressContactNotifications
        ? notificationSuppression
        : undefined;

      if (onBatchSelectChange) {
        const result = saveOptions
          ? await onBatchSelectChange(changes, saveOptions)
          : await onBatchSelectChange(changes);
        if (result === false) {
          return;
        }
      } else {
        for (const [field, value] of Object.entries(pendingChanges)) {
          await onSelectChange(field as keyof ITicket, value);
        }
        if (hasDescriptionContentChanged && onUpdateDescription) {
          const descriptionSaved = await onUpdateDescription(
            serializeTicketRichTextContent(descriptionContent),
          );
          if (descriptionSaved === false) {
            return;
          }
        }
      }

      setOriginalTicketValues((prev) => ({ ...prev, ...pendingChanges }));
      setPendingChanges({});
      originalDescriptionRef.current = descriptionContent;
      descriptionUploadSession.resetDraftTracking();
      setHasDescriptionContentChanged(false);
      setIsEditingDescription(false);
      setNotificationSuppression(defaultNotificationSuppression());
      setIsEditingTitle(false);
      setSaveSuccess(true);
      if (saveSuccessTimeoutRef.current) {
        clearTimeout(saveSuccessTimeoutRef.current);
      }
      saveSuccessTimeoutRef.current = setTimeout(() => setSaveSuccess(false), 3000);
    } catch (error) {
      console.error('[BentoHero] Failed to save hero changes:', error);
    } finally {
      setIsSaving(false);
    }
  }, [
    descriptionContent,
    descriptionUploadSession,
    hasActiveLiveConflict,
    hasDescriptionContentChanged,
    hasUnsavedChanges,
    notificationSuppression,
    onBatchSelectChange,
    onSelectChange,
    onUpdateDescription,
    pendingChanges,
    requiresDestinationStatusSelection,
    ticket.attributes,
  ]);

  usePageSaveShortcut(handleSaveChanges, {
    enabled: hasUnsavedChanges && !requiresDestinationStatusSelection && !hasActiveLiveConflict && !isSaving,
  });

  const resetPendingChanges = useCallback(() => {
    setPendingChanges({});
    setTitleDraft(ticket.title ?? '');
    setIsEditingTitle(false);
    setNotificationSuppression(defaultNotificationSuppression());
    setShowCancelConfirm(false);
    // Routes through the upload session so pasted images get the keep/delete
    // prompt before the draft is thrown away.
    if (isEditingDescription) {
      descriptionUploadSession.requestDiscard();
    }
  }, [descriptionUploadSession, isEditingDescription, ticket.title]);

  const handleCancelClick = useCallback(() => {
    if (hasUnsavedChanges) {
      setShowCancelConfirm(true);
      return;
    }
    resetPendingChanges();
  }, [hasUnsavedChanges, resetPendingChanges]);

  // --- Live edit presence + conflict helpers (ported from TicketInfo) ---
  const editingUsersFor = (field: string) => liveEditingUsers?.[field] ?? [];
  const isRemotelyEdited = (field: string) => editingUsersFor(field).length > 0;

  const editingCaption = (field: string): string | null => {
    const users = editingUsersFor(field);
    if (users.length === 0) return null;
    if (users.length === 1) {
      return t('liveUpdates.editing.single', '{{name}} is editing').replace('{{name}}', users[0]);
    }
    return t(
      users.length === 2 ? 'liveUpdates.editing.multiple_one' : 'liveUpdates.editing.multiple_other',
      users.length === 2
        ? '{{name}} and {{count}} other are editing'
        : '{{name}} and {{count}} others are editing',
    )
      .replace('{{name}}', users[0])
      .replace('{{count}}', String(users.length - 1));
  };

  // Report which field this user is editing (focus in / blur out of its cell).
  const editHandlers = (field: string) => ({
    onFocusCapture: () => onLiveEditingFieldChange?.(field),
    onBlurCapture: (event: React.FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        onLiveEditingFieldChange?.(null);
      }
    },
  });

  // Resolve the human-readable remote value for the conflict banner, using the
  // hero's already-present option lists. Only the hero fields are handled.
  const getConflictRemoteValue = (field: string): React.ReactNode => {
    switch (field) {
      case 'title':
        return ticket.title || t('properties.notAvailable', 'N/A');
      case 'status_id':
        return scopedStatusOptions.find((option) => option.value === ticket.status_id)?.label
          ?? t('properties.notAvailable', 'N/A');
      case 'priority_id':
        return priorityOptions.find((option) => option.value === ticket.priority_id)?.label
          ?? t('properties.notAvailable', 'N/A');
      case 'board_id':
        return boardOptions.find((option) => option.value === ticket.board_id)?.label
          ?? t('properties.notAvailable', 'N/A');
      case 'assigned_to': {
        const agent = availableAgents.find((user) => user.user_id === ticket.assigned_to);
        return agent
          ? `${agent.first_name ?? ''} ${agent.last_name ?? ''}`.trim() || t('bento.hero.notAssigned', 'Not assigned')
          : t('bento.hero.notAssigned', 'Not assigned');
      }
      case 'due_date':
        return (ticket.due_date as unknown as string) ?? t('properties.notAvailable', 'N/A');
      case 'response_state': {
        const value = (ticket.response_state as string | null) ?? 'none';
        return responseStateOptions.find((option) => option.value === value)?.label
          ?? t('properties.notAvailable', 'N/A');
      }
      default:
        return t('properties.notAvailable', 'N/A');
    }
  };

  // "Keep yours": re-save the last value this user set for the field (the remote
  // value is already applied to `ticket`), then dismiss the banner.
  const keepMine = (field: string) => {
    const mine = lastLocalEditRef.current[field];
    if (mine !== undefined) void onSelectChange(field as keyof ITicket, mine);
    onKeepLiveConflict?.(field);
  };

  const takeTheirs = (field: string) => {
    if (field === 'board_id') {
      ignoredPriorityResetBoardRef.current = pendingChanges.board_id ?? null;
      fetchingBoardIdRef.current = ticket.board_id ?? null;
      setPendingBoardConfig(null);
      setPendingChanges((prev) => {
        const next = { ...prev };
        delete next.board_id;
        delete next.status_id;
        delete next.category_id;
        delete next.subcategory_id;
        delete next.priority_id;
        return next;
      });
    }
    onTakeLiveConflict?.(field);
  };

  // Wraps a hero control with edit-presence reporting, a remote-edit dim, an
  // "N is editing" caption, and the Keep/Take conflict banner. A plain render
  // helper (not a component) so the control isn't remounted each render.
  const renderLiveField = (field: string, wrapClassName: string, control: React.ReactNode) => {
    const conflict = liveFieldConflicts?.[field];
    const caption = editingCaption(field);
    return (
      <div {...editHandlers(field)}>
        <div
          className={`transition-opacity ${isRemotelyEdited(field) ? 'opacity-60' : ''} ${fieldWrapClass(field)} ${wrapClassName}`.trim()}
        >
          {control}
        </div>
        {caption ? (
          <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">{caption}</p>
        ) : null}
        {conflict ? (
          <FieldConflictBanner
            remoteAuthor={conflict.updatedBy.displayName}
            remoteAt={conflict.updatedAt}
            remoteValue={getConflictRemoteValue(field)}
            onKeepYours={() => keepMine(field)}
            onTakeTheirs={() => takeTheirs(field)}
          />
        ) : null}
      </div>
    );
  };

  return (
    <BentoTile id={id}>
      <div className="@container/hero">
        {/* The title keeps a readable width: when title + actions don't fit on
            one line, the actions wrap to their own row instead of squeezing the
            title into a narrow column. */}
        <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
          <div className="min-w-0 flex-[1_1_28rem]" {...editHandlers('title')}>
            <div className={`transition-opacity ${isRemotelyEdited('title') ? 'opacity-60' : ''}`.trim()}>
              {isEditingTitle && !isFrozen('title') ? (
                <Input
                  id={`${id}-title-input`}
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void commitTitle();
                    if (event.key === 'Escape') {
                      setTitleDraft(displayedTitle);
                      setIsEditingTitle(false);
                    }
                  }}
                  autoFocus
                  className="text-lg font-bold"
                  containerClassName="mb-0"
                />
              ) : (
                <h2 ref={titleRef} className="min-h-control text-lg font-bold text-[rgb(var(--color-text-900))] flex items-center gap-2 min-w-0">
                  <span className="break-words">
                    {ticket.ticket_number ? (
                      <span className="mr-2 font-semibold text-[rgb(var(--color-text-400))]">#{ticket.ticket_number}</span>
                    ) : null}
                    <span>{displayedTitle}</span>
                  </span>
                  {/* A frozen title (read-only screen or a field this source cannot write) offers no edit. */}
                  {!isFrozen('title') && <button
                    id={`${id}-title-edit`}
                    type="button"
                    aria-label={t('bento.hero.editTitle', 'Edit title')}
                    className="text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-text-700))] flex-shrink-0"
                    onClick={() => setIsEditingTitle(true)}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>}
                </h2>
              )}
            </div>
            {editingCaption('title') ? (
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">{editingCaption('title')}</p>
            ) : null}
            {liveFieldConflicts?.['title'] ? (
              <FieldConflictBanner
                remoteAuthor={liveFieldConflicts['title']!.updatedBy.displayName}
                remoteAt={liveFieldConflicts['title']!.updatedAt}
                remoteValue={getConflictRemoteValue('title')}
                onKeepYours={() => keepMine('title')}
                onTakeTheirs={() => takeTheirs('title')}
              />
            ) : null}
          </div>

          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {ticket.escalated ? (
              <span
                id={`${id}-escalated-chip`}
                className="inline-flex items-center gap-1 rounded-full bg-red-100 dark:bg-red-500/20 px-2.5 py-0.5 text-xs font-semibold text-red-800 dark:text-red-300"
              >
                <Flame className="h-3 w-3" />
                {t('bento.hero.escalated', 'Escalated')}{typeof ticket.escalation_level === 'number' && ticket.escalation_level > 0 ? ` · L${ticket.escalation_level}` : ''}
              </span>
            ) : null}
            {!hideSlaStatus && slaClocks.policyApplied ? (
              <span
                id={`${id}-sla-slab`}
                className="text-xs font-medium text-[rgb(var(--color-text-500))]"
              >
                {t('bento.hero.resolutionSla', 'Resolution SLA:')}{' '}
                <span
                  className={
                    slaClocks.resolution.state === 'overdue' || slaClocks.resolution.state === 'missed'
                      ? 'font-semibold text-red-700 dark:text-red-400'
                      : slaClocks.resolution.state === 'met'
                        ? 'font-semibold text-green-700 dark:text-green-400'
                        : 'font-semibold text-amber-700 dark:text-amber-400'
                  }
                >
                  {formatSlaLabel(slaClocks.resolution.label, t)}
                </span>
              </span>
            ) : null}
            {timerControl}
            {onResolveAndClose ? (
              <Button
                id={`${id}-resolve-and-close-button`}
                type="button"
                variant="default"
                size="sm"
                onClick={onResolveAndClose}
                disabled={workflowLocked || isFrozen('status_id') || resolveAndCloseDisabled}
                className="flex items-center gap-1.5"
              >
                <CheckCircle className="h-3.5 w-3.5" />
                {t('info.resolveAndClose', 'Resolve and close')}
              </Button>
            ) : null}
            <Button
              id={`${id}-all-fields-button`}
              variant="outline"
              size="sm"
              onClick={onOpenAllFields}
              className="flex items-center gap-1.5"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {t('bento.hero.allFields', 'All fields')}
            </Button>
            {moreActions}
          </div>
        </div>

        {/* Metadata and the personal "My group" control span the full hero
            width under the title row. */}
        <div className="mt-fact flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <div id={`${id}-meta-line`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[rgb(var(--color-text-500))]">
            <p>
              {openedByName
                ? t('bento.tiles.openedBy', 'Opened by {{name}}', { name: openedByName })
                : t('bento.tiles.opened', 'Opened')}
              {ticket.source ? ` ${t('bento.tiles.viaSource', 'via {{source}}', { source: String(ticket.source).replace(/_/g, ' ') })}` : ''}
            </p>
            {customerLabel ? (
              <span id={`${id}-customer-chip`} className="font-medium text-[rgb(var(--color-text-700))]">
                {customerLabel}
              </span>
            ) : null}
            {heroMeta}
            {ticket.ticket_id && onTagsChange ? (
              <div id={`${id}-tags-row`} className="flex items-center gap-1 flex-wrap">
                <Tag className="h-3 w-3" aria-hidden="true" />
                <TagManager
                  entityId={ticket.ticket_id}
                  entityType="ticket"
                  initialTags={tags ?? []}
                  onTagsChange={onTagsChange}
                  useInlineInput
                  readOnly={dataSource.screen.readOnly === true}
                />
              </div>
            ) : null}
          </div>
          {/* Personal "My group" control: under the title row, outside the shared field tiles.
              Rendered only when a composition layer supplies it (absent in AlgaDesk). */}
          {ticket.ticket_id && activityCrossFeature?.renderActivityGroupControl ? (
            <div>
              {activityCrossFeature.renderActivityGroupControl({
                id: `${id}-activity-group`,
                activityType: 'ticket',
                activityId: ticket.ticket_id,
                // Built from SAVED state (props), not unsaved hero edits. Same id resolution as
                // TicketDetails' additionalAgentsForInfo, so the key matches TicketInfo's.
                assignmentKey: buildTicketAssignmentKey(ticket.assigned_to, additionalAgents?.map((a) => a.additional_user_id || a.assigned_to)),
                initialOnMyList: initialOnMyActivityList,
              })}
            </div>
          ) : null}

        </div>

        {hasUnsavedChanges ? (
          <Alert id={`${id}-unsaved-changes-banner`} variant="warning" className="mt-field">
            <AlertDescription>
              {t('info.unsavedChanges', 'You have unsaved changes. Click "Save changes" to apply them.')}
            </AlertDescription>
          </Alert>
        ) : null}

        {requiresDestinationStatusSelection ? (
          <Alert id={`${id}-destination-status-warning`} variant="warning" className="mt-field">
            <AlertDescription>
              {t('bento.hero.selectDestinationStatus', 'Select a status for the new board before saving.')}
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Two balanced rows at hero width: triage state (status, owner,
            priority, reply) first, then routing (due, board, category). */}
        <div className="@container mt-field">
        <div className="grid grid-cols-2 @[720px]:grid-cols-4 gap-field">
          <HeroField label={t('bento.hero.status', 'Status')}>
            {renderLiveField('status_id', '', (
              <CustomSelect
                id={`${id}-status-select`}
                placeholder={t('bento.hero.status', 'Status')}
                value={displayValue('status_id') ?? ''}
                options={scopedStatusOptions}
                onValueChange={(value: string) => handlePendingChange('status_id', value)}
                disabled={workflowLocked || isFrozen('status_id') || isLoadingStatusOptions}
                className="!w-full"
              />
            ))}
          </HeroField>
          <HeroField label={t('bento.hero.assignedTo', 'Assigned to')}>
            {renderLiveField('assigned_to', 'flex items-center gap-1.5', (
              <>
              <UserAndTeamPicker
                id={`${id}-assignee-picker`}
                value={displayValue('assigned_to') ?? ''}
                onValueChange={(value) => handlePendingChange('assigned_to', value)}
                onTeamSelect={async (teamId) => {
                  await onAssignTeam?.(teamId);
                }}
                users={assignableAgentsOf(availableAgents)}
                // LEVERAGE: pattern client-it-picker-group — TicketInfo and BentoHero each build the same Client IT userGroups from clientItUserIds
                userGroups={clientItUserIds?.length
                  ? [{ label: t('info.clientItGroup', 'Client IT'), userIds: clientItUserIds }]
                  : undefined}
                teams={teams ?? []}
                getUserAvatarUrlsBatch={getUserAvatarUrlsBatch}
                getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatch}
                labelStyle="none"
                buttonWidth="full"
                className="min-w-0 flex-1"
                size="sm"
                placeholder={unresolvedAssigneeLabel({
                  savedAssigneeId: ticket.assigned_to,
                  savedAssigneeName: savedAssigneeName(ticket.assigned_to, ticket.assigned_to_name, availableAgents),
                  currentValue: displayValue('assigned_to'),
                  selectableUserIds: assignableAgentsOf(availableAgents).map((user) => user.user_id),
                }) ?? t('bento.hero.notAssigned', 'Not assigned')}
                disabled={workflowLocked || isFrozen('assigned_to')}
              />
              {assignedTeam ? (
                <Tooltip content={assignedTeam.team_name}>
                  <Badge variant="info" size="sm" className="gap-1 cursor-help">
                    <TeamAvatar
                      teamId={assignedTeam.team_id}
                      teamName={assignedTeam.team_name}
                      avatarUrl={assignedTeamAvatarUrl}
                      size="xs"
                    />
                  </Badge>
                </Tooltip>
              ) : null}
              {/* Additional agents live in the Team tile; not repeated here. */}
              </>
            ))}
          </HeroField>
          <HeroField label={t('bento.hero.priority', 'Priority')} className="relative">
            {renderLiveField('priority_id', '', (
              <CustomSelect
                id={`${id}-priority-select`}
                placeholder={t('bento.hero.priority', 'Priority')}
                value={displayValue('priority_id') ?? ''}
                options={priorityJsxOptions}
                onValueChange={(value: string) => handlePendingChange('priority_id', value)}
                disabled={workflowLocked || isFrozen('priority_id')}
                className="!w-full"
              />
            ))}
            {/* D5: changing the priority here clears Impact and Urgency, so say so when the ticket
                on an ITIL board carries no assessment. On a wide ticket the note stands beside the label:
                under one field it opened an empty band under the three next to it. */}
            {itilAssessmentMissing ? (
              <p
                className="mt-1 text-xs text-[rgb(var(--color-text-500))] @[1000px]/hero:absolute @[1000px]/hero:right-0 @[1000px]/hero:top-0 @[1000px]/hero:mt-0 @[1000px]/hero:max-w-[calc(100%-4rem)] @[1000px]/hero:truncate @[1000px]/hero:text-[11px] @[1000px]/hero:leading-[15px]"
                id={`${id}-itil-not-assessed`}
              >
                {t('itil.impact', 'Impact')} × {t('itil.urgency', 'Urgency')}: {t('itil.notAssessed', 'Not assessed')}
              </p>
            ) : null}
          </HeroField>
          {responseStateTrackingEnabled ? (
            <HeroField label={t('bento.hero.replyStatus', 'Reply status')}>
              {renderLiveField('response_state', '', (
                <CustomSelect
                id={`${id}-response-state-select`}
                placeholder={t('bento.hero.replyStatus', 'Reply status')}
                value={displayValue('response_state') ?? 'none'}
                options={responseStateOptions}
                onValueChange={(value: string) =>
                    handlePendingChange('response_state', value === 'none' ? null : value)
                  }
                  disabled={isFrozen('response_state')}
                  className="!w-full"
                />
              ))}
            </HeroField>
          ) : null}
          {/* Narrow hero: routing fields stay one click away in All fields. */}
          <HeroField label={t('bento.hero.due', 'Due')} className="hidden @[720px]:block">
            {renderLiveField('due_date', '', (
              <DatePicker
                id={`${id}-due-date-picker`}
                value={dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : undefined}
                onChange={handleDueDateChange}
                placeholder={t('bento.hero.noDueDate', 'No due date')}
                disabled={isFrozen('due_date')}
                collapsible
              />
            ))}
          </HeroField>
          <HeroField label={t('bento.hero.board', 'Board')} className="hidden @[720px]:block">
            {renderLiveField('board_id', '', (
              <CustomSelect
                id={`${id}-board-select`}
                placeholder={t('bento.hero.board', 'Board')}
                value={displayValue('board_id') ?? ''}
                options={boardOptions}
                onValueChange={handleBoardChange}
                disabled={workflowLocked || isFrozen('board_id')}
                className="!w-full"
              />
            ))}
          </HeroField>
          <HeroField label={t('bento.hero.category', 'Category')} className="hidden @[720px]:block col-span-2">
            {renderLiveField('category_id', '', (
              <CategoryPicker
                id={`${id}-category-select`}
                categories={boardCategories}
                selectedCategories={displayedCategoryId ? [displayedCategoryId] : []}
                onSelect={(categoryIds) => {
                  // LEVERAGE: pattern ticket-category-selection — Grid and Entry both stage parent/subcategory IDs.
                  const selectedId = categoryIds[0];
                  if (!selectedId || selectedId === 'no-category') {
                    handlePendingChange('category_id', null);
                    handlePendingChange('subcategory_id', null);
                    return;
                  }

                  const selectedCategory = boardCategories.find((category) => category.category_id === selectedId);
                  if (selectedCategory?.parent_category) {
                    handlePendingChange('category_id', selectedCategory.parent_category);
                    handlePendingChange('subcategory_id', selectedId);
                  } else {
                    handlePendingChange('category_id', selectedId);
                    handlePendingChange('subcategory_id', null);
                  }
                }}
                placeholder={t('bento.hero.category', 'Category')}
                multiSelect={false}
                disabled={workflowLocked || isFrozen('category_id') || isFrozen('subcategory_id') || isLoadingBoardConfig}
                className="!w-full"
              />
            ))}
          </HeroField>
        </div>

        </div>
        {/* With no description yet, tags and the description prompt share one row. */}

        <div id={`${id}-description-section`} className="mt-field">
          {hasDescription || isEditingDescription ? (
          <div className="flex items-center gap-2 mb-label">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
              {t('fields.description', 'Description')}
            </span>
            {!isEditingDescription && !isFrozen('description') ? (
              <button
                id={`${id}-description-edit`}
                type="button"
                aria-label={t('bento.tiles.editDescription', 'Edit description')}
                className="text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-text-700))]"
                onClick={() => {
                  originalDescriptionRef.current = descriptionContent;
                  setHasDescriptionContentChanged(false);
                  setIsEditingDescription(true);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {emailView.switcher}
          </div>
          ) : null}

          {isEditingDescription ? (
            <div className="min-w-0 w-full">
              <TextEditor
                id={`${id}-description-editor`}
                initialContent={descriptionContent}
                searchMentions={searchUsersForMentions}
                uploadFile={descriptionUploadSession.uploadFile}
                onContentChange={(content: PartialBlock[]) => {
                  setDescriptionContent(content);
                  if (originalDescriptionRef.current) {
                    const originalStr = serializeTicketRichTextContent(originalDescriptionRef.current);
                    const currentStr = serializeTicketRichTextContent(content);
                    setHasDescriptionContentChanged(originalStr !== currentStr);
                  }
                }}
              />
            </div>
          ) : hasDescription ? (
            <>
              <div
                ref={descriptionBodyRef}
                // The editor keeps 54px each side for its drag handles, which a reader never sees.
                className={`text-sm [&_.bn-editor]:!px-0 ${descriptionExpanded ? 'max-h-[60vh] overflow-y-auto overscroll-contain pr-1' : 'max-h-40 overflow-hidden'}`}
              >
                {emailView.body(
                  <RichTextViewer id={`${id}-description-view`} content={descriptionContent} />,
                )}
              </div>
              {descriptionOverflows || descriptionExpanded ? (
                <button
                  id={`${id}-description-expand`}
                  type="button"
                  aria-expanded={descriptionExpanded}
                  className="text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline mt-1"
                  onClick={() => setDescriptionExpanded((value) => !value)}
                >
                  {descriptionExpanded ? t('bento.tiles.showLess', 'Show less') : t('bento.tiles.showMore', 'Show more')}
                </button>
              ) : null}
            </>
          ) : isFrozen('description') ? null : (
            <button
              id={`${id}-description-empty`}
              type="button"
              className="flex w-full items-center gap-2 rounded-md border border-dashed border-[rgb(var(--color-border-300))] px-3 py-1.5 text-left text-sm text-[rgb(var(--color-text-500))] hover:border-[rgb(var(--color-primary-400))] hover:text-[rgb(var(--color-text-700))]"
              onClick={() => {
                originalDescriptionRef.current = descriptionContent;
                setHasDescriptionContentChanged(false);
                setIsEditingDescription(true);
              }}
            >
              <Plus className="h-4 w-4 flex-shrink-0" />
              {t('bento.tiles.addDescriptionPrompt', 'Add a description — what is the problem, and what does the customer need?')}
            </button>
          )}

        </div>

        {/* The bar is also the only exit from an open description editor, so it
            shows while editing even before anything is typed. */}
        {hasUnsavedChanges || isEditingDescription ? (
          <div
            id={`${id}-save-bar`}
            className="mt-field flex flex-wrap items-center gap-3 border-t border-[rgb(var(--color-border-200))] pt-field"
          >
            <TicketNotificationSuppressionControl
              idPrefix={`${id}-save-bar`}
              value={notificationSuppression}
              onChange={setNotificationSuppression}
              disabled={isSaving}
              className="min-w-[260px]"
            />
            {saveSuccess ? (
              <span className="text-sm text-green-700">{t('info.saved', 'Saved')}</span>
            ) : null}
            <div className="flex-1" />
            <Button
              id={`${id}-cancel-btn`}
              type="button"
              variant="outline"
              onClick={handleCancelClick}
              disabled={isSaving}
            >
              {t('actions.cancel', 'Cancel')}
            </Button>
            <Button
              id={`${id}-save-changes-btn`}
              type="button"
              onClick={handleSaveChanges}
              disabled={isSaving || !hasUnsavedChanges || requiresDestinationStatusSelection || hasActiveLiveConflict}
            >
              <span className="font-bold">
                {isSaving
                  ? t('common:actions.saving')
                  : `${t('common:actions.saveChanges')} *`}
              </span>
              {!isSaving ? <Save className="ml-2 h-4 w-4" /> : null}
            </Button>
          </div>
        ) : null}
        {hasActiveLiveConflict ? (
          <p className="mt-2 text-sm text-amber-700">
            {t('info.resolveLiveConflict', 'Resolve live update conflicts before saving your changes.')}
          </p>
        ) : null}
      </div>
      <ConfirmationDialog
        id={`${id}-cancel-confirm-dialog`}
        isOpen={showCancelConfirm}
        onClose={() => setShowCancelConfirm(false)}
        onConfirm={resetPendingChanges}
        title={t('info.discardChangesTitle', 'Discard changes')}
        message={t('info.discardChangesMessage', 'You have unsaved changes. Are you sure you want to discard them?')}
        confirmLabel={t('info.discardChanges', 'Discard changes')}
        cancelLabel={t('actions.cancel', 'Cancel')}
      />
      <ConfirmationDialog
        id={`${id}-description-clipboard-draft-cancel-dialog`}
        isOpen={descriptionUploadSession.showDraftCancelDialog}
        onClose={() => descriptionUploadSession.setShowDraftCancelDialog(false)}
        onConfirm={descriptionUploadSession.deleteTrackedDraftClipboardImages}
        onCancel={descriptionUploadSession.keepDraftClipboardImages}
        title={t('conversation.clipboardDraftCancelTitle', 'Pasted images detected')}
        message={t('info.clipboardDraftMessage', 'This description includes pasted images that were already uploaded as ticket documents. Keep them, or delete them permanently?')}
        confirmLabel={t('conversation.deleteUploadedImages', 'Delete images')}
        thirdButtonLabel={t('conversation.keepUploadedImages', 'Keep images')}
        cancelLabel={t('quickAdd.continueEditing', 'Continue editing')}
        isConfirming={descriptionUploadSession.isDeletingDraftImages}
      />
    </BentoTile>
  );
}

export default BentoHero;
