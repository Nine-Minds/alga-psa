'use client';

import React from 'react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * Which calls the automatic ticket is for (#alga-2026-0003510).
 *
 * `null` is the behaviour the toggle alone has always had: every matched call.
 * A tenant that never touches these boxes keeps it, which is why "all three
 * ticked" and "no policy yet" are shown the same way and why unticking the
 * last box stores an empty list rather than falling back to null.
 */

export const AUTO_TICKET_CALL_KINDS = ['answered_incoming', 'missed', 'outgoing'] as const;
export type AutoTicketCallKind = (typeof AUTO_TICKET_CALL_KINDS)[number];

const LABEL_DEFAULTS: Record<AutoTicketCallKind, string> = {
  answered_incoming: 'Answered incoming calls',
  missed: 'Missed calls',
  outgoing: 'Outgoing calls',
};

export function AutoTicketCallKinds({
  idPrefix,
  directions,
  disabled,
  onChange,
}: {
  idPrefix: string;
  /** null means every matched call. */
  directions: string[] | null;
  disabled?: boolean;
  onChange: (directions: string[]) => void;
}) {
  const { t } = useTranslation('msp/integrations');
  const selected = directions ?? [...AUTO_TICKET_CALL_KINDS];

  const toggle = (kind: AutoTicketCallKind, checked: boolean) => {
    const next = checked ? [...selected, kind] : selected.filter((entry) => entry !== kind);
    onChange(AUTO_TICKET_CALL_KINDS.filter((entry) => next.includes(entry)));
  };

  return (
    <fieldset className="pt-2" disabled={disabled}>
      <legend className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t('integrations.telephony.autoTicketKinds.legend', { defaultValue: 'Which calls' })}
      </legend>
      <div className="mt-2 space-y-2">
        {AUTO_TICKET_CALL_KINDS.map((kind) => (
          <Checkbox
            key={kind}
            id={`${idPrefix}-auto-ticket-kind-${kind.replace(/_/g, '-')}`}
            label={t(`integrations.telephony.autoTicketKinds.${kind}`, { defaultValue: LABEL_DEFAULTS[kind] })}
            checked={selected.includes(kind)}
            disabled={disabled}
            onChange={(event) => toggle(kind, event.target.checked)}
          />
        ))}
      </div>
      {selected.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground" id={`${idPrefix}-auto-ticket-kind-none`}>
          {t('integrations.telephony.autoTicketKinds.none', {
            defaultValue: 'No call creates a ticket automatically while every box is clear.',
          })}
        </p>
      )}
    </fieldset>
  );
}

export default AutoTicketCallKinds;
