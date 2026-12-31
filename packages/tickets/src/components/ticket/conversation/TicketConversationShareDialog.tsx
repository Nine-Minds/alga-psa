'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CONVERSATION_FILE_MAX_COUNT } from '@alga-psa/conversations';
import type { ConversationDraft } from '@alga-psa/conversations';
import type { TicketNamedConversationMethods } from '../../../lib/ticketDataSource';

export interface ShareDestination {
  conversationId: string | null;
  label: string;
}

const MAIN_STREAM = 'ticket';

export function TicketConversationShareDialog({ id, ticketId, sourceCommentId, destinations, api, onClose, onPrepared }: {
  id: string;
  ticketId: string;
  sourceCommentId: string;
  destinations: ShareDestination[];
  api: TicketNamedConversationMethods & { sharing: NonNullable<TicketNamedConversationMethods['sharing']> };
  onClose: () => void;
  onPrepared: (conversationId: string | null) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const [destination, setDestination] = useState('');
  const [files, setFiles] = useState<Array<{ fileId: string; fileName: string }> | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<ConversationDraft | null>(null);
  const [error, setError] = useState<'filesFailed' | 'prepareFailed' | 'draftChanged' | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(false);

  useEffect(() => {
    let current = true;
    active.current = true;
    api.sharing.listTicketConversationShareFiles(ticketId, sourceCommentId).then((response) => {
      if (!current) return;
      if (response.ok) setFiles(response.result);
      else setError('filesFailed');
    }).catch(() => { if (current) setError('filesFailed'); });
    return () => { current = false; active.current = false; };
  }, [api.sharing, sourceCommentId, ticketId]);

  const chosen = destinations.find(({ conversationId }) => (conversationId ?? MAIN_STREAM) === destination);
  const prepare = async () => {
    if (!chosen || !files || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const conversationId = chosen.conversationId;
    try {
      const observed = confirm ?? await readDraft(conversationId);
      if (!active.current) return;
      if (observed.payload && !confirm) {
        setConfirm(observed);
        return;
      }
      const response = await api.sharing.prepareTicketConversationShare(ticketId, {
        sourceCommentId,
        destinationConversationId: conversationId,
        expectedRevision: observed.revision,
        ...(confirm ? { confirmedReplacementRevision: observed.revision } : {}),
        selectedFileIds: selected,
      });
      if (!active.current) return;
      setConfirm(null);
      if (response.ok === true) {
        onPrepared(conversationId);
      } else if (response.code === 'CONVERSATION_DRAFT_CONFLICT') {
        const latest = await readDraft(conversationId);
        if (!active.current) return;
        if (latest.payload) setConfirm(latest);
        setError('draftChanged');
      } else {
        setError('prepareFailed');
      }
    } catch {
      if (active.current) {
        setConfirm(null);
        setError('prepareFailed');
      }
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  };

  async function readDraft(conversationId: string | null) {
    const response = await api.getTicketConversationDraft(ticketId, conversationId);
    if (response.ok === false) throw new Error(response.code);
    return response.result;
  }

  const close = () => { if (!inFlight.current) onClose(); };
  return (
    <Dialog
      id={id}
      isOpen
      onClose={close}
      title={t('sharing.title')}
      footer={
        <FormActions
          id={id}
          mode="create"
          saveId={`${id}-prepare`}
          saveLabel={t(confirm ? 'sharing.replaceSaved' : 'sharing.prepare')}
          isSaving={busy}
          onCancel={close}
          form="ticket-conversation-share-form"
        />
      }
    >
      <Form id="ticket-conversation-share-form" onSubmit={() => void prepare()}>
        <FormField label={t('sharing.destination')}>
          <CustomSelect id={`${id}-destination`} value={destination} disabled={busy} placeholder={t('sharing.chooseDestination')}
            options={destinations.map(({ conversationId, label }) => ({ value: conversationId ?? MAIN_STREAM, label }))}
            onValueChange={(value) => { setDestination(value); setConfirm(null); if (files) setError(null); }} />
        </FormField>
        {!files && !error && <p role="status">{t('sharing.loadingFiles')}</p>}
        {files && files.length > 0 && (
          <fieldset className="space-y-2" disabled={busy}>
            <legend>{t('sharing.files')}</legend>
            {files.map(({ fileId, fileName }) => (
              <FormField key={fileId} layout="inline" label={fileName}>
                <Checkbox id={`${id}-file-${fileId}`}
                  checked={selected.includes(fileId)}
                  disabled={selected.length >= CONVERSATION_FILE_MAX_COUNT && !selected.includes(fileId)}
                  onChange={({ target }) => setSelected((previous) => target.checked
                    ? [...previous, fileId] : previous.filter((value) => value !== fileId))} />
              </FormField>
            ))}
          </fieldset>
        )}
        {error && <Alert variant="destructive"><AlertDescription>{t(`sharing.${error}`)}</AlertDescription></Alert>}
        {confirm && <p role="status" className="text-sm">{t('sharing.replaceSavedMessage')}</p>}
      </Form>
    </Dialog>
  );
}
