'use client';

import { lazy, Suspense, useCallback, useState, type RefObject } from 'react';
import type { PartialBlock } from '@blocknote/core';
import { formatBytes } from '@alga-psa/core/formatters';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ReactionDisplay } from '@alga-psa/ui/components/ReactionDisplay';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';
import { extractTicketRichTextPlainText } from '../../../lib/ticketRichText';
import { TicketMessageSharing } from './TicketMessageSharing';
import { useTicketDataSource } from '../TicketDataSourceContext';

// Only an edit needs the editor, so reading messages does not load it.
const TextEditor = lazy(() => import('@alga-psa/ui/editor').then((module) => ({ default: module.TextEditor })));

/** Edits in progress, so switching conversations and back does not lose one. */
const editsInProgress = new Map<string, string>();

interface MessagesProps {
  id: string;
  conversationId?: string;
  readOnly?: boolean;
  messages: TicketConversationViewMessage[];
  userNames?: Record<string, string>;
  /** The viewer may write here: offers edit and delete of their own messages, and reactions. */
  writable: boolean;
  /** Absent when there is no composer to reply with. */
  onReply?: (commentId: string) => void;
  searchMentions: (query: string) => Promise<Array<{ user_id: string; display_name: string; username?: string | null; email: string }>>;
  onChanged: () => void;
  /** The ticket stream behind a drawer may hold the same anchors, so a drawer prefixes its own. */
  isInDrawer?: boolean;
  /** The message a link opened, which the screen scrolls to and focuses through `anchor`. */
  focusedId?: string | null;
  anchor?: RefObject<HTMLLIElement | null>;
}

export function NamedConversationMessages({ messages, ...props }: MessagesProps) {
  return (
    <ol className="divide-y divide-border">
      {messages.map((message) => <Message key={message.comment_id} message={message} {...props} />)}
    </ol>
  );
}

function Message({ id, message, conversationId, readOnly, userNames, writable, onReply, searchMentions, onChanged, isInDrawer, focusedId, anchor }:
  Omit<MessagesProps, 'messages'> & { message: TicketConversationViewMessage }) {
  const { t } = useTranslation('features/tickets');
  const { formatDate } = useFormatters();
  const { comments } = useTicketDataSource();
  const commentId = message.comment_id;
  const elementId = `${id}-message-${commentId}`;
  const body = message.note ?? message.markdown_content ?? '';
  const [draft, setDraft] = useState<string | null>(() => editsInProgress.get(commentId) ?? null);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<'edit' | 'delete' | 'react' | null>(null);
  const editing = writable && draft !== null;
  useRegisterUnsavedChanges(elementId, editing && draft !== body);

  const stopEditing = () => {
    editsInProgress.delete(commentId);
    setDraft(null);
    setError(null);
  };
  const onEditChange = useCallback((blocks: PartialBlock[]) => {
    const next = hasEditorContent(blocks) ? JSON.stringify(blocks) : '';
    editsInProgress.set(commentId, next);
    setDraft(next);
  }, [commentId]);

  const run = async (kind: 'edit' | 'delete' | 'react', work: () => Promise<unknown>, done?: () => void) => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await work();
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(kind);
        return;
      }
      done?.();
      onChanged();
    } catch {
      setError(kind);
    } finally {
      setPending(false);
    }
  };

  const react = (emoji: string) => void run('react', () => comments.toggleCommentReaction(commentId, emoji));
  const own = writable && message.isOwn === true;
  const reactions = message.reactions ?? [];
  const focused = commentId === focusedId;

  return (
    <li id={`${isInDrawer ? `${id}-` : ''}comment-${commentId}`} ref={focused ? anchor : undefined}
      tabIndex={focused ? -1 : undefined} aria-current={focused ? 'true' : undefined}
      className={`space-y-line py-list-row ${focused ? 'rounded ring-2 ring-primary' : ''}`}>
      <div className="flex flex-wrap items-baseline gap-toolbar">
        <span className="text-sm font-medium">{message.authorName || t('navigator.messages.unknownAuthor')}</span>
        <time className="text-xs text-muted-foreground" dateTime={message.created_at}>
          {formatDate(message.created_at, { dateStyle: 'medium', timeStyle: 'short' })}
        </time>
      </div>
      {editing ? (
        <div className="space-y-line">
          <Suspense fallback={null}>
            <TextEditor
              id={`${elementId}-editor`}
              initialContent={draft || undefined}
              onContentChange={onEditChange}
              searchMentions={searchMentions}
              allowEveryoneMention={false}
            />
          </Suspense>
          <div className="flex flex-wrap gap-toolbar">
            <Button id={`${elementId}-save`} type="button" disabled={pending || !draft}
              onClick={() => void run('edit', () => comments.updateComment(commentId, { note: draft! }), stopEditing)}>
              {t('common:actions.save')}
            </Button>
            <Button id={`${elementId}-cancel`} type="button" variant="ghost" disabled={pending} onClick={stopEditing}>
              {t('common:actions.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="whitespace-pre-wrap break-words text-sm">{extractTicketRichTextPlainText(body)}</p>
      )}

      {message.files && message.files.length > 0 && (
        <ul className="space-y-line">
          {message.files.map((file) => (
            <li key={file.fileId}>
              <a id={`${elementId}-file-${file.fileId}`} className="break-all text-sm text-[rgb(var(--badge-info-text))] underline"
                href={`/api/conversation-files/${file.fileId}`} download={file.fileName}>
                {file.fileName} ({formatBytes(file.size)})
              </a>
            </li>
          ))}
        </ul>
      )}

      {writable ? (
        <ReactionDisplay id={elementId} reactions={reactions} userNames={userNames} onToggle={react} onAdd={react} />
      ) : reactions.length > 0 && (
        <p className="text-sm">{reactions.map((reaction) => `${reaction.emoji} ${reaction.count}`).join('  ')}</p>
      )}

      {!editing && (onReply || own) && (
        <div className="flex flex-wrap gap-toolbar">
          {onReply && (
            <Button id={`${elementId}-reply`} type="button" variant="ghost" size="sm" onClick={() => onReply(commentId)}>
              {t('navigator.messages.reply')}
            </Button>
          )}
          {own && (
            <>
              <Button id={`${elementId}-edit`} type="button" variant="ghost" size="sm" disabled={pending}
                onClick={() => setDraft(body)}>
                {t('navigator.messages.edit')}
              </Button>
              <Button id={`${elementId}-delete`} type="button" variant="ghost" size="sm" disabled={pending}
                onClick={() => setConfirming(true)}>
                {t('navigator.messages.delete')}
              </Button>
            </>
          )}
        </div>
      )}
      {conversationId && !editing && (
        <TicketMessageSharing id={elementId} commentId={commentId} conversationId={conversationId} readOnly={readOnly} />
      )}
      {error && <p role="alert" className="text-sm text-destructive">{t(`navigator.messages.${error}Failed`)}</p>}
      <ConfirmationDialog
        id={`${elementId}-delete-dialog`}
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void run('delete', () => comments.deleteComment(commentId));
        }}
        title={t('navigator.messages.deleteTitle')}
        message={t('navigator.messages.deleteMessage')}
        confirmLabel={t('navigator.messages.delete')}
      />
    </li>
  );
}
