'use client';

import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';
import { z } from 'zod';
import { formatBytes } from '@alga-psa/core/formatters';
import type { EmailConversationComposerContext, EmailConversationSendReview } from '@alga-psa/ee-email-conversations';
import type { ConversationComposerHandle, ConversationComposerProps } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';
import { draftSession } from '@alga-psa/tickets/components/ticket/conversation/draftSession';
import { conversationErrorKey } from '@alga-psa/tickets/components/ticket/conversation/errorKeys';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { EmailRecipientsInput } from '@alga-psa/ui/components/EmailRecipientsInput';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getEmailConversationComposer, prepareEmailSend, sendReviewedEmail } from '../../../lib/emailConversations/actions';
import { EmailEnvelopeSummary } from './EmailEnvelopeSummary';
import { emailErrorKey } from './emailErrorKey';
import { sendStateStore } from './sendStates';

/** The server's draft field for To and Cc. */
const RECIPIENTS = 'emailRecipients';
type Recipients = { to: string[]; cc: string[] };
const NOBODY: Recipients = { to: [], cc: [] };
// The server's rule. One address it refuses would refuse the whole draft save.
const address = z.email().max(254);

const EmailConversationComposer = forwardRef<ConversationComposerHandle, ConversationComposerProps>(
  function EmailConversationComposer({
    id, ticketId, conversationId, api, messages, maxFileBytes, audienceLabel, onDraftChanged, onMessagesChanged,
  }, ref) {
    const { t } = useTranslation('features/tickets');
    const [session] = useState(() => draftSession(api, ticketId, conversationId, { plainText: true }));
    const subscribe = useCallback((listener: () => void) => session.subscribe(listener), [session]);
    const state = useSyncExternalStore(subscribe, session.getState, session.getState);
    const sends = useMemo(() => sendStateStore(ticketId, conversationId), [ticketId, conversationId]);
    const sendStates = useSyncExternalStore(sends.subscribe, sends.get, sends.get);
    // A delivered email changes which addresses are new.
    const sentCount = [...sendStates?.values() ?? []].filter(({ status }) => status === 'sent').length;

    const fileInput = useRef<HTMLInputElement>(null);
    const section = useRef<HTMLDivElement>(null);
    const [context, setContext] = useState<EmailConversationComposerContext | null>(null);
    const [contextError, setContextError] = useState<string | null>(null);
    const [contextAttempt, setContextAttempt] = useState(0);
    const [invalid, setInvalid] = useState<{ to: string[]; cc: string[] }>(NOBODY);
    const [refused, setRefused] = useState<string[]>([]);
    const [review, setReview] = useState<EmailConversationSendReview | null>(null);
    const [busy, setBusy] = useState<'preparing' | 'sending' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<'newReview' | 'accepted' | null>(null);
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);
    const inFlight = useRef(false);
    const unconfirmed = useRef(false);
    /** The person chose the recipients, so they stay even if the message is emptied. */
    const edited = useRef(false);
    /** This composer copied the suggestion into the draft when writing began. */
    const pinned = useRef(false);

    useLayoutEffect(() => {
      session.attach(api, { onDraftChanged, onMessagesChanged });
    }, [session, api, onDraftChanged, onMessagesChanged]);
    useEffect(() => () => { void session.flush(); }, [session]);

    const latestMessageId = messages.at(-1)?.comment_id;
    useEffect(() => {
      let current = true;
      getEmailConversationComposer(conversationId).then((response) => {
        if (!current) return;
        if (response.ok === false) return setContextError(emailErrorKey(response.code));
        setContext(response.result);
        setContextError(null);
      }).catch(() => {
        if (current) setContextError('navigator.email.contextFailed');
      });
      return () => { current = false; };
    }, [conversationId, latestMessageId, sentCount, contextAttempt]);

    const saved = state.extensionFields[RECIPIENTS] as Recipients | undefined;
    const recipients = saved ?? context?.defaults ?? NOBODY;
    const writing = Boolean(state.content || state.fileIds.length);
    useEffect(() => {
      if (state.phase !== 'ready' || !context) return;
      if (writing && !saved) {
        // What is on screen when writing begins stays, whatever arrives next.
        pinned.current = true;
        session.setExtensionField(RECIPIENTS, context.defaults ?? NOBODY);
      } else if (!writing && saved && pinned.current && !edited.current) {
        pinned.current = false;
        session.setExtensionField(RECIPIENTS, undefined);
      }
    }, [context, saved, session, state.phase, writing]);

    useImperativeHandle(ref, () => ({
      replyTo: (commentId) => {
        session.setReplyTarget(commentId);
        section.current?.scrollIntoView?.({ block: 'nearest' });
        section.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
      },
    }), [session]);

    const changeRecipients = (field: keyof Recipients, next: string[]) => {
      const accepted = next.filter((email) => address.safeParse(email).success);
      setRefused(next.filter((email) => !accepted.includes(email)));
      const other = field === 'to' ? 'cc' : 'to';
      const taken = new Set(accepted.map((email) => email.toLowerCase()));
      edited.current = true;
      session.setExtensionField(RECIPIENTS, {
        ...recipients, [field]: accepted, [other]: recipients[other].filter((email) => !taken.has(email.toLowerCase())),
      });
    };
    const isNew = (email: string) => Boolean(context?.knownAddresses && !context.knownAddresses.includes(email.toLowerCase()));
    const chipNote = (email: string) => isNew(email) ? t('navigator.email.newAddress') : undefined;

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

    const unusable = [...invalid.to, ...invalid.cc, ...refused];
    const hasDraft = Boolean(state.content || state.parentCommentId || state.fileIds.length || saved);
    const canReview = Boolean(state.content.trim()) && recipients.to.length > 0 && unusable.length === 0 &&
      busy === null && !state.discarding && state.uploading === 0 && !state.conflict;

    const prepare = async () => {
      if (!canReview || inFlight.current) return;
      inFlight.current = true;
      setBusy('preparing');
      setError(null);
      setNotice(null);
      try {
        // Pin first: what is reviewed is what the draft holds.
        session.setExtensionField(RECIPIENTS, recipients);
        const revision = await session.saveNow();
        if (revision === null) {
          setError('navigator.composer.saveFailed');
          return;
        }
        const response = await prepareEmailSend(conversationId, revision);
        if (response.ok === false) setError(emailErrorKey(response.code));
        else setReview(response.result);
      } catch {
        setError('navigator.errors.general');
      } finally {
        inFlight.current = false;
        setBusy(null);
      }
    };

    const closeReview = () => {
      if (inFlight.current) return;
      setReview(null);
      setError(null);
      if (unconfirmed.current) void rereadAfterUnconfirmed();
      unconfirmed.current = false;
    };

    /** A send whose answer was lost may have been accepted: then the draft is gone and a message exists. */
    const rereadAfterUnconfirmed = async () => {
      await session.load();
      const { phase, content, fileIds, extensionFields } = session.getState();
      if (phase === 'ready' && !content && fileIds.length === 0 && !extensionFields[RECIPIENTS]) {
        edited.current = false;
        pinned.current = false;
      }
      sends.refresh();
      onMessagesChanged();
    };

    const send = async () => {
      if (!review || inFlight.current) return;
      inFlight.current = true;
      setBusy('sending');
      setError(null);
      try {
        const { operationId, envelopeHash, revision } = review;
        const response = await sendReviewedEmail({ operationId, envelopeHash, revision });
        if (response.ok === false) {
          setError(emailErrorKey(response.code));
          return;
        }
        unconfirmed.current = false;
        setReview(null);
        if (response.result.status === 'new_review_required') {
          setNotice('newReview');
          return;
        }
        edited.current = false;
        pinned.current = false;
        session.markPublished(revision);
        setNotice('accepted');
        sends.refresh();
        onMessagesChanged();
      } catch {
        // Confirming the same review again is safe: it sends once.
        unconfirmed.current = true;
        setError('navigator.email.unconfirmed');
      } finally {
        inFlight.current = false;
        setBusy(null);
      }
    };

    const parent = messages.find((message) => message.comment_id === state.parentCommentId);
    const recipientField = (field: keyof Recipients) => (
      <EmailRecipientsInput
        id={`${id}-${field}`}
        label={t(`navigator.email.${field}`)}
        value={recipients[field].map((email) => ({ email }))}
        onChange={(next) => changeRecipients(field, next.map(({ email }) => email))}
        invalidEntries={invalid[field]}
        onInvalidEntriesChange={(entries) => setInvalid((current) => ({ ...current, [field]: entries }))}
        chipNote={chipNote}
        disabled={state.discarding || busy !== null}
      />
    );

    return (
      <div ref={section} id={id} className="min-w-0 space-y-title border-t border-border pt-tile-y"
        onKeyDownCapture={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            void prepare();
          }
        }}
      >
        <p className="text-sm text-muted-foreground">
          {t('navigator.email.sendsEmail', { audience: audienceLabel ?? '' })}
        </p>
        {context && (
          <p className="break-words text-sm text-muted-foreground">
            {t('navigator.email.envelopeLine', { from: context.from.email, subject: context.subject })}
          </p>
        )}
        {contextError && (
          <div className="flex flex-wrap items-center gap-toolbar">
            <Alert variant="destructive" className="w-auto"><AlertDescription>{t(contextError)}</AlertDescription></Alert>
            <Button id={`${id}-retry-context`} type="button" variant="outline" size="sm"
              onClick={() => setContextAttempt((value) => value + 1)}>
              {t('navigator.retry')}
            </Button>
          </div>
        )}
        {state.parentCommentId && (
          <div className="flex flex-wrap items-center gap-toolbar">
            <p className="text-sm text-muted-foreground">
              {parent
                ? t('navigator.composer.replyingTo', { name: parent.authorName || t('navigator.messages.unknownAuthor') })
                : t('navigator.composer.replyTargetMissing')}
            </p>
            <Button id={`${id}-remove-reply`} type="button" variant="ghost" size="sm"
              disabled={state.discarding} onClick={() => session.setReplyTarget(null)}>
              {t('navigator.composer.removeReply')}
            </Button>
          </div>
        )}

        {recipientField('to')}
        {recipientField('cc')}
        {[...recipients.to, ...recipients.cc].some(isNew) && (
          <p className="text-sm text-muted-foreground">{t('navigator.email.newAddressHint')}</p>
        )}
        {refused.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription className="break-all">
              {t('navigator.email.invalidAddress', { addresses: refused.join(', ') })}
            </AlertDescription>
          </Alert>
        )}
        {writing && recipients.to.length === 0 && (
          <p className="text-sm text-muted-foreground">{t('navigator.email.needsRecipient')}</p>
        )}

        <TextArea
          id={`${id}-body`}
          label={t('navigator.email.body')}
          value={state.content}
          onChange={(event) => { setNotice(null); session.setText(event.target.value); }}
          disabled={state.discarding || busy !== null}
          rows={6}
          wrapperClassName="!mb-0"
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
                    disabled={busy !== null || state.discarding} onClick={() => session.removeFile(fileId)}>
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
              <Button id={`${id}-keep-mine`} type="button" variant="outline" disabled={state.discarding}
                onClick={() => void session.keepMine()}>
                {t('navigator.composer.keepMine')}
              </Button>
              <Button id={`${id}-use-saved`} type="button" variant="outline" disabled={state.discarding}
                onClick={() => void session.useSaved()}>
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
        {error && !review && (
          <Alert variant="destructive">
            <AlertDescription>{t(error)}</AlertDescription>
          </Alert>
        )}
        {state.saveFailed && (
          <Button id={`${id}-retry-save`} type="button" variant="outline" onClick={() => void session.flush()}>
            {t('navigator.composer.retrySave')}
          </Button>
        )}
        {notice && <p role="status" className="text-sm text-muted-foreground">{t(`navigator.email.${notice}`)}</p>}

        <div className="flex flex-wrap items-center gap-toolbar">
          <Button id={`${id}-review`} type="button" disabled={!canReview} onClick={() => void prepare()}>
            {t(busy === 'preparing' ? 'navigator.email.preparing' : 'navigator.email.review')}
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
          <Button id={`${id}-attach`} type="button" variant="outline"
            disabled={state.uploading > 0 || busy !== null || state.discarding}
            onClick={() => fileInput.current?.click()}>
            {t(state.uploading > 0 ? 'navigator.composer.uploading' : 'navigator.composer.attach')}
          </Button>
          <Button id={`${id}-discard`} type="button" variant="ghost"
            disabled={!hasDraft || busy !== null || state.discarding || state.uploading > 0}
            onClick={() => setConfirmingDiscard(true)}>
            {t('navigator.composer.discard')}
          </Button>
        </div>

        {review && (
          <Dialog
            id={`${id}-review-dialog`}
            isOpen
            onClose={closeReview}
            title={t('navigator.email.reviewTitle')}
            className="max-w-2xl"
            footer={
              <FormActions
                id={`${id}-review`}
                mode="create"
                cancelId={`${id}-review-cancel`}
                saveId={`${id}-send`}
                saveLabel={t(busy === 'sending' ? 'navigator.email.sending' : 'navigator.email.send')}
                saveDisabled={busy === 'sending'}
                onCancel={closeReview}
                onSave={() => void send()}
              />
            }
          >
            <DialogContent>
              <div className="space-y-field">
                <EmailEnvelopeSummary id={`${id}-envelope`} envelope={review.envelope} isNew={isNew} />
                {error && <Alert variant="destructive"><AlertDescription>{t(error)}</AlertDescription></Alert>}
              </div>
            </DialogContent>
          </Dialog>
        )}

        <ConfirmationDialog
          id={`${id}-discard-dialog`}
          isOpen={confirmingDiscard}
          onClose={() => setConfirmingDiscard(false)}
          onConfirm={() => {
            setConfirmingDiscard(false);
            edited.current = false;
            pinned.current = false;
            void session.discard();
          }}
          title={t('navigator.composer.discardTitle')}
          message={t('navigator.composer.discardMessage')}
          confirmLabel={t('navigator.composer.discard')}
        />
      </div>
    );
  },
);

export default EmailConversationComposer;
