'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { EmailConversationSendState } from '@alga-psa/ee-email-conversations';
import type { ConversationMessageStatusProps } from '@alga-psa/tickets/components/ticket/conversation/emailConversationTypes';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { closeEmailSend, retryEmailSend } from '../../../lib/emailConversations/actions';
import { EmailEnvelopeSummary } from './EmailEnvelopeSummary';
import { emailErrorKey } from './emailErrorKey';
import { sendStateStore } from './sendStates';

type Decision = { kind: 'retry' | 'close'; state: EmailConversationSendState };

export default function EmailMessageStatus({ id, ticketId, conversationId, commentId, readOnly }: ConversationMessageStatusProps) {
  const { t } = useTranslation('features/tickets');
  const store = useMemo(() => sendStateStore(ticketId, conversationId), [ticketId, conversationId]);
  const states = useSyncExternalStore(store.subscribe, store.get, store.get);
  useEffect(() => store.watch(commentId), [store, states, commentId]);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const state = states?.get(commentId);
  if (!state) return null;

  const label = () => {
    if (state.status === 'unknown') return t(state.closed ? 'navigator.email.status.closed' : 'navigator.email.status.unknown');
    if (state.status === 'queued') return t(state.held ? 'navigator.email.status.held' : 'navigator.email.status.queued');
    if (state.status === 'failed') {
      const reason = state.failureCode ? t(`navigator.email.reasons.${state.failureCode}`) : '';
      if (state.duplicateRisk) return `${t('navigator.email.status.failedAfterUnknown')} ${reason}`.trim();
      if (reason) return t('navigator.email.status.failedBecause', { reason });
    }
    return t(`navigator.email.status.${state.status}`);
  };
  const open = (kind: Decision['kind']) => {
    setError(null);
    // The dialog keeps the attempt it was opened on, which is the one the person is deciding about.
    setDecision({ kind, state });
  };
  const decide = async () => {
    if (!decision || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const response = decision.kind === 'retry'
        ? await retryEmailSend(decision.state.operationId, decision.state.duplicateRisk)
        : await closeEmailSend(decision.state.operationId);
      if (response.ok === false) {
        setError(emailErrorKey(response.code));
      } else {
        setDecision(null);
      }
      store.refresh();
    } catch {
      setError('navigator.email.decisionFailed');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const warn = state.status === 'unknown' || state.status === 'failed';
  const retrying = decision?.kind === 'retry';
  return (
    <div id={id} className="space-y-line">
      <p role="status" className={`text-sm ${warn ? 'font-medium text-destructive' : 'text-muted-foreground'}`}>{label()}</p>
      {!readOnly && (state.canRetry || state.canClose) && (
        <div className="flex flex-wrap gap-toolbar">
          {state.canRetry && (
            <Button id={`${id}-retry`} type="button" variant="outline" size="sm" onClick={() => open('retry')}>
              {t('navigator.email.retry')}
            </Button>
          )}
          {state.canClose && (
            <Button id={`${id}-close`} type="button" variant="ghost" size="sm" onClick={() => open('close')}>
              {t('navigator.email.close')}
            </Button>
          )}
        </div>
      )}
      {decision && (
        <Dialog
          id={`${id}-dialog`}
          isOpen
          onClose={() => { if (!inFlight.current) setDecision(null); }}
          title={t(retrying ? 'navigator.email.retryTitle' : 'navigator.email.closeTitle')}
          className={retrying ? 'max-w-2xl' : 'max-w-md'}
          footer={
            <FormActions
              id={id}
              mode="edit"
              cancelId={`${id}-cancel`}
              saveId={`${id}-confirm`}
              saveLabel={t(retrying ? 'navigator.email.retry' : 'navigator.email.close')}
              saveDisabled={pending}
              onCancel={() => { if (!inFlight.current) setDecision(null); }}
              onSave={() => void decide()}
            />
          }
        >
          <DialogContent>
            <div className="space-y-field">
              {!retrying && <p className="text-sm">{t('navigator.email.closeMessage')}</p>}
              {retrying && decision.state.duplicateRisk && (
                <Alert variant="destructive">
                  <AlertDescription>{t('navigator.email.duplicateWarning')}</AlertDescription>
                </Alert>
              )}
              {retrying && decision.state.envelope && (
                <EmailEnvelopeSummary id={`${id}-envelope`} envelope={decision.state.envelope} />
              )}
              {error && <Alert variant="destructive"><AlertDescription>{t(error)}</AlertDescription></Alert>}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
