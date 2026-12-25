'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { MutableRefObject } from 'react';
import type { PartialBlock } from '@blocknote/core';
import type { TicketCommentTimeEntryInput } from '@alga-psa/types';
import type { CommentTimeLogDraft, CommentTimeLogFieldDraft } from '@alga-psa/ui/context';
import type { CommentTimeLogState } from '../CommentTimeLogControl';
import { dateToWallTimeString, getUserTimeZone, zonedWallTimeToUtc } from '@alga-psa/core';
import { splitEmbeddedNewlineBlocks } from '@alga-psa/formatting/normalizeBlocks';
import { hasAuthoredEditorContent, hasEditorContent, type EditorContentBlock } from '@alga-psa/ui/editor/hasEditorContent';
import { audienceIsInternal, defaultAudienceAmong, nativeComposerAudiences, type ComposerAudience, type NativeComposerAudience } from '../CommentAudienceControl';
import { commentEmailRecipientsDraftHasErrors, commentEmailRecipientsPayload, emptyCommentEmailRecipientsDraft, type CommentEmailRecipientsDraft, type CommentEmailRecipientsPayload } from '../CommentEmailRecipientsControl';
import type { TicketNotificationSuppressionValue } from '../TicketNotificationSuppressionControl';
import { preservePrefilledComment } from '../../../lib/commentNoise';
import type { useTicketRichTextUploadSession } from '../useTicketRichTextUploadSession';
import type { StagedCommentAttachments } from '../../../lib/ticketDataSource';

export const NO_STATUS_CHANGE = '__no_status_change__';

export const DEFAULT_BLOCK: PartialBlock[] = [{
  type: 'paragraph',
  props: {
    textAlignment: 'left',
    backgroundColor: 'default',
    textColor: 'default',
  },
  content: [{ type: 'text', text: '', styles: {} }],
}];

/** The argument tuple every host hands to `onAddNewComment`. */
export type ComposerSubmitArgs = [
  isInternal: boolean,
  isResolution: boolean,
  statusAfterPostingId?: string | null,
  options?: TicketNotificationSuppressionValue,
  schedule?: { publishAt: string; timeZone: string } | null,
  emailRecipients?: CommentEmailRecipientsPayload,
  audienceId?: ComposerAudience | null,
  timeEntry?: TicketCommentTimeEntryInput,
];

export type ComposerPlacement = 'top' | 'bottom';

export interface TicketCommentComposerParams {
  /** The data source's conversation audiences; `null` means the ordinary Internal switch applies. */
  configuredAudiences: readonly ComposerAudience[] | null;
  /** The host's own condition for showing the audience select (classic also hides it on the portal). */
  audienceSelectable: boolean;
  /** Whether the host offers one-off Cc/Bcc on this composer. */
  allowEmailRecipients: boolean;
  defaultNotificationSuppression: () => TicketNotificationSuppressionValue;
  /** Preferred audience from the host's conversation configuration. */
  preferredAudience?: ComposerAudience | null;
  statusAfterPostingOptions?: readonly { value: string; is_closed?: boolean }[];
  timeLogAvailable?: boolean;
  /** The portal can post public comments only. */
  portalSubmit?: boolean;
  readOnly?: boolean;
  /** An inline reply occupies the bottom slot and takes priority over opening a closed draft by prefill. */
  bottomOccupied?: boolean;
  /** The conversation can be hidden by its host while keeping the draft mounted. */
  surfaceVisible?: boolean;
  /**
   * Visibility to seed when the composer opens without an audience select; `null` leaves it alone.
   * Host policy as data: classic reads the active tab, Bento reads `defaultReplyInternal`.
   */
  seedVisibility?: (wasOpen: boolean) => 'client' | 'internal' | null;
  /** Visibility before the first open (Bento seeds it from `defaultReplyInternal`). */
  initialInternal?: boolean;
  draft?: TicketCommentDraft;
  editorKey?: number;
  stagedAttachments?: StagedCommentAttachments;
  canPublishStagedCommentAttachments?: (audience: ComposerAudience | null) => boolean;
}

function getOfferedAudiences(configuredAudiences: readonly ComposerAudience[] | null, needsNativeAudience: boolean) {
  const audiences = configuredAudiences ?? [];
  return needsNativeAudience ? nativeComposerAudiences(audiences) : audiences;
}

interface PrefillOwnership {
  requiresAudiencePicker: boolean;
  visibility?: TicketComposerPrefill['visibility'];
}

type DraftOperationPhase = 'submitting' | 'discarding';
interface DraftOperation {
  phase: DraftOperationPhase;
  committing: boolean;
}
type CompleteDraftOperation = (cleanup: () => void) => void;

interface DraftDestination {
  audience: ComposerAudience | null;
  isInternal: boolean;
}

/** A resolution and its close are committed together after any close-rule override. */
export interface PendingResolutionClose {
  content: string;
  suppression: TicketNotificationSuppressionValue;
  isInternal: boolean;
  emailRecipients?: CommentEmailRecipientsPayload;
  audienceId?: NativeComposerAudience | null;
  timeEntry?: TicketCommentTimeEntryInput;
}

export interface PendingComposerResolution extends PendingResolutionClose {
  readonly draftRevision: number;
  readonly stagedFiles: readonly unknown[];
}

interface DraftRecord {
  pendingResolution: PendingComposerResolution | null;
  generation: number;
  revision: number;
  restoreOnMount: boolean;
  blocks?: PartialBlock[];
  writeContent: PartialBlock[];
  hasContent: boolean;
  hasEditorChanges: boolean;
  prefill: PrefillOwnership | null;
  isOpen: boolean;
  placement: ComposerPlacement;
  isInternal?: boolean;
  audience?: ComposerAudience | null;
  isResolution: boolean;
  isSchedule: boolean;
  scheduledPublishAt?: Date;
  statusAfterPostingId: string;
  notificationSuppression?: TicketNotificationSuppressionValue;
  recipients: CommentEmailRecipientsDraft;
  recipientsExpanded: boolean;
  timeDescription: string;
  timeLog: { fields?: CommentTimeLogFieldDraft; draft?: CommentTimeLogDraft } | null;
}

function emptyDraftRecipients() {
  return { recipients: emptyCommentEmailRecipientsDraft(), recipientsExpanded: false };
}

function emptyDraft(generation: number, revision = 0): DraftRecord {
  return {
    generation, revision, restoreOnMount: false, writeContent: DEFAULT_BLOCK, hasContent: false, hasEditorChanges: false,
    prefill: null, isOpen: false, placement: 'top', isResolution: false, isSchedule: false,
    statusAfterPostingId: NO_STATUS_CHANGE, pendingResolution: null, timeDescription: '', timeLog: null, ...emptyDraftRecipients(),
  };
}

function resolveScheduledInstant(scheduledPublishAt: Date | undefined) {
  if (!scheduledPublishAt) return null;
  try {
    return zonedWallTimeToUtc(dateToWallTimeString(scheduledPublishAt), getUserTimeZone());
  } catch {
    return null;
  }
}

type DraftUpdate<T> = T | ((value: T) => T);
function resolveUpdate<T>(update: DraftUpdate<T>, value: T): T {
  return typeof update === 'function' ? (update as (value: T) => T)(value) : update;
}

const noFiles: readonly unknown[] = [];
const emptyStaging: StagedCommentAttachments = {
  subscribe: () => () => {},
  getSnapshot: () => noFiles,
  lockEdits: () => () => {},
  clear: () => {},
};

/** TicketDetails owns this record across layouts. Standalone conversation hosts own a local record. */
export function useTicketCommentDraft(stagedAttachments = emptyStaging) {
  const [snapshot, setSnapshot] = useState(() => emptyDraft(0));
  const current = useRef(snapshot);
  const stagedFiles = useSyncExternalStore(stagedAttachments.subscribe, stagedAttachments.getSnapshot, emptyStaging.getSnapshot);
  const stagedDestinations = useMemo(() => new Map<unknown, DraftDestination | null>(), [stagedAttachments]);

  const trackStagedDestinations = useCallback((readDestination: () => DraftDestination | null) => {
    if (stagedAttachments === emptyStaging) return;
    const reconcile = (destination: DraftDestination | null) => {
      const files = new Set(stagedAttachments.getSnapshot());
      for (const entry of stagedDestinations.keys()) {
        if (!files.has(entry)) stagedDestinations.delete(entry);
      }
      for (const entry of files) {
        if (!stagedDestinations.has(entry)) stagedDestinations.set(entry, destination);
      }
    };
    // An entry already present on first mount has no known selection. Keep any
    // ownership recorded by the previous layout.
    reconcile(null);
    return stagedAttachments.subscribe(() => reconcile(readDestination()));
  }, [stagedAttachments, stagedDestinations]);

  const stagedFileMatches = (entry: unknown, destination: DraftDestination) => {
    const staged = stagedDestinations.get(entry);
    return staged?.audience === destination.audience && staged.isInternal === destination.isInternal;
  };

  const hasStagingForDestination = (destination: DraftDestination) =>
    stagedAttachments.getSnapshot().some((entry) => stagedFileMatches(entry, destination));

  const clearStagingForDestination = (destination: DraftDestination) => {
    if (stagedAttachments.getSnapshot().some((entry) => !stagedFileMatches(entry, destination))) stagedAttachments.clear();
  };

  const read = useCallback(() => current.current, []);
  const update = useCallback((changes: Partial<DraftRecord>) => {
    const previous = current.current;
    const changed = (key: keyof DraftRecord) => key in changes && !Object.is(changes[key], previous[key]);
    const keys = Object.keys(changes) as (keyof DraftRecord)[];
    if (!keys.some(changed)) return;
    // Remounts and the close dialog do not change what the author intends to post.
    const changesSubmission = keys.some((key) =>
      key !== 'generation' && key !== 'restoreOnMount' && key !== 'pendingResolution' && key !== 'placement'
      && key !== 'recipientsExpanded' && key !== 'timeLog' && changed(key),
    ) || (changed('timeLog') && (Boolean(previous.timeLog) !== Boolean(changes.timeLog) ||
      previous.timeLog?.fields !== changes.timeLog?.fields));
    current.current = { ...previous, ...changes, revision: previous.revision + Number(changesSubmission) };
    setSnapshot(current.current);
  }, []);
  const reset = useCallback((keepOpen = false) => {
    const draft = current.current;
    current.current = {
      ...emptyDraft(draft.generation + 1, draft.revision + 1),
      isOpen: keepOpen && draft.isOpen,
      placement: keepOpen ? draft.placement : 'top',
      timeDescription: draft.timeDescription,
    };
    setSnapshot(current.current);
  }, []);
  const clearContent = useCallback((reason: 'reset' | 'discard' = 'reset') => {
    update({
      generation: current.current.generation + 1,
      restoreOnMount: false,
      pendingResolution: null,
      ...(reason !== 'discard' || current.current.prefill ? emptyDraftRecipients() : {}),
      timeLog: null,
      blocks: undefined, writeContent: DEFAULT_BLOCK, prefill: null, hasContent: false, hasEditorChanges: false,
    });
  }, [update]);

  const trackEditorChange = useCallback((blocks: PartialBlock[], normalizedContent: PartialBlock[], generation: number) => {
    const previous = read();
    if (previous.generation !== generation) return null;
    const hasDraft = previous.prefill
      ? hasAuthoredEditorContent(normalizedContent) : hasEditorContent(normalizedContent);
    const writeContent = previous.prefill
      ? hasDraft ? preservePrefilledComment(normalizedContent) : DEFAULT_BLOCK
      : normalizedContent;
    update({ blocks, writeContent, hasContent: hasDraft, hasEditorChanges: previous.prefill ? hasDraft : true });
    return { writeContent, hasDraft: previous.prefill ? hasDraft : undefined };
  }, [read, update]);

  const pendingOperation = useRef<DraftOperation | null>(null);
  const pendingUploads = useRef(0);
  const pendingSnippets = useRef(0);
  const hasPendingUpload = () => pendingUploads.current > 0;
  const beginUploadOperation = useCallback(() => {
    pendingUploads.current += 1;
    return () => { pendingUploads.current -= 1; };
  }, []);
  const beginSnippetOperation = useCallback(() => {
    const { generation, prefill, audience, isInternal } = current.current;
    pendingSnippets.current += 1;
    return {
      isCurrent: () => {
        const draft = current.current;
        return generation === draft.generation && !pendingOperation.current &&
          (!prefill || (draft.prefill === prefill && draft.audience === audience && draft.isInternal === isInternal));
      },
      finish: () => { pendingSnippets.current -= 1; },
    };
  }, []);
  const getPrefillOperation = () => pendingOperation.current?.phase
    ?? (hasPendingUpload() ? 'uploading' : pendingSnippets.current > 0 ? 'inserting-snippet' : undefined)
    ?? (current.current.pendingResolution ? 'submitting' : undefined);

  const [completedOperation, setCompletedOperation] = useState<DraftOperation | null>(null);
  const completeOperation = (operation: DraftOperation, cleanup: () => void) => {
    if (pendingOperation.current !== operation || operation.committing) return;
    operation.committing = true;
    try {
      cleanup();
    } finally {
      setCompletedOperation(operation);
    }
  };
  const runDraftOperation = async <T,>(
    phase: DraftOperationPhase,
    run: (complete: CompleteDraftOperation) => T,
  ): Promise<Awaited<T> | undefined> => {
    if (pendingOperation.current) return;
    const operation = { phase, committing: false };
    pendingOperation.current = operation;
    let releaseStaging: (() => void) | undefined;
    try {
      if (phase === 'submitting' && current.current.prefill) releaseStaging = stagedAttachments.lockEdits();
      return await run((cleanup) => completeOperation(operation, cleanup));
    } finally {
      if (!operation.committing && pendingOperation.current === operation) pendingOperation.current = null;
      releaseStaging?.();
    }
  };
  // Release the operation only after the render that clears the published or discarded draft.
  useLayoutEffect(() => {
    if (completedOperation && pendingOperation.current === completedOperation) pendingOperation.current = null;
  }, [completedOperation]);

  const completeDiscard = (cleanup: () => void) => {
    const operation = pendingOperation.current;
    if (operation?.phase === 'discarding') completeOperation(operation, cleanup);
    else if (!operation) void runDraftOperation('discarding', (complete) => complete(cleanup));
  };

  return {
    snapshot, read, update, reset, clearContent, trackEditorChange, stagedAttachments, stagedFiles,
    trackStagedDestinations, hasStagingForDestination, clearStagingForDestination,
    pendingOperation, getPrefillOperation, hasPendingUpload, beginUploadOperation, beginSnippetOperation, runDraftOperation, completeDiscard,
  };
}

export type TicketCommentDraft = ReturnType<typeof useTicketCommentDraft> & {
  uploads?: ReturnType<typeof useTicketRichTextUploadSession>;
};

/**
 * The headless, non-visual state of a ticket comment composer: visibility and audience, resolution,
 * close status, notification suppression, schedule, Cc/Bcc, and the submit argument tuple. Classic
 * `TicketConversation` and `BentoTimelineTile` each keep their own layout and policy and share this.
 */
export function useTicketCommentComposer(params: TicketCommentComposerParams) {
  const { configuredAudiences, audienceSelectable: hasAudiencePicker, allowEmailRecipients, portalSubmit = false, seedVisibility, initialInternal = false,
    preferredAudience, statusAfterPostingOptions, timeLogAvailable = false, readOnly = false, bottomOccupied = false,
    surfaceVisible = true, defaultNotificationSuppression } = params;
  const audienceSelectable = hasAudiencePicker && !portalSubmit;
  const defaultAudience = defaultAudienceAmong(configuredAudiences ?? [], preferredAudience);

  const localDraft = useTicketCommentDraft(params.draft ? undefined : params.stagedAttachments);
  const draft: TicketCommentDraft = params.draft ?? localDraft;
  const { snapshot, read, update } = draft;
  const [lastEditorKey, setLastEditorKey] = useState(params.editorKey);
  if (lastEditorKey !== params.editorKey) {
    setLastEditorKey(params.editorKey);
    if (!params.draft) draft.clearContent();
  }
  const { isOpen, placement, isResolution, isSchedule, scheduledPublishAt, statusAfterPostingId } = snapshot;
  const resetTimeLog = useCallback(() => {
    if (read().timeLog) update({ timeLog: null });
  }, [read, update]);
  const timeLogActive = Boolean(timeLogAvailable && snapshot.timeLog);
  const changeTimeLog = (changes: Partial<NonNullable<DraftRecord['timeLog']>>) => {
    const current = read();
    if (current.generation === snapshot.generation && current.timeLog) {
      update({ timeLog: { ...current.timeLog, ...changes } });
    }
  };
  const timeLog: CommentTimeLogState = {
    isActive: timeLogActive,
    blocksSubmit: timeLogActive && !snapshot.timeLog?.draft?.isValid,
    isSuggested: timeLogActive && Boolean(snapshot.timeLog?.draft?.isSuggested),
    draft: snapshot.timeLog?.draft,
    fields: snapshot.timeLog?.fields,
    open: () => { if (!read().timeLog) update({ timeLog: {} }); },
    reset: resetTimeLog,
    onDraftChange: (draft) => changeTimeLog({ draft }),
    onFieldsChange: (fields) => changeTimeLog({ fields }),
  };
  const composerAudience = snapshot.audience === undefined ? defaultAudience : snapshot.audience;
  const notificationSuppression = snapshot.notificationSuppression ?? defaultNotificationSuppression();
  const latestNotificationSuppressionDefault = useRef(defaultNotificationSuppression);

  const setIsOpen = useCallback((isOpen: boolean) => update({ isOpen }), [update]);
  const setIsInternal = useCallback((isInternal: boolean) => update({ isInternal }), [update]);
  const setComposerAudience = useCallback((audience: ComposerAudience | null) => update({ audience }), [update]);
  const setIsResolution = useCallback((isResolution: boolean) => update({ isResolution }), [update]);
  const setIsSchedule = useCallback((isSchedule: boolean) => update({ isSchedule }), [update]);
  const setScheduledPublishAt = useCallback((scheduledPublishAt: Date | undefined) => update({ scheduledPublishAt }), [update]);
  const setStatusAfterPostingId = useCallback((statusAfterPostingId: DraftUpdate<string>) => {
    update({ statusAfterPostingId: resolveUpdate(statusAfterPostingId, read().statusAfterPostingId) });
  }, [read, update]);
  const setNotificationSuppression = useCallback((notificationSuppression: DraftUpdate<TicketNotificationSuppressionValue>) => {
    update({ notificationSuppression: resolveUpdate(notificationSuppression, read().notificationSuppression ?? latestNotificationSuppressionDefault.current()) });
  }, [read, update]);
  const resetEmailRecipients = useCallback(() => update(emptyDraftRecipients()), [update]);
  const setEmailRecipients = useCallback((recipients: DraftUpdate<CommentEmailRecipientsDraft>) => {
    update({ recipients: resolveUpdate(recipients, read().recipients) });
  }, [read, update]);
  const setEmailRecipientsExpanded = useCallback((recipientsExpanded: DraftUpdate<boolean>) =>
    update({ recipientsExpanded: resolveUpdate(recipientsExpanded, read().recipientsExpanded) }), [read, update]);
  const emailRecipients = {
    draft: snapshot.recipients, expanded: snapshot.recipientsExpanded,
    hasErrors: commentEmailRecipientsDraftHasErrors(snapshot.recipients),
    setDraft: setEmailRecipients, setExpanded: setEmailRecipientsExpanded, reset: resetEmailRecipients,
  };
  const preservePrefilledDescendants = useMemo(() => ({
    get current() { return read().prefill !== null; },
  }), [read]);

  const showEditorAt = (slot: ComposerPlacement) =>
    !readOnly && isOpen && placement === slot && (slot === 'top' || !bottomOccupied);
  const editorVisible = surfaceVisible && showEditorAt(placement);
  const canPrefill = surfaceVisible && !readOnly && (isOpen ? editorVisible : !bottomOccupied);

  const canPublishStaging = (audience: ComposerAudience | null) =>
    params.canPublishStagedCommentAttachments?.(audience) ?? true;
  const canSubmitByShortcut = (event: KeyboardEvent, composerRoot: HTMLElement | null) => {
    if (!read().prefill) return true;
    if (!editorVisible || !composerRoot) return false;
    const editorRoot = '[data-keyboard-shortcuts-editor-root="true"]';
    const ownEditor = composerRoot.querySelector(editorRoot);
    const editorSurface = `${editorRoot}, [data-ticket-comment-edit], .inline-reply-composer`;
    const eventEditor = event.composedPath().find((target): target is Element =>
      target instanceof Element && target.matches(editorSurface),
    );
    const focusedEditor = composerRoot.ownerDocument.activeElement?.closest(editorSurface);
    return (!eventEditor || eventEditor === ownEditor) && (!focusedEditor || focusedEditor === ownEditor);
  };

  // A selection can become invalid when the ticket moves to another board or the screen locks.
  const selectedStatusAfterPostingOption = statusAfterPostingOptions?.find((option) => option.value === statusAfterPostingId);
  const statusAfterPostingSelection = selectedStatusAfterPostingOption ? statusAfterPostingId : NO_STATUS_CHANGE;
  // Paired status and time writes travel on the native comment path.
  const audiencesFor = useCallback((draft: DraftRecord) => getOfferedAudiences(
    configuredAudiences,
    draft.isResolution || Boolean(statusAfterPostingOptions?.some((option) => option.value === draft.statusAfterPostingId)) || Boolean(timeLogAvailable && draft.timeLog),
  ), [configuredAudiences, statusAfterPostingOptions, timeLogAvailable]);
  const chooseAudience = useCallback((draft: DraftRecord, offered: readonly ComposerAudience[]) => {
    const audience = draft.audience === undefined ? defaultAudience : draft.audience;
    return audience != null && offered.includes(audience)
      && matchesVisibility(draft.prefill?.visibility, audienceIsInternal(audience))
      ? audience
      : draft.prefill ? null : defaultAudienceAmong(offered, preferredAudience);
  }, [defaultAudience, preferredAudience]);
  const offeredAudiences = audiencesFor(snapshot);
  const chosenAudience = chooseAudience(snapshot, offeredAudiences);
  const stagedFilesUnsupported = snapshot.prefill != null && draft.stagedFiles.length > 0 && !canPublishStaging(chosenAudience);
  const isInternal = audienceSelectable ? audienceIsInternal(chosenAudience) : snapshot.isInternal ?? initialInternal;
  const destinationFor = useCallback((current: DraftRecord): DraftDestination | null => {
    if (!audienceSelectable) {
      const isInternal = portalSubmit ? false : current.isInternal ?? initialInternal;
      return current.prefill?.requiresAudiencePicker || !matchesVisibility(current.prefill?.visibility, isInternal)
        ? null : { audience: null, isInternal };
    }
    const audience = chooseAudience(current, audiencesFor(current));
    return audience == null ? null : { audience, isInternal: audienceIsInternal(audience) };
  }, [audienceSelectable, portalSubmit, initialInternal, chooseAudience, audiencesFor]);
  const { trackStagedDestinations } = draft;
  useLayoutEffect(() => trackStagedDestinations(() => destinationFor(read())), [trackStagedDestinations, read, destinationFor]);
  const canSubmitInCurrentSurface = () => {
    const current = read();
    return !current.pendingResolution && (!current.prefill || editorVisible);
  };
  useEffect(() => {
    if (isInternal) {
      setIsSchedule(false);
      setScheduledPublishAt(undefined);
    }
  }, [isInternal]);
  // An asynchronously resolved tenant default takes effect at the next reset.
  useEffect(() => {
    latestNotificationSuppressionDefault.current = defaultNotificationSuppression;
  }, [defaultNotificationSuppression]);
  useEffect(() => {
    if (!isOpen) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
      setNotificationSuppression(latestNotificationSuppressionDefault.current());
    }
  }, [isOpen, resetTimeLog]);
  useEffect(() => {
    // A read-only transition may unmount a prefilled editor and hide its options temporarily.
    if (readOnly && read().prefill) return;
    if (statusAfterPostingId !== NO_STATUS_CHANGE && !selectedStatusAfterPostingOption) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [read, readOnly, statusAfterPostingId, selectedStatusAfterPostingOption, defaultNotificationSuppression]);

  const isClosedStatusValue = useCallback(
    (value: string) => statusAfterPostingOptions?.some((option) => option.value === value && option.is_closed),
    [statusAfterPostingOptions],
  );
  const handleStatusAfterPostingChange = (value: string) => {
    setStatusAfterPostingId(value);
    if (isClosedStatusValue(value)) setIsResolution(true);
  };
  const applyResolutionToggle = useCallback((checked: boolean) => {
    setIsResolution(checked);
    if (!checked) {
      setStatusAfterPostingId((current) => (isClosedStatusValue(current) ? NO_STATUS_CHANGE : current));
    }
  }, [isClosedStatusValue]);
  const handleScheduleToggleChange = (checked: boolean) => {
    setIsSchedule(checked);
    // Neither a status change nor time can ride with a scheduled comment.
    if (checked) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      resetTimeLog();
    }
  };
  // Fail closed: a co-managed comment with no audience is never sent.
  const audienceMissing = destinationFor(snapshot) == null;
  const handleAudienceChange = (next: ComposerAudience | null) => {
    const previous = read();
    if (previous.prefill && draft.pendingOperation.current?.phase === 'submitting') return;
    if (previous.prefill && previous.audience !== next && matchesVisibility(previous.prefill.visibility, audienceIsInternal(next))) {
      draft.stagedAttachments.clear();
    }
    setComposerAudience(next);
  };

  const scheduledInstant = useMemo(() => resolveScheduledInstant(isSchedule ? scheduledPublishAt : undefined), [isSchedule, scheduledPublishAt]);
  /** True when no schedule is requested or the chosen instant is in the future. Hosts decide whether internal notes skip it. */
  const scheduleInstantValid = !isSchedule || Boolean(scheduledInstant && scheduledInstant.getTime() > Date.now());

  const open = useCallback((nextPlacement: ComposerPlacement) => {
    if (audienceSelectable) {
      // Opening a fresh composer never carries a previous audience; an open draft keeps its choice.
      if (!isOpen) {
        setComposerAudience(defaultAudience);
      }
    } else {
      const seed = seedVisibility?.(isOpen) ?? null;
      if (seed) setIsInternal(seed === 'internal');
      else if (!isOpen) setIsInternal(read().isInternal ?? initialInternal);
    }
    update({ placement: nextPlacement, isOpen: true });
  }, [audienceSelectable, defaultAudience, isOpen, seedVisibility, read, initialInternal, setComposerAudience, setIsInternal, update]);

  const preparePrefillDestination = (prefill: TicketComposerPrefill, resolutionOnOpen?: boolean) => {
    const preceding = read();
    const wasOpen = preceding.isOpen;
    const resolution = prefill.resolution ?? (wasOpen ? undefined : resolutionOnOpen) ?? preceding.isResolution;
    const keepsStatus = statusAfterPostingOptions?.some(
      (option) => option.value === preceding.statusAfterPostingId && !option.is_closed,
    );
    return resolvePrefillDestination({
      prefill, resolution, wasOpen, portalSubmit, audienceSelectable,
      destinations: audienceSelectable ? getOfferedAudiences(configuredAudiences, resolution || keepsStatus || Boolean(timeLogAvailable && preceding.timeLog)) : ['requester'],
      audience: audienceSelectable ? chooseAudience(preceding, audiencesFor(preceding)) : null,
      internal: preceding.isInternal ?? initialInternal,
      seedVisibility,
      previouslyRequiredPicker: preceding.prefill?.requiresAudiencePicker === true,
    });
  };

  const applyPrefill = (destination: ResolvedPrefillDestination, blocks: PartialBlock[]) => {
    const hasDraft = hasAuthoredEditorContent(blocks);
    // Preserve editor line breaks in the snapshot. The write projection splits
    // multiline parents while retaining their child subtree exactly once.
    const writeContent = hasDraft ? preservePrefilledComment(blocks.flatMap((block) => block.children?.length
      ? splitEmbeddedNewlineBlocks([block], { preserveChildSubtrees: true })
      : [block])) : DEFAULT_BLOCK;
    const { audience, isInternal, isResolution, ownership } = destination;
    const previous = read();
    update({
      ...emptyDraftRecipients(),
      blocks, writeContent, hasContent: hasDraft, hasEditorChanges: hasDraft,
      prefill: ownership, audience, isInternal, isResolution, isOpen: true,
      statusAfterPostingId: !isResolution && isClosedStatusValue(previous.statusAfterPostingId)
        ? NO_STATUS_CHANGE : previous.statusAfterPostingId,
    });
    return { writeContent, hasDraft };
  };

  const shouldBlockSubmit = (editor: PrefillEditor | null, committedContent?: PartialBlock[]) => {
    const pending = read();
    const destination = destinationFor(pending);
    if (pending.generation !== snapshot.generation || !destination) return true;
    if (timeLogAvailable && pending.timeLog && !pending.timeLog.draft?.isValid) return true;
    if (pending.prefill && draft.stagedAttachments.getSnapshot().length > 0 && !canPublishStaging(destination.audience)) return true;
    // Grid temporarily unmounts the bottom composer while Reply uses its dock.
    // Its ordinary shortcut still submits the top-level draft in this case.
    if (!editor && bottomOccupied && pending.isOpen && pending.placement === 'bottom' && !pending.prefill) {
      return !pending.hasContent;
    }
    if ((params.draft || pending.restoreOnMount) && !editor?.isEditable) return true;
    if (editor && !(pending.prefill ? hasAuthoredEditorContent(editor.document) : hasEditorContent(editor.document))) return true;
    return pending.prefill != null && (
      !editor?.isEditable || pending !== snapshot || !pending.hasContent
      || (committedContent !== undefined && pending.writeContent !== committedContent)
    );
  };

  const buildSubmitArgs = (
    renderedInternal: boolean,
    renderedResolution: boolean,
    renderedSuppression: TicketNotificationSuppressionValue | undefined,
  ): ComposerSubmitArgs | null => {
    const submitted = read();
    const destination = destinationFor(submitted);
    if (!destination) return null;
    if (portalSubmit) return [false, false];
    const { audience } = destination;
    const renderIsCurrent = submitted === snapshot;
    const isInternal = renderIsCurrent && !audienceSelectable ? renderedInternal : destination.isInternal;
    const isResolution = renderIsCurrent ? renderedResolution : submitted.isResolution;
    const statusId = statusAfterPostingOptions?.find((option) => option.value === submitted.statusAfterPostingId)?.value ?? null;
    const suppression = renderIsCurrent ? renderedSuppression
      : statusId ? submitted.notificationSuppression ?? defaultNotificationSuppression() : undefined;
    const instant = !isInternal && submitted.isSchedule ? resolveScheduledInstant(submitted.scheduledPublishAt) : null;
    const time = timeLogAvailable ? submitted.timeLog?.draft : undefined;
    const audienceAndTime: [audienceId?: ComposerAudience | null, timeEntry?: TicketCommentTimeEntryInput] = time?.isValid
      ? [audienceSelectable ? audience : undefined, time.value]
      : audienceSelectable ? [audience] : [];
    return [
      isInternal,
      isResolution,
      statusId,
      suppression,
      instant ? { publishAt: instant.toISOString(), timeZone: getUserTimeZone() } : null,
      // Never sent with an internal note, even though the draft is kept.
      allowEmailRecipients && !isInternal ? commentEmailRecipientsPayload(submitted.recipients) : undefined,
      ...audienceAndTime,
    ];
  };

  /** After a confirmed publish. Visibility and open state are the host's: classic resets Internal, Bento keeps it. */
  const resetAfterSubmit = useCallback(() => {
    setComposerAudience(defaultAudience);
    emailRecipients.reset();
    setIsResolution(false);
    setStatusAfterPostingId(NO_STATUS_CHANGE);
    setIsSchedule(false);
    setScheduledPublishAt(undefined);
    if (!params.draft) draft.clearContent();
  }, [params.draft, emailRecipients.reset, defaultAudience, draft.clearContent,
    setComposerAudience, setIsResolution, setStatusAfterPostingId, setIsSchedule, setScheduledPublishAt]);

  return {
    isOpen, setIsOpen, placement, open, showEditorAt, editorVisible, canPrefill,
    resetPlacement: () => update({ placement: 'top' }),
    isInternal, setIsInternal,
    configuredAudiences, audienceSelectable, portalSubmit, offeredAudiences, chosenAudience, audienceMissing,
    composerAudience, setComposerAudience, handleAudienceChange,
    isResolution, setIsResolution,
    statusAfterPostingSelection, handleStatusAfterPostingChange,
    applyResolutionToggle, handleScheduleToggleChange, defaultAudience,
    notificationSuppression, setNotificationSuppression,
    isSchedule, setIsSchedule, scheduledPublishAt, setScheduledPublishAt, scheduledInstant, scheduleInstantValid,
    emailRecipients,
    timeLog,
    draft,
    prefilledInitialContent: snapshot.prefill ? snapshot.blocks : undefined,
    preservePrefilledDescendants, preparePrefillDestination, applyPrefill, shouldBlockSubmit,
    pendingOperation: draft.pendingOperation, getPrefillOperation: draft.getPrefillOperation,
    beginUploadOperation: draft.beginUploadOperation, beginSnippetOperation: draft.beginSnippetOperation,
    runDraftOperation: draft.runDraftOperation, completeDiscard: draft.completeDiscard,
    canSubmitInCurrentSurface, canSubmitByShortcut, canPublishStaging, stagedFilesUnsupported,
    runDiscard: (discard: () => void | Promise<void>) => draft.runDraftOperation('discarding', discard),
    buildSubmitArgs, resetAfterSubmit,
  };
}

export type TicketCommentComposer = ReturnType<typeof useTicketCommentComposer>;

// ---------------------------------------------------------------------------------------------
// Prefill (`base-composer-prefill`): a handle a host's caller uses to put text, and optionally
// visibility / audience / resolution, into the composer. No caller exists in this card.
// ---------------------------------------------------------------------------------------------

export interface TicketComposerPrefill {
  content: PartialBlock[];
  visibility?: 'client' | 'internal';
  audience?: ComposerAudience;
  resolution?: boolean;
}

export type TicketComposerPrefillResult = { ok: true } | {
  ok: false;
  reason: 'dirty' | 'read-only' | 'unsupported-attachments' | 'unavailable-audience' | 'unavailable-editor' | 'uploading' | 'inserting-snippet' | DraftOperationPhase;
};

export interface TicketComposerHandle {
  prefill(prefill: TicketComposerPrefill, opts?: { replace?: boolean }): TicketComposerPrefillResult;
  isOpen(): boolean;
  hasContent(): boolean;
}

/** The slice of BlockNote's editor a prefill needs; keeps this file free of editor internals. */
export interface PrefillEditor {
  isEditable?: boolean;
  document: readonly (EditorContentBlock & { id: string })[];
  replaceBlocks(blocksToRemove: string[], blocksToInsert: PartialBlock[]): void;
}

export interface ComposerPrefillParams {
  composer: TicketCommentComposer;
  /** A read-only screen refuses. */
  readOnly: boolean;
  /** Whether the editor holds content tracked by the host. Staged files are checked separately. */
  hasContent: boolean;
  /** The host's normal resolution default when opening a closed composer, if it has one. */
  resolutionOnOpen?: boolean;
  editorRef: MutableRefObject<PrefillEditor | null>;
  /** Forward the editor content and the content decision when editing a prefill. */
  onContentChange?: (content: PartialBlock[], hasPrefilledContent?: boolean) => void;
}

function plainText(text: string) {
  return { type: 'text' as const, text, styles: {} };
}

type PrefillInline = Extract<NonNullable<PartialBlock['content']>, string | unknown[]>;

function normalizePrefillInline(content: PrefillInline) {
  if (typeof content === 'string') return content === '' ? [] : [plainText(content)];
  return content.map((item) => {
    if (typeof item === 'string') return plainText(item);
    if (item.type === 'link' && typeof item.content === 'string') {
      return { ...item, content: [plainText(item.content)] };
    }
    return item;
  });
}

// Expand BlockNote shorthand before the draft reaches note readers, which
// consume styled inline content rather than the editor's input shortcuts.
function normalizePrefillBlocks(blocks: PartialBlock[]): PartialBlock[] {
  return blocks.map((block) => {
    const children = block.children && normalizePrefillBlocks(block.children);
    const { ticketComposerPrefill: _legacyMarker, ...fields } = block as PartialBlock & { ticketComposerPrefill?: unknown };
    const { content } = fields;
    if (block.type === 'table' && block.content) {
      const rows = block.content.rows.map(({ cells }) => {
        if (cells.every((cell) => typeof cell === 'string' || Array.isArray(cell))) {
          return { cells: cells.map(normalizePrefillInline) };
        }
        return {
          cells: cells.map((cell) => {
            if (typeof cell === 'string' || Array.isArray(cell)) {
              return { type: 'tableCell' as const, content: normalizePrefillInline(cell) };
            }
            return { ...cell, content: cell.content && normalizePrefillInline(cell.content) };
          }),
        };
      });
      return { ...fields, type: 'table', children, content: { ...block.content, rows } } as PartialBlock;
    }
    if (typeof content === 'string' || Array.isArray(content)) {
      return { ...fields, children, content: normalizePrefillInline(content) } as PartialBlock;
    }
    return { ...fields, children, content } as PartialBlock;
  });
}

function matchesVisibility(visibility: TicketComposerPrefill['visibility'], internal: boolean) {
  return visibility === undefined || internal === (visibility === 'internal');
}

interface ResolvedPrefillDestination {
  audience: ComposerAudience | null;
  isInternal: boolean;
  isResolution: boolean;
  ownership: PrefillOwnership;
}

function resolvePrefillDestination({
  prefill, resolution, wasOpen, portalSubmit, audienceSelectable, destinations, audience, internal, seedVisibility, previouslyRequiredPicker,
}: {
  prefill: TicketComposerPrefill;
  resolution: boolean;
  wasOpen: boolean;
  portalSubmit: boolean;
  audienceSelectable: boolean;
  destinations: readonly ComposerAudience[];
  audience: ComposerAudience | null;
  internal: boolean;
  seedVisibility: TicketCommentComposerParams['seedVisibility'];
  previouslyRequiredPicker: boolean;
}): ResolvedPrefillDestination | null {
  const { visibility } = prefill;
  if (visibility === 'internal' && portalSubmit) return null;
  if (prefill.audience != null) {
    if (!matchesVisibility(visibility, audienceIsInternal(prefill.audience))) return null;
    const offered = destinations.includes(prefill.audience);
    if (!offered && (!audienceSelectable || !destinations.some((value) => matchesVisibility(visibility, audienceIsInternal(value))))) return null;
    audience = audienceSelectable && offered ? prefill.audience : null;
    internal = audienceIsInternal(audience);
  } else if (audienceSelectable) {
    if (visibility === 'client') {
      if (!destinations.includes('requester')) return null;
      audience = 'requester';
      internal = false;
    } else {
      if (!wasOpen || (audience != null && !destinations.includes(audience))) {
        audience = null;
        internal = false;
      }
      if (visibility === 'internal') {
        if (audience === 'requester' || !destinations.some(audienceIsInternal)) return null;
        internal = true;
      }
    }
  } else {
    internal = portalSubmit ? false : visibility != null ? visibility === 'internal'
      : wasOpen ? internal : (seedVisibility?.(false) ?? (internal ? 'internal' : 'client')) === 'internal';
  }
  return {
    audience, isInternal: audienceSelectable && audience != null ? audienceIsInternal(audience) : internal, isResolution: resolution,
    ownership: { visibility, requiresAudiencePicker: audienceSelectable || (previouslyRequiredPicker && prefill.audience == null) },
  };
}

/**
 * Admit a draft only when the host can show its editor and no earlier operation owns it.
 * Resolve the destination before touching the editor. A visible picker with valid choices
 * can require a fresh selection when the requested audience is unavailable.
 */
export function useComposerPrefill({ composer, readOnly, hasContent, resolutionOnOpen, editorRef, onContentChange }: ComposerPrefillParams) {
  const latest = useRef({ composer, readOnly, hasContent, resolutionOnOpen, onContentChange });
  latest.current = { composer, readOnly, hasContent, resolutionOnOpen, onContentChange };
  const replacingEditorContent = useRef(false);
  const { generation } = composer.draft.snapshot;
  const onEditorContentChange = useCallback((content: PartialBlock[]) => {
    if (replacingEditorContent.current) return;
    const editor = editorRef.current;
    const blocks = editor ? [...editor.document] as PartialBlock[] : content;
    const changed = latest.current.composer.draft.trackEditorChange(blocks, content, generation);
    if (changed) {
      latest.current.hasContent = latest.current.composer.draft.read().hasContent;
      latest.current.onContentChange?.(changed.writeContent, changed.hasDraft);
    }
  }, [editorRef, generation]);

  const handle = useMemo<TicketComposerHandle>(() => ({
    prefill(prefill, opts) {
      const { composer: c, readOnly: ro, hasContent: dirty, resolutionOnOpen, onContentChange: changed } = latest.current;
      if (ro) return { ok: false, reason: 'read-only' };
      const operation = c.getPrefillOperation();
      if (operation) return { ok: false, reason: operation };
      if (c.draft.read().generation !== c.draft.snapshot.generation) return { ok: false, reason: 'unavailable-editor' };
      if (!c.canPrefill) return { ok: false, reason: 'unavailable-editor' };
      const editor = editorRef.current;
      if (editor?.isEditable === false) return { ok: false, reason: 'read-only' };
      // An ordinary editor can have authored descendants that its change callback trimmed.
      const hasLiveContent = c.preservePrefilledDescendants.current
        ? hasAuthoredEditorContent(editor?.document)
        : hasEditorContent(editor?.document);
      const staged = c.draft.stagedAttachments;
      const hasFiles = staged.getSnapshot().length > 0;
      if (!opts?.replace && (dirty || c.draft.read().hasContent || hasLiveContent || hasFiles)) return { ok: false, reason: 'dirty' };

      const destination = c.preparePrefillDestination(prefill, resolutionOnOpen);
      if (!destination) return { ok: false, reason: 'unavailable-audience' };
      if (hasFiles && !c.canPublishStaging(destination.audience) && c.draft.hasStagingForDestination(destination)) {
        return { ok: false, reason: 'unsupported-attachments' };
      }
      const content = normalizePrefillBlocks(prefill.content);

      if (editor) {
        // BlockNote emits an edit synchronously during replacement. Publish
        // the prepared draft once below, including its actual Send state.
        replacingEditorContent.current = true;
        try {
          editor.replaceBlocks(editor.document.map((block) => block.id), content);
        } finally {
          replacingEditorContent.current = false;
        }
      }
      if (hasFiles) c.draft.clearStagingForDestination(destination);
      const { writeContent, hasDraft } = c.applyPrefill(destination, content);
      latest.current.hasContent = hasDraft;
      changed?.(writeContent, hasDraft);
      return { ok: true };
    },
    isOpen: () => latest.current.composer.isOpen,
    hasContent: () => latest.current.composer.draft.read().hasContent
      || latest.current.composer.draft.stagedAttachments.getSnapshot().length > 0,
  }), [editorRef]);

  const canSubmit = (committedContent?: PartialBlock[]) => {
    const current = latest.current.composer;
    const editor = editorRef.current;
    return !latest.current.readOnly && current.canSubmitInCurrentSurface()
      && !current.pendingOperation.current
      && editor?.isEditable !== false && !composer.shouldBlockSubmit(editor, committedContent);
  };

  return { handle, onEditorContentChange, canSubmit };
}
