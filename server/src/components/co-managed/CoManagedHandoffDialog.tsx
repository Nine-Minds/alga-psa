'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useEffect, useRef, useState } from 'react';
import type { CoManagedSharedResource, CoManagedTicketHandoffRequest } from '@alga-psa/co-managed';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { escalateSharedTicketAction, handBackSharedTicketAction, revokeSharedTicketGrantAction } from '@/lib/actions/coManagedSharedWorkActions';
import type { SharedTicketHandoffRefusalCode } from '@/lib/actions/coManagedSharedWorkActions';
import { newCoManagedOperationId } from './coManagedOperationId';
import { useCoManagedWorkSignals } from './CoManagedWorkSignalsProvider';

type Translate = (key: string) => string;

// LEVERAGE: pattern co-managed-action-refusal — 2nd UI refusal-code→text map (see refusalText in CoManagedDelegatedAdministration); literal keys keep the locale-key scan honest.
const refusalText = (t: Translate, code: SharedTicketHandoffRefusalCode) => ({
  INVALID_HANDOFF: t('coManaged.ticket.refusal.invalidHandoff'),
  HANDOFF_CHANGED: t('coManaged.ticket.refusal.handoffChanged'),
  ALREADY_RESPONSIBLE: t('coManaged.ticket.refusal.alreadyResponsible'),
  ALREADY_REVOKED: t('coManaged.ticket.refusal.alreadyRevoked'),
  DESTINATION_UNAVAILABLE: t('coManaged.ticket.refusal.destinationUnavailable'),
  CAPABILITY_UNAVAILABLE: t('coManaged.ticket.refusal.capabilityUnavailable'),
  NOT_AVAILABLE: t('coManaged.ticket.refusal.notAvailable'),
  READ_ONLY: t('coManaged.ticket.refusal.readOnly'),
} satisfies Record<SharedTicketHandoffRefusalCode, string>)[code];

export type HandoffAction = 'escalate' | 'handback' | 'revoke';

/**
 * Escalate / hand back / take back / revoke as a native Dialog with the
 * footer pattern. The command is frozen on first submit (one operation id,
 * one expectedRevision) so an uncertain outcome is retried as the same
 * request, never as a second operation.
 */
export default function CoManagedHandoffDialog({ action, side, resource, revision, onSaved, onClose, onReload }: {
  action: HandoffAction; side: 'customer' | 'sponsor'; resource: CoManagedSharedResource; revision: number;
  onSaved: () => void; onClose: () => void; onReload: () => void;
}) {
  const { t } = useTranslation('msp/licensing');
  const { refresh: refreshWorkSignals } = useCoManagedWorkSignals();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  // A refusal is held as its code and translated at render, like the delegated-administration screen.
  const [refusal, setRefusal] = useState<SharedTicketHandoffRefusalCode | null>(null);
  const request = useRef<{ action: HandoffAction; resource: CoManagedSharedResource; input: CoManagedTicketHandoffRequest } | null>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const label = action === 'handback' && side === 'customer' ? 'takeBack' : action;
  const id = 'co-ticket-handoff';

  async function submit() {
    if (inFlight.current || (!request.current && !note.trim())) return;
    request.current ??= { action, resource: { ...resource }, input: { operationId: newCoManagedOperationId(), expectedRevision: revision, note: note.trim() } };
    inFlight.current = true; setBusy(true); setUncertain(false); setRefusal(null);
    const saved = request.current;
    try {
      const command = saved.action === 'escalate' ? escalateSharedTicketAction : saved.action === 'handback' ? handBackSharedTicketAction : revokeSharedTicketGrantAction;
      const result = await command(saved.resource, saved.input);
      if (!result.ok) {
        // A refusal is a definite outcome: stay open, and let the next submit be a fresh operation.
        inFlight.current = false;
        request.current = null;
        if (mounted.current) { setBusy(false); setRefusal(result.code); }
        return;
      }
    } catch {
      inFlight.current = false;
      if (mounted.current) { setBusy(false); setUncertain(true); }
      return;
    }
    inFlight.current = false;
    // Escalate / hand back / take back changes the callout and badge counts.
    refreshWorkSignals();
    if (mounted.current) { setBusy(false); onSaved(); }
  }

  const dismiss = () => { if (!inFlight.current) onClose(); };
  return <Dialog id={`${id}-dialog`} isOpen title={t(`coManaged.ticket.${label}`)} onClose={dismiss} hideCloseButton={busy}
    footer={<FormActions
              id="co-managed-handoff-dialog"
              form="co-managed-handoff-dialog-form"
              mode="create"
              cancelId={`${id}-cancel`}
              saveId={`${id}-submit`}
              saveLabel={t(busy ? 'common:actions.saving' : `coManaged.ticket.${uncertain ? 'retry' : label}`)}
              onCancel={uncertain ? onReload : dismiss}
              isSaving={busy}
            />}>
    <DialogContent><Form id="co-managed-handoff-dialog-form" onSubmit={() => void submit()}>
      <p className="text-sm text-[rgb(var(--color-text-700))]">{t(`coManaged.ticket.${action}Help`)}</p>
      <FormField label={t('coManaged.ticket.note')} required={!request.current} error={!request.current && !note.trim() ? t('common:form.missing.enterValue') : null}>
        <TextArea id={`${id}-note`} maxLength={10000} value={note}
        disabled={busy || uncertain} onChange={event => setNote(event.target.value)} />
      </FormField>
      <p className="text-xs text-[rgb(var(--color-text-500))]">{t('coManaged.ticket.noteAudience')}</p>
      {uncertain && <p role="alert" className="text-sm text-destructive">{t('coManaged.ticket.uncertain')}</p>}
      {refusal && <p role="alert" className="text-sm text-destructive">{refusalText(t, refusal)}</p>}
    </Form></DialogContent>
  </Dialog>;
}
