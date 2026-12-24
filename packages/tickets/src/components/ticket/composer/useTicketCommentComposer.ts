'use client';

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { PartialBlock } from '@blocknote/core';
import { dateToWallTimeString, getUserTimeZone, zonedWallTimeToUtc } from '@alga-psa/core';
import { splitEmbeddedNewlineBlocks } from '@alga-psa/formatting/normalizeBlocks';
import { hasEditorContent, type EditorContentBlock } from '@alga-psa/ui/editor/hasEditorContent';
import { audienceIsInternal, nativeComposerAudiences, type ComposerAudience } from '../CommentAudienceControl';
import { useCommentEmailRecipientsDraft, type CommentEmailRecipientsPayload } from '../CommentEmailRecipientsControl';
import type { TicketNotificationSuppressionValue } from '../TicketNotificationSuppressionControl';
import { markPrefilledRichComment } from '../../../lib/ticketRichText';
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
  closeStatusId?: string | null,
  options?: TicketNotificationSuppressionValue,
  schedule?: { publishAt: string; timeZone: string } | null,
  emailRecipients?: CommentEmailRecipientsPayload,
  audienceId?: ComposerAudience | null,
];

export type ComposerPlacement = 'top' | 'bottom';

export interface TicketCommentComposerParams {
  /** The data source's conversation audiences; `null` means the ordinary Internal switch applies. */
  configuredAudiences: readonly ComposerAudience[] | null;
  /** The host's own condition for showing the audience select (classic also hides it on the portal). */
  audienceSelectable: boolean;
  /** Whether the host offers one-off Cc/Bcc on this composer. */
  allowEmailRecipients: boolean;
  /** The client portal submits `(false, isResolution)` and nothing else. */
  portalSubmit?: boolean;
  /**
   * Visibility to seed when the composer opens without an audience select; `null` leaves it alone.
   * Host policy as data: classic reads the active tab, Bento reads `defaultReplyInternal`.
   */
  seedVisibility?: (wasOpen: boolean) => 'client' | 'internal' | null;
  /** Visibility before the first open (Bento seeds it from `defaultReplyInternal`). */
  initialInternal?: boolean;
}

function getOfferedAudiences(configuredAudiences: readonly ComposerAudience[] | null, isResolution: boolean) {
  const audiences = configuredAudiences ?? [];
  return isResolution ? nativeComposerAudiences(audiences) : audiences;
}

interface PrefilledDraft {
  readonly revision: number;
  readonly blocks: PartialBlock[];
  /** The normalized write projection of these blocks, also passed to the host. */
  readonly writeContent: PartialBlock[];
  readonly audience: ComposerAudience | null;
  readonly isInternal: boolean;
  readonly isResolution: boolean;
}

/**
 * The headless, non-visual state of a ticket comment composer: visibility and audience, resolution,
 * close status, notification suppression, schedule, Cc/Bcc, and the submit argument tuple. Classic
 * `TicketConversation` and `BentoTimelineTile` each keep their own layout and policy and share this.
 */
export function useTicketCommentComposer(params: TicketCommentComposerParams) {
  const { configuredAudiences, audienceSelectable, allowEmailRecipients, portalSubmit = false, seedVisibility, initialInternal = false } = params;

  const [isOpen, setIsOpen] = useState(false);
  const [placement, setPlacement] = useState<ComposerPlacement>('top');
  const [isInternal, setIsInternal] = useState(initialInternal);
  const [composerAudience, setComposerAudience] = useState<ComposerAudience | null>(null);
  const [isResolution, setIsResolution] = useState(false);
  const [isSchedule, setIsSchedule] = useState(false);
  const [scheduledPublishAt, setScheduledPublishAt] = useState<Date | undefined>(undefined);
  const [resolutionCloseStatusId, setResolutionCloseStatusId] = useState<string>(NO_STATUS_CHANGE);
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] = useState<TicketNotificationSuppressionValue>(
    defaultNotificationSuppression
  );
  const emailRecipients = useCommentEmailRecipientsDraft();
  // Each accepted prefill or editor transaction replaces the whole snapshot.
  // Keep it synchronous for replacements and submit attempts in the same turn.
  const prefilledDraft = useRef<PrefilledDraft | null>(null);
  const nextPrefillRevision = useRef(0);
  const [prefillRevision, setPrefillRevision] = useState(0);
  const preservePrefilledDescendants = useMemo(() => ({
    get current() { return prefilledDraft.current !== null; },
  }), []);
  const clearPrefill = useCallback(() => {
    prefilledDraft.current = null;
  }, []);

  // A resolution closes the ticket through the native path, so it never offers `shared_it`.
  const offeredAudiences = getOfferedAudiences(configuredAudiences, isResolution);
  const chosenAudience = composerAudience != null && offeredAudiences.includes(composerAudience) ? composerAudience : null;
  // Fail closed: a co-managed comment with no audience is never sent.
  const audienceMissing = audienceSelectable && chosenAudience == null;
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
      if (!isOpen) { setComposerAudience(null); setIsInternal(false); }
    } else {
      const seed = seedVisibility?.(isOpen) ?? null;
      if (seed) setIsInternal(seed === 'internal');
    }
    setPlacement(nextPlacement);
    setIsOpen(true);
  }, [audienceSelectable, isOpen, seedVisibility]);

  const applyPrefill = (prefill: TicketComposerPrefill, blocks: PartialBlock[], resolutionOnOpen?: boolean) => {
    // Multiple replacements can be accepted before React commits the first one.
    const pending = prefilledDraft.current;
    const preceding = pending && pending.revision !== prefillRevision ? pending : null;
    const wasOpen = isOpen || preceding != null;
    const resolution = prefill.resolution ?? (wasOpen ? undefined : resolutionOnOpen)
      ?? preceding?.isResolution ?? isResolution;
    let audience = preceding ? preceding.audience : composerAudience;
    let internal = preceding?.isInternal ?? isInternal;
    if (audienceSelectable) {
      if (!wasOpen) { audience = null; internal = false; }
      if (prefill.audience != null) {
        audience = getOfferedAudiences(configuredAudiences, resolution).includes(prefill.audience) ? prefill.audience : null;
        internal = audienceIsInternal(audience);
      }
    } else if (!portalSubmit && prefill.visibility != null) {
      internal = prefill.visibility === 'internal';
    } else if (!wasOpen) {
      const seed = seedVisibility?.(false);
      if (seed != null) internal = seed === 'internal';
    }

    const hasDraft = hasEditorContent(blocks);
    // Preserve editor line breaks in the snapshot. Before the first edit,
    // multiline parents also need the write path's one-copy subtree handling.
    const writeContent = hasDraft ? preparePrefilledComment(blocks.flatMap((block) => block.children?.length
      ? splitEmbeddedNewlineBlocks([block], { preserveChildSubtrees: true })
      : [block])) : DEFAULT_BLOCK;
    const accepted = { revision: ++nextPrefillRevision.current, blocks, writeContent, audience, isInternal: internal, isResolution: resolution };
    prefilledDraft.current = accepted;
    if (!wasOpen) setIsOpen(true);
    setComposerAudience(accepted.audience);
    setIsInternal(accepted.isInternal);
    setIsResolution(accepted.isResolution);
    // This render revision is queued after the selection updates. The host's
    // independently owned content is checked at the submit boundary as well.
    setPrefillRevision(accepted.revision);
    return { writeContent, hasDraft };
  };

  const trackPrefillEdit = (editor: PrefillEditor | null, normalizedContent: PartialBlock[]) => {
    const draft = prefilledDraft.current;
    if (!draft || !editor) return null;
    // TextEditor supplies the normalized projection of this same transaction.
    const hasDraft = hasEditorContent(normalizedContent);
    const writeContent = hasDraft ? preparePrefilledComment(normalizedContent) : DEFAULT_BLOCK;
    prefilledDraft.current = { ...draft, blocks: [...editor.document] as PartialBlock[], writeContent };
    return { writeContent, hasDraft };
  };

  const shouldBlockPrefilledSubmit = (readOnly: boolean, committedContent?: PartialBlock[]) => {
    const pending = prefilledDraft.current;
    // Compare against this handler's render, so an older handler can never
    // use a later render to authorize its own captured submit arguments.
    return pending != null && (readOnly || pending.revision !== prefillRevision
      || (committedContent !== undefined && pending.writeContent !== committedContent));
  };

  const buildSubmitArgs = useCallback((): ComposerSubmitArgs => {
    if (portalSubmit) return [false, isResolution];
    const closeStatusId = isResolution && resolutionCloseStatusId !== NO_STATUS_CHANGE ? resolutionCloseStatusId : null;
    return [
      isInternal,
      isResolution,
      closeStatusId,
      closeStatusId && notificationSuppression.suppressContactNotifications ? notificationSuppression : undefined,
      isSchedule && !isInternal && scheduledInstant
        ? { publishAt: scheduledInstant.toISOString(), timeZone: getUserTimeZone() }
        : null,
      // Never sent with an internal note, even though the draft is kept.
      allowEmailRecipients && !isInternal ? emailRecipients.payload : undefined,
      ...(audienceSelectable ? [chosenAudience] as const : []),
    ] as ComposerSubmitArgs;
  }, [portalSubmit, isInternal, isResolution, resolutionCloseStatusId, notificationSuppression, isSchedule, scheduledInstant, allowEmailRecipients, emailRecipients.payload, audienceSelectable, chosenAudience]);

  /** After a confirmed publish. Visibility and open state are the host's: classic resets Internal, Bento keeps it. */
  const resetAfterSubmit = useCallback(() => {
    setComposerAudience(null);
    emailRecipients.reset();
    setIsResolution(false);
    setResolutionCloseStatusId(NO_STATUS_CHANGE);
    setNotificationSuppression(defaultNotificationSuppression());
    setIsSchedule(false);
    setScheduledPublishAt(undefined);
    clearPrefill();
  }, [emailRecipients.reset, defaultNotificationSuppression, clearPrefill]);

  return {
    isOpen, setIsOpen, placement, open,
    isInternal, setIsInternal,
    configuredAudiences, audienceSelectable, portalSubmit, offeredAudiences, chosenAudience, audienceMissing,
    composerAudience, setComposerAudience, handleAudienceChange,
    isResolution, setIsResolution,
    resolutionCloseStatusId, setResolutionCloseStatusId,
    notificationSuppression, setNotificationSuppression, defaultNotificationSuppression,
    isSchedule, setIsSchedule, scheduledPublishAt, setScheduledPublishAt, scheduledInstant, scheduleInstantValid,
    emailRecipients,
    prefilledInitialContent: prefilledDraft.current?.blocks,
    preservePrefilledDescendants, clearPrefill, applyPrefill, trackPrefillEdit, shouldBlockPrefilledSubmit,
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

export type TicketComposerPrefillResult = { ok: true } | { ok: false; reason: 'dirty' | 'read-only' | 'submitting' };

export type ComposerSubmitInFlightRef = MutableRefObject<boolean | 'closing'>;

export interface TicketComposerHandle {
  prefill(prefill: TicketComposerPrefill, opts?: { replace?: boolean }): TicketComposerPrefillResult;
  isOpen(): boolean;
  hasContent(): boolean;
}

/** The slice of BlockNote's editor a prefill needs; keeps this file free of editor internals. */
export interface PrefillEditor {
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
  submitInFlightRef?: ComposerSubmitInFlightRef;
  /** Forward content and, for Bento, whether the editor change should arm Send. */
  onContentChange: (content: PartialBlock[], armSend: boolean) => void;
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

function preparePrefilledComment(content: PartialBlock[]): PartialBlock[] {
  return content.some((block) => block.children?.length || block.type === 'table')
    ? markPrefilledRichComment(content)
    : content;
}

/**
 * Rules: refuse when read-only or submitting; refuse a dirty composer unless `replace`; open a closed composer keeping the
 * current placement; apply resolution, then audience through the controller's own rules (an audience that is
 * not offered clears the selection, so resolution + `shared_it` keeps the resolution and requires a new choice); a bare
 * visibility is ignored when an audience is required or on the portal, which cannot post internally. Never
 * confirms: whether to ask first is the caller's UI.
 */
export function useComposerPrefill({ composer, readOnly, hasContent, resolutionOnOpen, editorRef, submitInFlightRef, onContentChange }: ComposerPrefillParams) {
  const latest = useRef({ composer, readOnly, hasContent, resolutionOnOpen, onContentChange });
  latest.current = { composer, readOnly, hasContent, resolutionOnOpen, onContentChange };
  const replacingEditorContent = useRef(false);
  const [completedSubmissions, setCompletedSubmissions] = useState(0);
  const releaseSubmitAfterCommit = () => {
    if (!submitInFlightRef) return;
    submitInFlightRef.current = 'closing';
    setCompletedSubmissions((count) => count + 1);
  };
  // Successful hosts can queue a content reset and editor remount. Keep the
  // lock until the layout's corresponding close and reset have committed.
  useLayoutEffect(() => {
    if (submitInFlightRef?.current === 'closing') submitInFlightRef.current = false;
  }, [completedSubmissions, submitInFlightRef]);

  const onEditorContentChange = useCallback((content: PartialBlock[]) => {
    if (replacingEditorContent.current) return;
    const draft = latest.current.composer.trackPrefillEdit(editorRef.current, content);
    if (draft) latest.current.hasContent = draft.hasDraft;
    latest.current.onContentChange(draft?.writeContent ?? content, draft?.hasDraft ?? true);
  }, [editorRef]);

  const handle = useMemo<TicketComposerHandle>(() => ({
    prefill(prefill, opts) {
      const { composer: c, readOnly: ro, hasContent: dirty, resolutionOnOpen, onContentChange: changed } = latest.current;
      if (ro) return { ok: false, reason: 'read-only' };
      if (submitInFlightRef?.current) return { ok: false, reason: 'submitting' };
      const editor = editorRef.current;
      // Ordinary editor changes can trim an empty parent that still holds authored descendants.
      if (!opts?.replace && (dirty || hasEditorContent(editor?.document))) return { ok: false, reason: 'dirty' };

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
      const { writeContent, hasDraft } = c.applyPrefill(prefill, content, resolutionOnOpen);
      latest.current.hasContent = hasDraft;
      changed(writeContent, hasDraft);
      return { ok: true };
    },
    isOpen: () => latest.current.composer.isOpen,
    hasContent: () => latest.current.hasContent,
  }), [editorRef, submitInFlightRef]);

  return { handle, onEditorContentChange, releaseSubmitAfterCommit };
}
