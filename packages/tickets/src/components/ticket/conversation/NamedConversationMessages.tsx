'use client';

import { useCallback, useMemo, useState, type ReactNode, type RefObject } from 'react';
import type { PartialBlock } from '@blocknote/core';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ReactionDisplay } from '@alga-psa/ui/components/ReactionDisplay';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import { TextEditor } from '@alga-psa/ui/editor';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';
import { TicketMessageSharing } from './TicketMessageSharing';
import { extractTicketRichTextPlainText } from '../../../lib/ticketRichText';
import { useTicketDataSource } from '../TicketDataSourceContext';
import { ConversationFileList } from './ConversationFileList';
import { ticketConversationMessageAnchorId } from '../ticketConversationLocation';
import { ConversationMessageBody } from './ConversationMessageBody';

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
  /** What the conversation's kind says about a message, such as whether it was sent. */
  renderStatus?: (commentId: string) => ReactNode;
}

const EXCERPT_LENGTH = 120;

export function NamedConversationMessages({ messages, ...props }: MessagesProps) {
  const byId = useMemo(() => new Map(messages.map((message) => [message.comment_id, message])), [messages]);
  return (
    <ol className="divide-y divide-border">
      {messages.map((message) => (
        <Message key={message.comment_id} message={message}
          parent={message.parent_comment_id ? byId.get(message.parent_comment_id) ?? null : undefined} {...props} />
      ))}
    </ol>
  );
}

/** Scrolls to and focuses a message without a hash link, which the navigator would read as a destination. */
function jumpToMessage(anchorId: string) {
  const target = document.getElementById(anchorId);
  if (!target) return;
  if (!target.hasAttribute('tabindex')) {
    target.tabIndex = -1;
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
  }
  target.scrollIntoView?.({ block: 'center' });
  target.focus({ preventScroll: true });
}

/** What a reply answers. `parent` is null when that message is no longer in the conversation. */
function ReplyParent({ elementId, parent, onJump }: {
  elementId: string;
  parent: TicketConversationViewMessage | null;
  onJump: (commentId: string) => void;
}) {
  const { t } = useTranslation('features/tickets');
  if (!parent) return <p className="text-xs text-muted-foreground">{t('navigator.messages.replyParentUnavailable')}</p>;

  const label = t('navigator.messages.replyingTo', { name: parent.authorName || t('navigator.messages.unknownAuthor') });
  const text = Array.from(extractTicketRichTextPlainText(parent.note ?? parent.markdown_content).replace(/\s+/g, ' ').trim());
  const excerpt = text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).join('')}…` : text.join('')
    || (parent.files?.length ? t('navigator.messages.replyAttachmentOnly') : '');
  return (
    <Button id={`${elementId}-parent`} label={label} type="button" variant="link" size="inline"
      className="w-full min-w-0 flex-col items-start border-s-2 border-border text-start text-xs"
      onClick={() => onJump(parent.comment_id)}>
      <span className="max-w-full break-words">{label}</span>
      <span className="max-w-full truncate font-normal text-muted-foreground">{excerpt}</span>
    </Button>
  );
}

function Message({ id, message, parent, conversationId, readOnly, userNames, writable, onReply, searchMentions, onChanged, isInDrawer, focusedId, anchor, renderStatus }:
  Omit<MessagesProps, 'messages'> & {
    message: TicketConversationViewMessage;
    /** Undefined when the message is not a reply. */
    parent?: TicketConversationViewMessage | null;
  }) {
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
    <li id={ticketConversationMessageAnchorId(id, commentId, isInDrawer)} ref={focused ? anchor : undefined}
      tabIndex={focused ? -1 : undefined} aria-current={focused ? 'true' : undefined}
      className={`space-y-line py-list-row focus:-mx-fact focus:rounded focus:px-fact focus:outline-none focus:ring-2 focus:ring-primary ${focused ? '-mx-fact rounded px-fact ring-2 ring-primary' : ''}`}>
      <div className="flex flex-wrap items-baseline gap-toolbar">
        <span className="text-sm font-medium">{message.author_type === 'ai' ? t('navigator.messages.aiAuthor') : message.authorName || t('navigator.messages.unknownAuthor')}</span>
        <time className="text-xs text-muted-foreground" dateTime={message.created_at}>
          {formatDate(message.created_at, { dateStyle: 'medium', timeStyle: 'short' })}
        </time>
      </div>
      {parent !== undefined && (
        <ReplyParent elementId={elementId} parent={parent}
          onJump={(parentId) => jumpToMessage(ticketConversationMessageAnchorId(id, parentId, isInDrawer))} />
      )}
      {editing ? (
        <div className="space-y-line">
          <TextEditor
            id={`${elementId}-editor`}
            initialContent={draft || undefined}
            onContentChange={onEditChange}
            searchMentions={searchMentions}
            allowEveryoneMention={false}
          />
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
        <ConversationMessageBody content={body} />
      )}

      <ConversationFileList id={elementId} files={message.files} missing={message.missingFiles}
        refused={message.refusedFiles} />
      {renderStatus?.(commentId)}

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
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{t(`navigator.messages.${error}Failed`)}</AlertDescription>
        </Alert>
      )}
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
