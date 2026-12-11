'use client';

import React from 'react';
import Link from 'next/link';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { getInteractionById } from '@alga-psa/clients/actions/queryActions';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IInteraction } from '@alga-psa/types';

/**
 * The recent interactions on the incoming-call card used to be plain text.
 * Opening one from the card needs a surface the card can actually reach: the
 * call surface is mounted above the workspace drawer provider, so this is a
 * self-contained dialog rather than a drawer. It reads through the same
 * permission-scoped action the interaction list uses.
 */
export function CallInteractionDialog({
  interactionId,
  onClose,
}: {
  interactionId: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation('msp/core');
  const { formatDate } = useFormatters();
  const [interaction, setInteraction] = React.useState<IInteraction | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!interactionId) {
      setInteraction(null);
      setError(null);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const result = await getInteractionById(interactionId);
        if (!active) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setInteraction(result as IInteraction);
        setError(null);
      } catch (loadError) {
        if (!active) return;
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    })();
    return () => {
      active = false;
    };
  }, [interactionId]);

  if (!interactionId) return null;

  const title = interaction?.title
    || t('telephony.incomingCall.interactionDialogTitle', { defaultValue: 'Interaction' });

  return (
    <Dialog
      id="incoming-call-interaction-dialog"
      isOpen
      onClose={onClose}
      title={title}
      className="max-w-lg"
    >
      <DialogContent>
        {error ? (
          <p id="incoming-call-interaction-error" role="alert" className="text-sm text-[rgb(var(--color-text-700))]">
            {error}
          </p>
        ) : !interaction ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('common:status.loading', { defaultValue: 'Loading…' })}
          </p>
        ) : (
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs font-medium text-[rgb(var(--color-text-500))]">
                {t('telephony.incomingCall.interactionType', { defaultValue: 'Type' })}
              </dt>
              <dd id="incoming-call-interaction-type">{interaction.type_name ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-[rgb(var(--color-text-500))]">
                {t('telephony.incomingCall.interactionDate', { defaultValue: 'When' })}
              </dt>
              <dd id="incoming-call-interaction-date">
                {interaction.interaction_date
                  ? formatDate(interaction.interaction_date as unknown as string, { dateStyle: 'medium', timeStyle: 'short' })
                  : '—'}
              </dd>
            </div>
            {interaction.notes && (
              <div>
                <dt className="text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('telephony.incomingCall.interactionNotes', { defaultValue: 'Notes' })}
                </dt>
                <dd id="incoming-call-interaction-notes" className="whitespace-pre-wrap">
                  {interaction.notes}
                </dd>
              </div>
            )}
          </dl>
        )}
      </DialogContent>
      <DialogFooter>
        {interaction?.ticket_id && (
          <Button id="incoming-call-interaction-open-ticket" variant="outline" asChild>
            <Link href={`/msp/tickets/${interaction.ticket_id}`}>
              {t('telephony.incomingCall.interactionOpenTicket', { defaultValue: 'Open ticket' })}
            </Link>
          </Button>
        )}
        <Button id="incoming-call-interaction-close" variant="ghost" onClick={onClose}>
          {t('common:actions.close', { defaultValue: 'Close' })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export default CallInteractionDialog;
