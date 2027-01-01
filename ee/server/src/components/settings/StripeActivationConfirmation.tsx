'use client';

import React, { useCallback, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Code } from '@alga-psa/ui/components/Code';
import type { StripeActivationReport } from '../../lib/actions/payment-actions';

/**
 * State for the confirm-to-activate step. The server decides whether a key needs
 * confirmation; this only keeps what it returned and the administrator's tick.
 */
export function useStripeActivationConfirmation() {
  const [activation, setActivation] = useState<StripeActivationReport | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const reset = useCallback(() => { setActivation(null); setConfirmed(false); }, []);
  const acceptResult = useCallback((result: { data?: { activation?: StripeActivationReport } }) => {
    const next = result.data?.activation;
    setConfirmed(false);
    setActivation(next?.status === 'confirm' ? next : null);
    return next?.status === 'confirm';
  }, []);
  const pending = activation?.requiresConfirmation.length ? activation : null;
  return { activation: pending, confirmed, setConfirmed, reset, acceptResult, submitBlocked: Boolean(pending) && !confirmed };
}

export function StripeActivationConfirmation({ id, activation, confirmed, onConfirmedChange }: {
  id: string;
  activation: StripeActivationReport;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
}) {
  const { t } = useTranslation('msp/integrations');
  return (
    <Alert variant="warning" showIcon={false} id={id}>
      <AlertDescription>
        <div className="space-y-field">
          <p className="font-medium">{t('integrations.stripe.activation.heading', { defaultValue: 'Some write permissions are not verified' })}</p>
          <p className="text-sm">{t('integrations.stripe.activation.intro', { defaultValue: 'Stripe cannot check these write permissions without changing your Stripe data, so they are listed as not verified. A payment that needs one of them fails if the key does not include it.' })}</p>
          <ul className="list-disc list-inside text-sm">
            {activation.requiresConfirmation.map((finding) => (
              <li key={finding.permissionId}><Code>{finding.permissionId}</Code> ({finding.capabilities.join(', ')})</li>
            ))}
          </ul>
          {activation.replacing ? (
            <p className="text-sm" id={`${id}-recovery`}>
              {t('integrations.stripe.activation.replaceWarning', { defaultValue: 'If the new key lacks these permissions, online payments may fail. AlgaPSA does not keep the previous key after the replacement, so keep a copy of it. To go back, open “Update API keys” and enter the previous secret key and its publishable key.' })}
            </p>
          ) : null}
          <Checkbox
            id={`${id}-confirm`}
            checked={confirmed}
            onChange={(event) => onConfirmedChange(event.target.checked)}
            label={activation.replacing
              ? t('integrations.stripe.activation.confirmReplace', { defaultValue: 'I understand these permissions are not verified and want to replace the current key with this one.' })
              : t('integrations.stripe.activation.confirmActivate', { defaultValue: 'I understand these permissions are not verified and want to activate this key.' })}
          />
        </div>
      </AlertDescription>
    </Alert>
  );
}
