/**
 * One author's draft of one named conversation: what the editor holds, what the server has, and the
 * one queue through which saves, publishing and discarding reach it.
 *
 * A session outlives the composer that shows it. Switching away flushes it, switching back while it
 * is still busy (or could not save) finds the same text, and it is dropped once nothing is pending.
 * Framework-free: the composer subscribes to it.
 */
import type { PartialBlock } from '@blocknote/core';
import { createTicketRichTextParagraph } from '../../../lib/ticketRichText';
import { EMPTY_CONVERSATION_EDITOR_CONTENT, type ConversationDraft, type ConversationDraftPayload } from '@alga-psa/conversations';
import { generateUUID } from '@alga-psa/core';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { registerLeaveGuard } from '@alga-psa/ui/lib/leaveGuard';
import type { TicketNamedConversationMethods } from '../../../lib/ticketDataSource';

export const DRAFT_SAVE_DELAY_MS = 800;
export const MAX_DRAFT_FILES = 20;

export type DraftFile = { fileName: string; size: number } | null;

export interface DraftState {
  phase: 'loading' | 'ready' | 'loadFailed';
  /** Serialized editor blocks, or the text itself in a plain-text session. Empty when there is nothing. */
  content: string;
  /** Fields a kind adds to its drafts, such as email recipients. */
  extensionFields: ConversationDraftPayload['extensionFields'];
  parentCommentId: string | null;
  fileIds: string[];
  /** Names and sizes of selected files. Null: the file is gone. Absent: not known. */
  files: ReadonlyMap<string, DraftFile>;
  /** Set when the stored draft moved on without this session. Saving stops until the author chooses. */
  conflict: ConversationDraft | null;
  saveFailed: boolean;
  posting: boolean;
  discarding: boolean;
  uploading: number;
  /** A server error code, or `unknown` when no answer arrived. */
  error: string | null;
  /** Files the last attach left out. Saving does not clear them. */
  uploadErrors: ReadonlyArray<{ fileName: string; code: string }>;
  /** Text was typed while the post was in flight, so it was kept. */
  notice: 'keptNewText' | 'keptAllText' | null;
  /** Changes when the editor must be remounted with `content`. */
  editorVersion: number;
}

export type DraftApi = Pick<TicketNamedConversationMethods,
  'getTicketConversationDraft' | 'saveTicketConversationDraft' | 'discardTicketConversationDraft' |
  'publishTicketConversationDraft' | 'uploadTicketConversationFile' | 'describeTicketConversationFiles'>;

export interface DraftListeners {
  /** The conversation gained or lost its stored draft. */
  onDraftChanged?: () => void;
  /** Messages may have changed: a post landed, or another session may have published. */
  onMessagesChanged?: () => void;
}

type Local = Pick<DraftState, 'content' | 'parentCommentId' | 'fileIds' | 'extensionFields'>;

export interface DraftSessionOptions {
  /** The body is text, never rich-text blocks: what an email sends. */
  plainText?: boolean;
}

const EMPTY: Local = { content: '', parentCommentId: null, fileIds: [], extensionFields: {} };
const isEmpty = (local: Local) => !local.content && !local.parentCommentId && local.fileIds.length === 0 &&
  Object.keys(local.extensionFields).length === 0;
// The server returns object keys in its own order, so compare them sorted.
const sortedKeys = (_key: string, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
const serialize = (local: Local) =>
  JSON.stringify([local.content, local.parentCommentId, local.fileIds, local.extensionFields], sortedKeys);

function fromDraft({ payload, contentFormat }: ConversationDraft, plainText: boolean): Local {
  if (!payload) return EMPTY;
  const content = !plainText && contentFormat === 'plain-text' && payload.content
    ? JSON.stringify(payload.content.split(/\r?\n/).flatMap(createTicketRichTextParagraph))
    : payload.content;
  return {
    content: content === EMPTY_CONVERSATION_EDITOR_CONTENT ? '' : content, parentCommentId: payload.parentCommentId,
    fileIds: payload.selectedFileIds, extensionFields: payload.extensionFields,
  };
}

function parseBlocks(content: string): PartialBlock[] | null {
  try {
    const blocks = JSON.parse(content);
    return Array.isArray(blocks) ? blocks : null;
  } catch {
    return null;
  }
}

export class DraftSession {
  private state: DraftState = {
    phase: 'loading', content: '', extensionFields: {}, parentCommentId: null, fileIds: [], files: new Map(), conflict: null,
    saveFailed: false, posting: false, discarding: false, uploading: 0, error: null, uploadErrors: [], notice: null,
    editorVersion: 0,
  };
  private revision = 0;
  private stored = false;
  private saved = serialize(EMPTY);
  /** Jobs queued or running. */
  private busy = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** A publish whose outcome may still be unknown: retrying that revision reuses its id. */
  private operation: { revision: number; operationId: string } | null = null;
  private subscribers = new Set<() => void>();
  private listeners: DraftListeners = {};
  /** Leaves the registry and the leave guard. Null while the session is in neither. */
  private drop: (() => void) | null = null;

  constructor(
    private api: DraftApi,
    private readonly ticketId: string,
    private readonly conversationId: string,
    private readonly register: (session: DraftSession) => () => void,
    private readonly plainText = false,
  ) {
    this.hold();
    void this.load();
  }

  readonly getState = () => this.state;

  private hold() {
    if (this.drop) return;
    const unregister = this.register(this);
    const unguard = registerLeaveGuard(() => this.isUnsaved());
    this.drop = () => { unguard(); unregister(); };
  }

  subscribe(listener: () => void): () => void {
    // The load can finish, and the session count as idle, before its composer is on screen.
    this.hold();
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
      // Deferred: React may resubscribe in the same commit.
      queueMicrotask(() => this.release());
    };
  }

  /** The mounted composer's data source and callbacks. */
  attach(api: DraftApi, listeners: DraftListeners) {
    this.api = api;
    this.listeners = listeners;
    // What failed while nothing was on screen is tried again.
    if (this.state.phase === 'loadFailed') void this.load();
    else if (this.state.saveFailed) void this.flush();
  }

  /** True while leaving the page could lose text or a file. */
  isUnsaved(): boolean {
    return this.state.phase === 'ready' &&
      (this.state.uploading > 0 || serialize(this.local()) !== this.saved);
  }

  /** A persisted draft can be refreshed only while this exact local editor state is still idle. */
  canRefresh(state: DraftState, expectedRevision = this.revision): boolean {
    return this.state === state && state.phase === 'ready' && this.busy === 0 && this.timer === null &&
      this.revision === expectedRevision && !this.operation && !state.conflict && !state.saveFailed && !this.isUnsaved();
  }

  waitForLoad(): Promise<void> | undefined {
    if (this.state.phase === 'loading') return this.queue;
  }

  adoptPreparedText(draft: ConversationDraft): void {
    // Prepared text with no files is adopted synchronously. There is no metadata read during which
    // the editor could change.
    void this.adopt(draft, 'ready');
  }

  load(): Promise<void> {
    this.update({ phase: 'loading', error: null });
    return this.enqueue(async () => {
      try {
        const response = await this.api.getTicketConversationDraft(this.ticketId, this.conversationId);
        if (response.ok === false) return this.update({ phase: 'loadFailed', error: response.code });
        await this.adopt(response.result, 'ready');
      } catch {
        this.update({ phase: 'loadFailed', error: 'unknown' });
      }
    });
  }

  // While a discard is in flight the draft takes no changes: it would be erased with the rest.
  setContent(blocks: PartialBlock[]) {
    if (this.state.discarding) return;
    const content = hasEditorContent(blocks) ? JSON.stringify(blocks) : '';
    if (content === this.state.content) return;
    this.edit({ content });
  }

  /** The body of a plain-text session. */
  setText(content: string) {
    if (this.state.phase !== 'ready' || this.state.discarding || content === this.state.content) return;
    this.edit({ content });
  }

  setExtensionField(name: string, value: ConversationDraftPayload['extensionFields'][string] | undefined) {
    if (this.state.phase !== 'ready' || this.state.discarding) return;
    const extensionFields = { ...this.state.extensionFields };
    if (value === undefined) delete extensionFields[name];
    else extensionFields[name] = value;
    if (serialize({ ...this.local(), extensionFields }) !== serialize(this.local())) this.edit({ extensionFields });
  }

  /** Saves, then names the stored revision that holds exactly what is shown. Null when there is none. */
  async saveNow(): Promise<number | null> {
    await this.flush();
    const { phase, conflict, saveFailed, uploading } = this.state;
    return phase === 'ready' && !conflict && !saveFailed && uploading === 0 && this.stored && !this.isUnsaved()
      ? this.revision : null;
  }

  /** A send of `revision` consumed the stored draft. */
  markPublished(revision: number) {
    if (this.revision !== revision) return;
    this.clearTimer();
    // Publishing clears the row and advances it once.
    this.revision = revision + 1;
    this.setStored(false);
    this.replace(EMPTY);
  }

  setReplyTarget(parentCommentId: string | null) {
    if (this.state.phase === 'ready' && !this.state.discarding) this.edit({ parentCommentId });
  }

  removeFile(fileId: string) {
    if (this.state.discarding) return;
    this.edit({ fileIds: this.state.fileIds.filter((id) => id !== fileId) });
    void this.flush();
  }

  async addFiles(files: File[], maxBytes: number) {
    if (this.state.discarding) return;
    this.update({ uploadErrors: [] });
    const leftOut = (fileName: string, code: string) =>
      this.update({ uploadErrors: [...this.state.uploadErrors, { fileName, code }] });
    for (const file of files) {
      if (file.size > maxBytes) {
        leftOut(file.name, 'fileTooLarge');
        continue;
      }
      if (this.state.fileIds.length + this.state.uploading >= MAX_DRAFT_FILES) {
        leftOut(file.name, 'FILE_LIMIT_EXCEEDED');
        continue;
      }
      this.update({ uploading: this.state.uploading + 1 });
      try {
        const fileId = generateUUID();
        const form = new FormData();
        form.set('fileId', fileId);
        form.set('file', file);
        const response = await this.api.uploadTicketConversationFile(this.ticketId, this.conversationId, form);
        if (response.ok === true) {
          const { fileName, size } = response.file;
          this.update({ files: new Map(this.state.files).set(response.file.fileId, { fileName, size }) });
          this.edit({ fileIds: [...this.state.fileIds, response.file.fileId] });
        } else {
          leftOut(file.name, response.code);
        }
      } catch {
        leftOut(file.name, 'uploadFailed');
      } finally {
        this.update({ uploading: this.state.uploading - 1 });
      }
    }
    await this.flush();
  }

  /** Saves what is pending now. Resolves once the queue reaches it. */
  flush(): Promise<void> {
    this.clearTimer();
    return this.enqueue(() => this.save());
  }

  /** Saves the latest text, then publishes that revision. */
  post(): Promise<void> {
    const { phase, posting, discarding, uploading, conflict } = this.state;
    if (phase !== 'ready' || posting || discarding || uploading > 0 || conflict) return Promise.resolve();
    this.clearTimer();
    this.update({ posting: true, error: null, uploadErrors: [], notice: null });
    return this.enqueue(async () => {
      try {
        await this.publish();
      } finally {
        this.update({ posting: false });
      }
    });
  }

  discard(): Promise<void> {
    const { phase, posting, discarding, uploading } = this.state;
    // An upload finishing afterwards would put its file back.
    if (phase !== 'ready' || posting || discarding || uploading > 0) return Promise.resolve();
    this.clearTimer();
    this.update({ discarding: true, error: null, uploadErrors: [], notice: null });
    return this.enqueue(async () => {
      try {
        // An unconfirmed save may have created the row, so only a clean, unstored draft skips the server.
        if (this.stored || this.state.saveFailed) {
          const response = await this.api.discardTicketConversationDraft(this.ticketId, this.conversationId, this.revision);
          if (response.ok === false) {
            if (response.code === 'CONVERSATION_DRAFT_CONFLICT') await this.reconcile(EMPTY);
            else this.update({ error: response.code });
            return;
          }
          this.revision = response.result;
          this.setStored(false);
        }
        this.replace(EMPTY);
      } catch {
        this.update({ error: 'unknown' });
      } finally {
        this.update({ discarding: false });
        // A failed discard leaves text whose pending save was cancelled above.
        if (serialize(this.local()) !== this.saved) this.scheduleSave();
      }
    });
  }

  /** Resolves a conflict by saving this session's text over the stored draft. */
  keepMine(): Promise<void> {
    const remote = this.state.conflict;
    if (!remote) return Promise.resolve();
    this.revision = remote.revision;
    this.saved = serialize(fromDraft(remote, this.plainText));
    this.operation = null;
    this.setStored(remote.payload !== null);
    this.update({ conflict: null, error: null });
    return this.flush();
  }

  /** Resolves a conflict by replacing this session's text with the stored draft. */
  useSaved(): Promise<void> {
    const remote = this.state.conflict;
    if (!remote) return Promise.resolve();
    this.operation = null;
    this.clearTimer();
    return this.enqueue(() => this.adopt(remote, 'ready'));
  }

  private local(): Local {
    const { content, parentCommentId, fileIds, extensionFields } = this.state;
    return { content, parentCommentId, fileIds, extensionFields };
  }

  /** What the server holds at `revision`. */
  private savedLocal(): Local {
    const [content, parentCommentId, fileIds, extensionFields] = JSON.parse(this.saved);
    return { content, parentCommentId, fileIds, extensionFields };
  }

  /** A save went through. Only its own failure is cleared; other errors are still unanswered. */
  private saveSucceeded() {
    this.update({ saveFailed: false, error: this.state.saveFailed ? null : this.state.error });
  }

  private async adopt(draft: ConversationDraft, phase: DraftState['phase']) {
    const local = fromDraft(draft, this.plainText);
    let files = new Map(this.state.files);
    if (local.fileIds.length > 0) {
      try {
        const described = await this.api.describeTicketConversationFiles(this.ticketId, this.conversationId, local.fileIds);
        files = new Map(local.fileIds.map((id) => {
          const file = described.find((candidate) => candidate.fileId === id);
          return [id, file ? { fileName: file.fileName, size: file.size } : null];
        }));
      } catch {
        // Names are unknown, not gone. Publishing still checks every file.
      }
    }
    this.revision = draft.revision;
    this.saved = serialize(local);
    // The first load only learns what the list already shows.
    if (this.state.phase === 'loading') this.stored = draft.payload !== null;
    else this.setStored(draft.payload !== null);
    this.update({
      phase, content: local.content, extensionFields: local.extensionFields,
      parentCommentId: local.parentCommentId, fileIds: local.fileIds, files,
      conflict: null, saveFailed: false, error: null, editorVersion: this.state.editorVersion + 1,
    });
  }

  /** Shows `local`, which the server already agrees with, in a fresh editor. */
  private replace(local: Local) {
    this.saved = serialize(local);
    this.update({
      content: local.content, extensionFields: local.extensionFields, parentCommentId: local.parentCommentId, fileIds: local.fileIds,
      conflict: null, saveFailed: false, editorVersion: this.state.editorVersion + 1,
    });
  }

  private edit(change: Partial<Local>) {
    // Changing the draft answers a refused post; a failed save stays until a save goes through.
    this.update({ ...change, notice: null, error: this.state.saveFailed ? this.state.error : null });
    this.scheduleSave();
  }

  private scheduleSave() {
    // Not restarted by later keystrokes, so continuous typing is still saved.
    if (this.timer || this.state.conflict) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.enqueue(() => this.save());
    }, DRAFT_SAVE_DELAY_MS);
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.busy += 1;
    const run = this.queue.then(job).finally(() => {
      this.busy -= 1;
      this.release();
    });
    this.queue = run.catch(() => undefined);
    return this.queue;
  }

  /** Runs inside the queue only, so saves of one draft never overlap. */
  private async save(): Promise<void> {
    if (this.state.phase !== 'ready' || this.state.conflict) return;
    const local = this.local();
    const snapshot = serialize(local);
    if (snapshot === this.saved) {
      if (this.state.saveFailed) this.saveSucceeded();
      return;
    }
    try {
      const empty = isEmpty(local);
      // Never create a row just to say there is nothing.
      if (empty && !this.stored && !this.state.saveFailed) {
        this.saved = snapshot;
        return;
      }
      const response = empty
        ? await this.api.discardTicketConversationDraft(this.ticketId, this.conversationId, this.revision)
        : await this.api.saveTicketConversationDraft(this.ticketId, this.conversationId, {
          expectedRevision: this.revision,
          payload: {
            content: local.content || (this.plainText ? '' : EMPTY_CONVERSATION_EDITOR_CONTENT), parentCommentId: local.parentCommentId,
            selectedFileIds: local.fileIds, extensionFields: local.extensionFields,
          },
        });
      if (response.ok === true) {
        this.revision = response.result;
        // An empty editor counts as empty even when its stored representation has a paragraph.
        this.saved = snapshot;
        this.setStored(!empty);
        this.saveSucceeded();
      } else if (response.code === 'CONVERSATION_DRAFT_CONFLICT') {
        await this.reconcile(local, empty);
      } else {
        this.update({ saveFailed: true, error: response.code });
      }
    } catch {
      this.update({ saveFailed: true, error: 'unknown' });
    }
  }

  /**
   * The stored revision is not the one expected. If the server already holds `attempted` (a lost
   * response), carry on; anything else is a conflict for the author to settle.
   */
  private async reconcile(attempted: Local, clearing = false) {
    const response = await this.api.getTicketConversationDraft(this.ticketId, this.conversationId);
    if (response.ok === false) {
      this.update({ saveFailed: true, error: response.code });
      return;
    }
    const remote = response.result;
    const matches = remote.payload === null
      ? clearing
      : !isEmpty(attempted) && serialize(fromDraft(remote, this.plainText)) === serialize(attempted);
    if (matches) {
      this.revision = remote.revision;
      this.saved = serialize(attempted);
      this.setStored(remote.payload !== null);
      this.saveSucceeded();
      return;
    }
    this.clearTimer();
    this.setStored(remote.payload !== null);
    this.update({ conflict: remote, saveFailed: false, error: null });
    this.listeners.onMessagesChanged?.();
  }

  private async publish() {
    await this.save();
    if (this.state.saveFailed || this.state.conflict) return;
    // Exactly what that revision holds. Anything typed since the save began is not being posted.
    const posted = this.savedLocal();
    if (!this.stored || isEmpty(posted)) return;
    const revision = this.revision;
    if (this.operation?.revision !== revision) this.operation = { revision, operationId: generateUUID() };
    let response;
    try {
      response = await this.api.publishTicketConversationDraft(this.ticketId, this.conversationId, {
        revision, operationId: this.operation.operationId,
      });
    } catch {
      this.update({ error: 'unknown' });
      return;
    }
    if (response.ok === false) {
      if (response.code === 'CONVERSATION_DRAFT_CONFLICT') {
        await this.reconcile(EMPTY).catch(() => this.update({ error: 'unknown' }));
        return;
      }
      if (response.code === 'CONVERSATION_OPERATION_CONFLICT' || response.code === 'FILE_OPERATION_CONFLICT') {
        this.operation = null;
      }
      this.update({ error: response.code });
      return;
    }

    this.operation = null;
    // Publishing clears the row and advances it once.
    this.revision = revision + 1;
    this.setStored(false);
    const now = this.local();
    if (serialize(now) === serialize(posted)) {
      this.replace(EMPTY);
    } else {
      this.keepTypedSince(posted, now);
    }
    this.listeners.onMessagesChanged?.();
  }

  /** Text typed during the post stays. Whole new blocks can be separated from what was sent. */
  private keepTypedSince(posted: Local, now: Local) {
    const sent = parseBlocks(posted.content) ?? [];
    const current = parseBlocks(now.content) ?? [];
    const appended = current.length > sent.length &&
      JSON.stringify(current.slice(0, sent.length)) === JSON.stringify(sent);
    const unchanged = now.content === posted.content;
    const rest = appended ? current.slice(sent.length) : current;
    const content = unchanged ? '' : hasEditorContent(rest) ? JSON.stringify(rest) : '';
    this.saved = serialize(EMPTY);
    this.update({
      content,
      parentCommentId: now.parentCommentId === posted.parentCommentId ? null : now.parentCommentId,
      fileIds: now.fileIds.filter((id) => !posted.fileIds.includes(id)),
      notice: unchanged || !content ? null : appended ? 'keptNewText' : 'keptAllText',
      editorVersion: appended || unchanged ? this.state.editorVersion + 1 : this.state.editorVersion,
    });
    this.scheduleSave();
  }

  private setStored(stored: boolean) {
    if (this.stored === stored) return;
    this.stored = stored;
    this.listeners.onDraftChanged?.();
  }

  private update(change: Partial<DraftState>) {
    this.state = { ...this.state, ...change };
    this.subscribers.forEach((notify) => notify());
  }

  private release() {
    if (this.subscribers.size > 0 || this.busy > 0 || this.timer || this.operation) return;
    if (this.state.uploading > 0 || this.state.conflict || this.state.saveFailed || this.isUnsaved()) return;
    this.drop?.();
    this.drop = null;
  }
}

const sessions = new Map<string, DraftSession>();

/** Observe a mounted editor or a session retained by an in-flight save, without creating one. */
export function observeDraftSession(ticketId: string, conversationId: string, expectedRevision?: number) {
  const key = `${ticketId}:${conversationId}`;
  const session = sessions.get(key);
  const state = session?.getState();
  const isCurrent = () => sessions.get(key) === session &&
    (!session || Boolean(state && session.canRefresh(state, expectedRevision)));
  if (!isCurrent()) return null;
  return {
    isCurrent,
    adoptPreparedText(draft: ConversationDraft) {
      if (!isCurrent() || draft.contentFormat !== 'plain-text' || !draft.payload ||
          draft.payload.selectedFileIds.length > 0) return false;
      session?.adoptPreparedText(draft);
      return true;
    },
  };
}

/** Observe an existing destination after its initial load, while it still holds the reviewed revision. */
export async function observeOpenDraftSession(ticketId: string, conversationId: string, expectedRevision: number) {
  const key = `${ticketId}:${conversationId}`;
  const session = sessions.get(key);
  if (!session) return null;
  await session.waitForLoad();
  if (sessions.get(key) !== session) return null;
  return observeDraftSession(ticketId, conversationId, expectedRevision);
}

/** The live session for this conversation, or a new one that loads the stored draft. */
export function draftSession(
  api: DraftApi, ticketId: string, conversationId: string, options?: DraftSessionOptions,
): DraftSession {
  const key = `${ticketId}:${conversationId}`;
  const existing = sessions.get(key);
  if (existing) return existing;
  return new DraftSession(api, ticketId, conversationId, (self) => {
    if (!sessions.has(key)) sessions.set(key, self);
    return () => { if (sessions.get(key) === self) sessions.delete(key); };
  }, options?.plainText);
}
