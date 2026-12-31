'use client';

import {
  forwardRef, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore,
} from 'react';
import type { PartialBlock } from '@blocknote/core';
import { formatBytes } from '@alga-psa/core/formatters';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { TextEditor } from '@alga-psa/ui/editor';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ConversationComposerHandle, ConversationComposerProps } from './composerTypes';
import { conversationComposerMode } from './conversationComposers';
import { draftSession } from './draftSession';
import { conversationErrorKey } from './errorKeys';

export const InternalConversationComposer = forwardRef<ConversationComposerHandle, ConversationComposerProps>(
  function InternalConversationComposer({
    id, ticketId, conversationId, api, messages, maxFileBytes, audienceLabel, onDraftChanged, onMessagesChanged,
  }, ref) {
    const { t } = useTranslation('features/tickets');
    const [session] = useState(() => draftSession(api, ticketId, conversationId));
    const subscribe = useCallback((listener: () => void) => session.subscribe(listener), [session]);
    const state = useSyncExternalStore(subscribe, session.getState, session.getState);
    const fileInput = useRef<HTMLInputElement>(null);
    const section = useRef<HTMLDivElement>(null);
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);

    const [modeActive, setModeActive] = useState(false);
    const focusPost = useRef(false);
    const Mode = audienceLabel ? conversationComposerMode('internal') : null;

    useLayoutEffect(() => {
      session.attach(api, { onDraftChanged, onMessagesChanged });
    }, [session, api, onDraftChanged, onMessagesChanged]);
    // Switching conversations or tickets saves what is pending.
    useEffect(() => () => { void session.flush(); }, [session]);

    useLayoutEffect(() => {
      if (!modeActive && focusPost.current) {
        section.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
      }
      focusPost.current = modeActive;
    }, [modeActive]);

    useImperativeHandle(ref, () => ({
      replyTo: (commentId) => {
        session.setReplyTarget(commentId);
        if (modeActive) setModeActive(false);
        section.current?.scrollIntoView?.({ block: 'nearest' });
        section.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
      },
    }), [modeActive, session]);

    const onContentChange = useCallback((blocks: PartialBlock[]) => session.setContent(blocks), [session]);
    const searchMentions = useCallback(
      (query: string) => api.searchTicketConversationMentions(ticketId, conversationId, query),
      [api, ticketId, conversationId],
    );

    if (state.phase === 'loading') {
      return <p role="status" className="text-sm text-muted-foreground">{t('navigator.composer.loading')}</p>;
    }
    if (state.phase === 'loadFailed') {
      return (
        <div className="flex flex-wrap items-center gap-toolbar">
          <Alert variant="destructive" className="w-auto">
            <AlertDescription>{t('navigator.composer.loadFailed')}</AlertDescription>
          </Alert>
          <Button id={`${id}-reload-draft`} type="button" variant="outline" onClick={() => void session.load()}>
            {t('navigator.retry')}
          </Button>
        </div>
      );
    }

    const parent = messages.find((message) => message.comment_id === state.parentCommentId);
    const parentAuthor = parent?.author_type === 'ai'
      ? t('navigator.messages.aiAuthor')
      : parent?.authorName || t('navigator.messages.unknownAuthor');
    const hasDraft = Boolean(state.content || state.parentCommentId || state.fileIds.length);
    const canPost = !modeActive && Boolean(state.content || state.fileIds.length) && !state.posting && !state.discarding &&
      state.uploading === 0 && !state.conflict;
    const post = () => { if (canPost) void session.post(); };

    const postComposer = (
      <div
        hidden={modeActive}
        ref={section}
        id={id}
        className="min-w-0 space-y-title border-t border-border pt-tile-y"
        onKeyDownCapture={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            post();
          }
        }}
      >
        {state.parentCommentId && (
          <div className="flex flex-wrap items-center gap-toolbar">
            <p className="text-sm text-muted-foreground">
              {parent
                ? t('navigator.composer.replyingTo', { name: parentAuthor })
                : t('navigator.composer.replyTargetMissing')}
            </p>
            <Button id={`${id}-remove-reply`} type="button" variant="ghost" size="sm"
              disabled={state.discarding} onClick={() => session.setReplyTarget(null)}>
              {t('navigator.composer.removeReply')}
            </Button>
          </div>
        )}

        <TextEditor
          key={state.editorVersion}
          id={`${id}-editor`}
          initialContent={state.content || undefined}
          onContentChange={onContentChange}
          searchMentions={searchMentions}
          allowEveryoneMention={false}
          placeholder={t('navigator.composer.placeholder')}
          maxHeight="45vh"
          editable={!state.discarding}
        />

        {state.fileIds.length > 0 && (
          <ul className="space-y-line" aria-label={t('navigator.composer.files')}>
            {state.fileIds.map((fileId, index) => {
              const file = state.files.get(fileId);
              return (
                <li key={fileId} className="flex flex-wrap items-center gap-toolbar text-sm">
                  {file === null ? (
                    <span className="text-destructive">{t('navigator.composer.fileGone')}</span>
                  ) : (
                    <span className="break-all">
                      {file ? `${file.fileName} (${formatBytes(file.size)})` : t('navigator.composer.unnamedFile')}
                    </span>
                  )}
                  <Button id={`${id}-remove-file-${index}`} type="button" variant="ghost" size="sm"
                    aria-label={t('navigator.composer.removeFileNamed', { name: file?.fileName ?? index + 1 })}
                    disabled={state.posting || state.discarding} onClick={() => session.removeFile(fileId)}>
                    {t('navigator.composer.removeFile')}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}

        {state.conflict && (
          <div role="alert" className="space-y-line">
            <p className="text-sm text-destructive">{t('navigator.composer.conflict')}</p>
            <div className="flex flex-wrap gap-toolbar">
              <Button id={`${id}-keep-mine`} type="button" variant="outline" disabled={state.discarding} onClick={() => void session.keepMine()}>
                {t('navigator.composer.keepMine')}
              </Button>
              <Button id={`${id}-use-saved`} type="button" variant="outline" disabled={state.discarding} onClick={() => void session.useSaved()}>
                {t(state.conflict.payload ? 'navigator.composer.useSaved' : 'navigator.composer.clearMine')}
              </Button>
            </div>
          </div>
        )}
        {state.error && (
          <Alert variant="destructive">
            <AlertDescription>
              {t(state.saveFailed && state.error === 'unknown' ? 'navigator.composer.saveFailed' : conversationErrorKey(state.error))}
            </AlertDescription>
          </Alert>
        )}
        {state.uploadErrors.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <ul className="space-y-line">
                {state.uploadErrors.map((failure, index) => (
                  <li key={index} className="break-words">{failure.fileName}: {t(conversationErrorKey(failure.code))}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {state.saveFailed && (
          <Button id={`${id}-retry-save`} type="button" variant="outline" onClick={() => void session.flush()}>
            {t('navigator.composer.retrySave')}
          </Button>
        )}
        {state.notice && (
          <p role="status" className="text-sm text-muted-foreground">{t(`navigator.composer.${state.notice}`)}</p>
        )}

        <div className="flex flex-wrap items-center gap-toolbar">
          <Button id={`${id}-post`} type="button" disabled={!canPost} onClick={post}>
            {t(state.posting ? 'navigator.composer.posting' : 'navigator.composer.post')}
          </Button>
          <input
            id={`${id}-file-input`}
            ref={fileInput}
            type="file"
            multiple
            hidden
            aria-label={t('navigator.composer.attach')}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              if (files.length) void session.addFiles(files, maxFileBytes);
            }}
          />
          <Button id={`${id}-attach`} type="button" variant="outline" disabled={state.uploading > 0 || state.posting || state.discarding}
            onClick={() => fileInput.current?.click()}>
            {t(state.uploading > 0 ? 'navigator.composer.uploading' : 'navigator.composer.attach')}
          </Button>
          <Button id={`${id}-discard`} type="button" variant="ghost"
            disabled={!hasDraft || state.posting || state.discarding || state.uploading > 0} onClick={() => setConfirmingDiscard(true)}>
            {t('navigator.composer.discard')}
          </Button>
        </div>

        <ConfirmationDialog
          id={`${id}-discard-dialog`}
          isOpen={confirmingDiscard}
          onClose={() => setConfirmingDiscard(false)}
          onConfirm={() => {
            setConfirmingDiscard(false);
            void session.discard();
          }}
          title={t('navigator.composer.discardTitle')}
          message={t('navigator.composer.discardMessage')}
          confirmLabel={t('navigator.composer.discard')}
        />
      </div>
    );

    if (!Mode || !audienceLabel) return postComposer;
    return (
      <div className="min-w-0 space-y-title">
        {postComposer}
        <Suspense fallback={null}>
          <Mode id={id} ticketId={ticketId} conversationId={conversationId} audienceLabel={audienceLabel}
            active={modeActive} setActive={setModeActive} onMessagesChanged={onMessagesChanged} />
        </Suspense>
      </div>
    );
  },
);
