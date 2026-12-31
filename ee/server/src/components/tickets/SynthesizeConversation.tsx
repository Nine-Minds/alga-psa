'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ConversationDraft } from '@alga-psa/conversations';
import { ConversationMessageBody } from '@alga-psa/tickets/components/ticket/conversation/ConversationMessageBody';
import type { ConversationToolbarProps } from '@alga-psa/tickets/components/ticket/conversation/conversationToolbarTypes';
import { observeDraftSession, observeOpenDraftSession } from '@alga-psa/tickets/components/ticket/conversation/draftSession';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { canSynthesizeTicketConversation, submitTicketConversationSynthesis } from '../../lib/conversationAi/actions';

const MAIN_STREAM = 'ticket';

type Status = 'refused' | 'unavailable' | 'failed' | 'discarded' | 'conflict' | 'editorBusy' | 'draftSaved';
type Observation = { draft: ConversationDraft; editor: ReturnType<typeof observeDraftSession> };
type Destination = { value: string; label: string; conversationId: string | null };

export default function SynthesizeConversation(props: ConversationToolbarProps) {
  return <SynthesisAction key={JSON.stringify([props.ticketId, props.source?.conversationId])} {...props} />;
}

function SynthesisAction({
  id, ticketId, source, destinations, api, isDestinationOpen, onPrepared, onDialogOpenChange,
}: ConversationToolbarProps) {
  const { t } = useTranslation('features/tickets');
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const sourceMounted = useRef(false);
  const sourceId = source?.conversationId ?? null;
  useLayoutEffect(() => {
    sourceMounted.current = true;
    return () => { sourceMounted.current = false; };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    onDialogOpenChange(true);
    return () => onDialogOpenChange(false);
  }, [open, onDialogOpenChange]);

  useEffect(() => {
    let current = true;
    canSynthesizeTicketConversation(ticketId, sourceId).then((allowed) => {
      if (current) setAvailable(allowed);
    }).catch(() => { /* The capability could not be established. */ });
    return () => { current = false; };
  }, [ticketId, sourceId]);

  if (!available && !open) return null;
  const actionId = `${id}-synthesize`;
  const options: Destination[] = [
    { conversationId: null, value: MAIN_STREAM, label: t('synthesis.ticketDestination', { ticket: t('navigator.ticket') }) },
    ...destinations.filter((row) => row.canPost && row.kind === 'internal').map((row) => ({
      conversationId: row.conversationId,
      value: row.conversationId,
      label: t('navigator.choice', {
        name: row.name,
        kind: t('navigator.kind.internal'),
        audience: t(row.audience === 'organization_private' ? 'navigator.privateAudience' : 'navigator.sharedAudience'),
      }),
    })),
  ];
  return (
    <>
      {available && (
        <Button id={actionId} type="button" variant="outline" disabled={pending} onClick={() => setOpen(true)}>
          {t('synthesis.action')}
        </Button>
      )}
      {open && <SynthesisDialog id={`${actionId}-dialog`} ticketId={ticketId} sourceId={sourceId}
        sourceName={source?.name ?? t('navigator.ticket')} destinations={options} api={api}
        inFlight={inFlight} sourceMounted={sourceMounted} setPending={setPending} onClose={() => setOpen(false)}
        onUnavailable={() => setAvailable(false)} isDestinationOpen={isDestinationOpen} onPrepared={onPrepared} />}
    </>
  );
}

function SynthesisDialog({
  id, ticketId, sourceId, sourceName, destinations, api, onClose, onUnavailable, isDestinationOpen, onPrepared, inFlight,
  sourceMounted, setPending,
}: {
  id: string;
  ticketId: string;
  sourceId: string | null;
  sourceName: string;
  destinations: Destination[];
  api: ConversationToolbarProps['api'];
  onClose: () => void;
  onUnavailable: () => void;
  isDestinationOpen: ConversationToolbarProps['isDestinationOpen'];
  onPrepared: ConversationToolbarProps['onPrepared'];
  inFlight: { current: boolean };
  sourceMounted: { current: boolean };
  setPending: (pending: boolean) => void;
}) {
  const { t } = useTranslation(['features/tickets', 'common']);
  const [destination, setDestination] = useState('');
  const [confirmation, setConfirmation] = useState<Observation | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [phase, setPhase] = useState<'reading' | 'generating' | null>(null);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const chosen = destinations.find(({ value }) => value === destination);
  const close = () => {
    active.current = false;
    onClose();
  };

  const readDraft = async (conversationId: string | null) => {
    const response = await api.getTicketConversationDraft(ticketId, conversationId);
    if (response.ok === false) throw new Error(response.code);
    return response.result;
  };

  async function observe(conversationId: string | null): Promise<Observation | null> {
    const editor = conversationId === null ? null : observeDraftSession(ticketId, conversationId);
    if (conversationId !== null && !editor) return null;
    const draft = await readDraft(conversationId);
    if (editor && !editor.isCurrent()) return null;
    return { draft, editor };
  }

  async function refreshNamedDraft(conversationId: string, observed: Observation, generatedRevision: number) {
    if (sourceMounted.current) {
      if (!observed.editor?.isCurrent()) return false;
      const prepared = await readDraft(conversationId);
      if (sourceMounted.current) {
        return prepared.revision === generatedRevision && observed.editor.adoptPreparedText(prepared);
      }
    }

    // Opening the destination manually unmounts the source toolbar. The new session
    // can receive the result if it is still on the revision generation replaced.
    if (!isDestinationOpen(conversationId)) return false;
    const editor = await observeOpenDraftSession(ticketId, conversationId, observed.draft.revision);
    if (!editor || !isDestinationOpen(conversationId)) return false;
    const prepared = await readDraft(conversationId);
    return isDestinationOpen(conversationId) && prepared.revision === generatedRevision &&
      editor.adoptPreparedText(prepared);
  }

  async function generate() {
    if (!chosen || inFlight.current || status === 'unavailable') return;
    inFlight.current = true;
    setPending(true);
    setPhase('reading');
    setStatus(null);
    const { conversationId } = chosen;
    try {
      const observed = await observe(conversationId);
      if (!active.current) return;
      if (!observed) {
        setConfirmation(null);
        setStatus('editorBusy');
        return;
      }
      const { draft } = observed;
      if (confirmation && (draft.revision !== confirmation.draft.revision ||
          (confirmation.editor && !confirmation.editor.isCurrent()))) {
        setConfirmation(observed);
        setStatus('conflict');
        return;
      }
      if (draft.payload && !confirmation) {
        setConfirmation(observed);
        return;
      }

      setConfirmation(null);
      setPhase('generating');
      const result = await submitTicketConversationSynthesis(ticketId, {
        sourceConversationId: sourceId,
        output: conversationId === null ? { kind: 'ticket_stream' } : { kind: 'conversation', conversationId },
        expectedDraftRevision: draft.revision,
        ...(confirmation && draft.payload ? { confirmedReplacementRevision: draft.revision } : {}),
      });
      if (result.status === 'succeeded') {
        const readyForNavigation = conversationId === null ||
          await refreshNamedDraft(conversationId, observed, result.draftRevision);
        // The saved revision can refresh the destination after the dialog closes.
        // Only an uninterrupted flow may change the selection.
        const navigate = active.current && readyForNavigation;
        if (navigate) close();
        else if (active.current) setStatus('draftSaved');
        onPrepared(conversationId, navigate);
        return;
      }

      if (result.status === 'unavailable' && sourceMounted.current) onUnavailable();
      if (!active.current) return;
      if (result.status === 'conflict') {
        const latest = await observe(conversationId);
        if (!active.current) return;
        setConfirmation(latest);
        setStatus(latest ? 'conflict' : 'editorBusy');
      } else {
        setStatus(result.status);
      }
    } catch {
      if (active.current) {
        setConfirmation(null);
        setStatus('failed');
      }
    } finally {
      inFlight.current = false;
      if (sourceMounted.current) setPending(false);
      if (active.current) setPhase(null);
    }
  }

  return (
    <Dialog id={id} isOpen onClose={close} title={t('synthesis.action')}
      footer={<FormActions id={id} mode="create" saveId={`${id}-generate`}
        saveLabel={t(confirmation?.draft.payload ? 'synthesis.replaceAndGenerate' : 'synthesis.generate')}
        saveDisabled={Boolean(phase) || status === 'unavailable'}
        onCancel={phase === 'generating' ? undefined : close}
        form={`${id}-form`}>
        {phase === 'generating' && (
          <Button id={`${id}-close-progress`} type="button" variant="outline" onClick={close}>
            {t('common:actions.close', 'Close')}
          </Button>
        )}
      </FormActions>}>
      <DialogContent>
        <Form id={`${id}-form`} onSubmit={generate}>
          <DialogDescription className="break-words">{t('synthesis.description', { source: sourceName })}</DialogDescription>
          <FormField label={t('sharing.destination')} required error={chosen ? null : t('sharing.chooseDestination')}>
            <CustomSelect id={`${id}-destination`} value={destination} disabled={Boolean(phase) || status === 'unavailable'} placeholder={t('sharing.chooseDestination')}
            options={destinations} onValueChange={(value) => {
              setDestination(value);
              setConfirmation(null);
              setStatus(null);
            }} />
          </FormField>
          {phase && <p role="status">{t(`synthesis.${phase}`)}</p>}
          {status && <Alert variant={status === 'draftSaved' ? 'default' : 'destructive'}>
            <AlertDescription>{t(`synthesis.${status}`)}</AlertDescription>
          </Alert>}
          {confirmation?.draft.payload && (
            <div className="space-y-head">
              <p role="status">{t('synthesis.replaceMessage')}</p>
              <div id={`${id}-saved-draft`} className="max-h-48 overflow-auto rounded border p-tile"
                role="region" tabIndex={0} aria-label={t('synthesis.savedDraft')}>
                {confirmation.draft.contentFormat === 'plain-text' || chosen?.conversationId === null
                  ? <p className="whitespace-pre-wrap break-words">{confirmation.draft.payload.content}</p>
                  : <ConversationMessageBody content={confirmation.draft.payload.content} />}
              </div>
              {confirmation.draft.payload.selectedFileIds.length > 0 && <p>{t('synthesis.replaceFiles')}</p>}
              {confirmation.draft.payload.parentCommentId && <p>{t('synthesis.replaceReply')}</p>}
            </div>
          )}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
