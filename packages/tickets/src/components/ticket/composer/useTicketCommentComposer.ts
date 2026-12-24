'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { PartialBlock } from '@blocknote/core';
import type { TicketCommentTimeEntryInput } from '@alga-psa/types';
import type { CommentTimeLogState } from '../CommentTimeLogControl';
import { dateToWallTimeString, getUserTimeZone, zonedWallTimeToUtc } from '@alga-psa/core';
import { splitEmbeddedNewlineBlocks } from '@alga-psa/formatting/normalizeBlocks';
import { hasAuthoredEditorContent, hasEditorContent, type EditorContentBlock } from '@alga-psa/ui/editor/hasEditorContent';
import { audienceIsInternal, defaultAudienceAmong, nativeComposerAudiences, type ComposerAudience } from '../CommentAudienceControl';
import { useCommentEmailRecipientsDraft, type CommentEmailRecipientsPayload } from '../CommentEmailRecipientsControl';
import type { TicketNotificationSuppressionValue } from '../TicketNotificationSuppressionControl';
import { preservePrefilledComment } from '../../../lib/commentNoise';
import { useDefaultNotificationSuppression } from '../../../lib/notificationSuppressionDefaults';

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
  /** Preferred audience from the host's conversation configuration. */
  preferredAudience?: ComposerAudience | null;
  statusAfterPostingOptions?: readonly { value: string; is_closed?: boolean }[];
  timeLog?: Pick<CommentTimeLogState, 'isActive' | 'input' | 'reset'>;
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
}

function getOfferedAudiences(configuredAudiences: readonly ComposerAudience[] | null, needsNativeAudience: boolean) {
  const audiences = configuredAudiences ?? [];
  return needsNativeAudience ? nativeComposerAudiences(audiences) : audiences;
}

interface PrefilledDraft {
  readonly epoch: number;
  readonly blocks: PartialBlock[];
  /** The normalized write projection of these blocks, also passed to the host. */
  readonly writeContent: PartialBlock[];
  readonly audience: ComposerAudience | null;
  readonly isInternal: boolean;
  readonly isResolution: boolean;
  readonly requiresAudiencePicker: boolean;
  readonly requiresInternal: boolean;
}

type DraftOperationPhase = 'submitting' | 'discarding';
interface DraftOperation {
  epoch: number;
  phase: DraftOperationPhase;
  committing: boolean;
}
type CompleteDraftOperation = (cleanup: () => void) => void;

/**
 * The headless, non-visual state of a ticket comment composer: visibility and audience, resolution,
 * close status, notification suppression, schedule, Cc/Bcc, and the submit argument tuple. Classic
 * `TicketConversation` and `BentoTimelineTile` each keep their own layout and policy and share this.
 */
export function useTicketCommentComposer(params: TicketCommentComposerParams) {
  const { configuredAudiences, audienceSelectable: hasAudiencePicker, allowEmailRecipients, portalSubmit = false, seedVisibility, initialInternal = false,
    preferredAudience, statusAfterPostingOptions, timeLog, readOnly = false, bottomOccupied = false,
    surfaceVisible = true } = params;
  const audienceSelectable = hasAudiencePicker && !portalSubmit;
  const defaultAudience = defaultAudienceAmong(configuredAudiences ?? [], preferredAudience);
  const resetTimeLog = timeLog?.reset;
  const timeEntry = timeLog?.input;

  const [isOpen, setIsOpen] = useState(false);
  const [placement, setPlacement] = useState<ComposerPlacement>('top');
  const [isInternal, setIsInternal] = useState(initialInternal);
  const [composerAudience, setComposerAudience] = useState<ComposerAudience | null>(defaultAudience);
  const [isResolution, setIsResolution] = useState(false);
  const [isSchedule, setIsSchedule] = useState(false);
  const [scheduledPublishAt, setScheduledPublishAt] = useState<Date | undefined>(undefined);
  const [statusAfterPostingId, setStatusAfterPostingId] = useState<string>(NO_STATUS_CHANGE);
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] = useState<TicketNotificationSuppressionValue>(
    defaultNotificationSuppression
  );
  const latestNotificationSuppressionDefault = useRef(defaultNotificationSuppression);
  const emailRecipients = useCommentEmailRecipientsDraft();
  // Each accepted prefill or editor transaction replaces the whole snapshot.
  // Keep it synchronous for replacements and submit attempts in the same turn.
  const prefilledDraft = useRef<PrefilledDraft | null>(null);
  const draftEpoch = useRef(0);
  const [prefillEpoch, setPrefillEpoch] = useState(0);
  const pendingOperation = useRef<DraftOperation | null>(null);
  const pendingUploads = useRef(0);
  const beginUploadOperation = useCallback(() => {
    pendingUploads.current += 1;
    return () => { pendingUploads.current -= 1; };
  }, []);
  const getPrefillOperation = () =>
    pendingOperation.current?.phase ?? (pendingUploads.current > 0 ? 'uploading' : undefined);
  const [completedOperation, setCompletedOperation] = useState<DraftOperation | null>(null);
  const ownsDraft = (operation: DraftOperation) =>
    pendingOperation.current === operation && draftEpoch.current === operation.epoch;
  const completeOperation = (operation: DraftOperation, cleanup: () => void) => {
    if (!ownsDraft(operation) || operation.committing) return;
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
    const operation = { phase, epoch: ++draftEpoch.current, committing: false };
    pendingOperation.current = operation;
    try {
      return await run((cleanup) => completeOperation(operation, cleanup));
    } finally {
      if (!operation.committing && ownsDraft(operation)) pendingOperation.current = null;
    }
  };
  // The reset may queue state in both the host and the controller. Keep ownership
  // until the render that clears the previous draft has committed.
  useLayoutEffect(() => {
    if (completedOperation && ownsDraft(completedOperation)) pendingOperation.current = null;
  }, [completedOperation]);

  const completeDiscard = (cleanup: () => void) => {
    const operation = pendingOperation.current;
    if (operation?.phase === 'discarding') completeOperation(operation, cleanup);
    else if (!operation) void runDraftOperation('discarding', (complete) => complete(cleanup));
  };
  const preservePrefilledDescendants = useMemo(() => ({
    get current() { return prefilledDraft.current !== null; },
  }), []);
  const clearPrefill = useCallback(() => {
    prefilledDraft.current = null;
  }, []);

  const showEditorAt = (slot: ComposerPlacement) =>
    !readOnly && isOpen && placement === slot && (slot === 'top' || !bottomOccupied);
  const editorVisible = surfaceVisible && showEditorAt(placement);
  const canPrefill = surfaceVisible && !readOnly && (isOpen ? editorVisible : !bottomOccupied);

  const canSubmitInCurrentSurface = () => !prefilledDraft.current || editorVisible;
  const canSubmitByShortcut = (event: KeyboardEvent) =>
    canSubmitInCurrentSurface() && (!prefilledDraft.current || !event.composedPath().some(
      (target) => target instanceof Element && target.classList.contains('inline-reply-composer'),
    ));

  // A selection can become invalid when the ticket moves to another board or the screen locks.
  const selectedStatusAfterPostingOption = statusAfterPostingOptions?.find((option) => option.value === statusAfterPostingId);
  const statusAfterPostingSelection = selectedStatusAfterPostingOption ? statusAfterPostingId : NO_STATUS_CHANGE;
  const showStatusAfterPostingSuppression = statusAfterPostingSelection !== NO_STATUS_CHANGE;
  // Paired status and time writes travel on the native comment path.
  const needsNativeAudience = isResolution || showStatusAfterPostingSuppression || Boolean(timeLog?.isActive);
  const offeredAudiences = getOfferedAudiences(configuredAudiences, needsNativeAudience);
  const requiresInternal = prefilledDraft.current?.requiresInternal === true;
  const chosenAudience = composerAudience != null && offeredAudiences.includes(composerAudience)
    && (!requiresInternal || audienceIsInternal(composerAudience))
    ? composerAudience
    : prefilledDraft.current ? null : defaultAudienceAmong(offeredAudiences, preferredAudience);
  useEffect(() => {
    if (audienceSelectable && chosenAudience != null) setIsInternal(audienceIsInternal(chosenAudience));
  }, [audienceSelectable, chosenAudience]);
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
      resetTimeLog?.();
      setNotificationSuppression(latestNotificationSuppressionDefault.current());
    }
  }, [isOpen, resetTimeLog]);
  useEffect(() => {
    // A read-only transition may unmount a prefilled editor and hide its options temporarily.
    if (readOnly && prefilledDraft.current) return;
    if (statusAfterPostingId !== NO_STATUS_CHANGE && !selectedStatusAfterPostingOption) {
      setStatusAfterPostingId(NO_STATUS_CHANGE);
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [readOnly, statusAfterPostingId, selectedStatusAfterPostingOption, defaultNotificationSuppression]);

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
      resetTimeLog?.();
    }
  };
  // Fail closed: a co-managed comment with no audience is never sent.
  const audienceMissing = (requiresInternal && !isInternal) || (audienceSelectable
    ? chosenAudience == null
    : prefilledDraft.current?.requiresAudiencePicker === true);
  const handleAudienceChange = useCallback((next: ComposerAudience | null) => {
    setComposerAudience(next);
    setIsInternal(audienceIsInternal(next));
  }, []);

  const scheduledInstant = useMemo(() => {
    if (!isSchedule || !scheduledPublishAt) return null;
    try {
      return zonedWallTimeToUtc(dateToWallTimeString(scheduledPublishAt), getUserTimeZone());
    } catch {
      return null;
    }
  }, [isSchedule, scheduledPublishAt]);
  /** True when no schedule is requested or the chosen instant is in the future. Hosts decide whether internal notes skip it. */
  const scheduleInstantValid = !isSchedule || Boolean(scheduledInstant && scheduledInstant.getTime() > Date.now());

  const open = useCallback((nextPlacement: ComposerPlacement) => {
    if (audienceSelectable) {
      // Opening a fresh composer never carries a previous audience; an open draft keeps its choice.
      if (!isOpen) {
        setComposerAudience(defaultAudience);
        setIsInternal(audienceIsInternal(defaultAudience));
      }
    } else {
      const seed = seedVisibility?.(isOpen) ?? null;
      if (seed) setIsInternal(seed === 'internal');
    }
    setPlacement(nextPlacement);
    setIsOpen(true);
  }, [audienceSelectable, defaultAudience, isOpen, seedVisibility]);

  const preparePrefillDestination = (prefill: TicketComposerPrefill, resolutionOnOpen?: boolean) => {
    // Multiple replacements can be accepted before React commits the first one.
    const pending = prefilledDraft.current;
    const preceding = pending && pending.epoch !== prefillEpoch ? pending : null;
    const wasOpen = isOpen || preceding != null;
    const resolution = prefill.resolution ?? (wasOpen ? undefined : resolutionOnOpen)
      ?? preceding?.isResolution ?? isResolution;
    let audience = preceding ? preceding.audience : composerAudience;
    let internal = preceding?.isInternal ?? isInternal;
    const keepsStatus = showStatusAfterPostingSuppression && !selectedStatusAfterPostingOption?.is_closed;
    const needsNativeAudience = resolution || keepsStatus || Boolean(timeLog?.isActive);
    const destinations: readonly ComposerAudience[] = audienceSelectable
      ? getOfferedAudiences(configuredAudiences, needsNativeAudience)
      : ['requester'];
    const requiresInternal = prefill.visibility === 'internal';
    if (requiresInternal && (portalSubmit || prefill.audience === 'requester')) return null;
    if (prefill.audience != null) {
      const offered = destinations.includes(prefill.audience);
      if (!offered && (!audienceSelectable || destinations.length === 0)) return null;
      audience = audienceSelectable && offered ? prefill.audience : null;
      internal = audienceIsInternal(audience);
    } else if (audienceSelectable) {
      if (!wasOpen) {
        audience = null;
        internal = false;
      }
    } else if (!portalSubmit && prefill.visibility != null) {
      internal = prefill.visibility === 'internal';
    } else if (!wasOpen) {
      const seed = seedVisibility?.(false);
      if (seed != null) internal = seed === 'internal';
    }
    if (requiresInternal && audienceSelectable) {
      if (audience === 'requester' || !destinations.some(audienceIsInternal)) return null;
      if (audience != null && !destinations.includes(audience)) audience = null;
      internal = true;
    }
    return {
      wasOpen, audience, isInternal: internal, isResolution: resolution,
      requiresAudiencePicker: audienceSelectable || (pending?.requiresAudiencePicker === true && prefill.audience == null),
      requiresInternal,
    };
  };

  const applyPrefill = (destination: NonNullable<ReturnType<typeof preparePrefillDestination>>, blocks: PartialBlock[]) => {
    const hasDraft = hasAuthoredEditorContent(blocks);
    // Preserve editor line breaks in the snapshot. Before the first edit,
    // multiline parents also need the write path's one-copy subtree handling.
    const writeContent = hasDraft ? preservePrefilledComment(blocks.flatMap((block) => block.children?.length
      ? splitEmbeddedNewlineBlocks([block], { preserveChildSubtrees: true })
      : [block])) : DEFAULT_BLOCK;
    const { wasOpen, ...selection } = destination;
    const accepted = { ...selection, epoch: ++draftEpoch.current, blocks, writeContent };
    prefilledDraft.current = accepted;
    if (!wasOpen) setIsOpen(true);
    setComposerAudience(accepted.audience);
    setIsInternal(accepted.isInternal);
    applyResolutionToggle(accepted.isResolution);
    // This render epoch is queued after the selection updates. The host's
    // independently owned content is checked at the submit boundary as well.
    setPrefillEpoch(accepted.epoch);
    return { writeContent, hasDraft };
  };

  const trackPrefillEdit = (editor: PrefillEditor | null, normalizedContent: PartialBlock[]) => {
    const draft = prefilledDraft.current;
    if (!draft || !editor) return null;
    // TextEditor supplies the normalized projection of this same transaction.
    const hasDraft = hasAuthoredEditorContent(normalizedContent);
    const writeContent = hasDraft ? preservePrefilledComment(normalizedContent) : DEFAULT_BLOCK;
    prefilledDraft.current = { ...draft, blocks: [...editor.document] as PartialBlock[], writeContent };
    return { writeContent, hasDraft };
  };

  const shouldBlockPrefilledSubmit = (editor: PrefillEditor | null, committedContent?: PartialBlock[]) => {
    const pending = prefilledDraft.current;
    // Compare against this handler's render, so an older handler can never
    // use a later render to authorize its own captured submit arguments.
    return pending != null && (!editor?.isEditable || pending.epoch !== prefillEpoch
      || !hasAuthoredEditorContent(pending.writeContent)
      || (committedContent !== undefined && pending.writeContent !== committedContent));
  };

  const buildSubmitArgs = (): ComposerSubmitArgs => {
    if (portalSubmit) return [false, false];
    const selectedStatusId = showStatusAfterPostingSuppression ? statusAfterPostingSelection : null;
    const suppressionOptions = showStatusAfterPostingSuppression ? notificationSuppression : undefined;
    const audienceAndTime: [audienceId?: ComposerAudience | null, timeEntry?: TicketCommentTimeEntryInput] = timeEntry
      ? [audienceSelectable ? chosenAudience : undefined, timeEntry]
      : audienceSelectable ? [chosenAudience] : [];
    return [
      isInternal,
      isResolution,
      selectedStatusId,
      suppressionOptions,
      isSchedule && !isInternal && scheduledInstant
        ? { publishAt: scheduledInstant.toISOString(), timeZone: getUserTimeZone() }
        : null,
      // Never sent with an internal note, even though the draft is kept.
      allowEmailRecipients && !isInternal ? emailRecipients.payload : undefined,
      ...audienceAndTime,
    ];
  };

  /** After a confirmed publish. Visibility and open state are the host's: classic resets Internal, Bento keeps it. */
  const resetAfterSubmit = useCallback(() => {
    setComposerAudience(defaultAudience);
    emailRecipients.reset();
    setIsResolution(false);
    setStatusAfterPostingId(NO_STATUS_CHANGE);
    setNotificationSuppression(defaultNotificationSuppression());
    setIsSchedule(false);
    setScheduledPublishAt(undefined);
    clearPrefill();
  }, [emailRecipients.reset, defaultAudience, defaultNotificationSuppression, clearPrefill]);

  return {
    isOpen, setIsOpen, placement, open, showEditorAt, editorVisible, canPrefill,
    resetPlacement: () => setPlacement('top'),
    isInternal, setIsInternal,
    configuredAudiences, audienceSelectable, portalSubmit, offeredAudiences, chosenAudience, audienceMissing,
    composerAudience, setComposerAudience, handleAudienceChange,
    isResolution, setIsResolution,
    statusAfterPostingSelection, showStatusAfterPostingSuppression, handleStatusAfterPostingChange,
    applyResolutionToggle, handleScheduleToggleChange, defaultAudience,
    notificationSuppression, setNotificationSuppression, defaultNotificationSuppression,
    isSchedule, setIsSchedule, scheduledPublishAt, setScheduledPublishAt, scheduledInstant, scheduleInstantValid,
    emailRecipients,
    prefilledInitialContent: prefilledDraft.current?.blocks,
    preservePrefilledDescendants, clearPrefill, preparePrefillDestination, applyPrefill, trackPrefillEdit, shouldBlockPrefilledSubmit,
    pendingOperation, getPrefillOperation, beginUploadOperation, runDraftOperation, completeDiscard,
    canSubmitInCurrentSurface, canSubmitByShortcut,
    runDiscard: (discard: () => void | Promise<void>) => runDraftOperation('discarding', discard),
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
  reason: 'dirty' | 'read-only' | 'unavailable-audience' | 'unavailable-editor' | 'uploading' | DraftOperationPhase;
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
  /** The guard's tracked state: whether the editor holds typed text. */
  hasContent: boolean;
  /** The host's normal resolution default when opening a closed composer, if it has one. */
  resolutionOnOpen?: boolean;
  editorRef: MutableRefObject<PrefillEditor | null>;
  /** Forward the editor content and the content decision when editing a prefill. */
  onContentChange: (content: PartialBlock[], hasPrefilledContent?: boolean) => void;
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
    const { content } = block;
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
      return { ...block, children, content: { ...block.content, rows } };
    }
    if (typeof content === 'string' || Array.isArray(content)) {
      return { ...block, children, content: normalizePrefillInline(content) } as PartialBlock;
    }
    return { ...block, children };
  });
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
  const onEditorContentChange = useCallback((content: PartialBlock[]) => {
    if (replacingEditorContent.current) return;
    const draft = latest.current.composer.trackPrefillEdit(editorRef.current, content);
    if (draft) latest.current.hasContent = draft.hasDraft;
    latest.current.onContentChange(draft?.writeContent ?? content, draft?.hasDraft);
  }, [editorRef]);

  const handle = useMemo<TicketComposerHandle>(() => ({
    prefill(prefill, opts) {
      const { composer: c, readOnly: ro, hasContent: dirty, resolutionOnOpen, onContentChange: changed } = latest.current;
      if (ro) return { ok: false, reason: 'read-only' };
      const operation = c.getPrefillOperation();
      if (operation) return { ok: false, reason: operation };
      if (!c.canPrefill) return { ok: false, reason: 'unavailable-editor' };
      const editor = editorRef.current;
      if (editor?.isEditable === false) return { ok: false, reason: 'read-only' };
      // An ordinary editor can have authored descendants that its change callback trimmed.
      const hasLiveContent = c.preservePrefilledDescendants.current
        ? hasAuthoredEditorContent(editor?.document)
        : hasEditorContent(editor?.document);
      if (!opts?.replace && (dirty || hasLiveContent)) return { ok: false, reason: 'dirty' };

      const destination = c.preparePrefillDestination(prefill, resolutionOnOpen);
      if (!destination) return { ok: false, reason: 'unavailable-audience' };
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
      const { writeContent, hasDraft } = c.applyPrefill(destination, content);
      latest.current.hasContent = hasDraft;
      changed(writeContent, hasDraft);
      return { ok: true };
    },
    isOpen: () => latest.current.composer.isOpen,
    hasContent: () => latest.current.hasContent,
  }), [editorRef]);

  const canSubmit = (committedContent?: PartialBlock[]) => {
    const current = latest.current.composer;
    const editor = editorRef.current;
    return !latest.current.readOnly && current.canSubmitInCurrentSurface()
      && !current.audienceMissing && !current.pendingOperation.current
      && editor?.isEditable !== false && !composer.shouldBlockPrefilledSubmit(editor, committedContent);
  };

  return { handle, onEditorContentChange, canSubmit };
}
