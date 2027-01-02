'use client';

import React, { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button, buttonVariants } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { copyTextToClipboard } from '@alga-psa/ui/lib/clipboard';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ServiceRequestPaymentLink } from '../../../lib/service-requests/providers/contracts';

export interface PaymentLinkActionsProps {
  paymentLink: ServiceRequestPaymentLink;
  /** Kebab-case prefix for interactive element IDs. */
  idPrefix?: string;
}

function isSafeHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export function PaymentLinkActions({
  paymentLink,
  idPrefix = 'service-request-payment-link',
}: PaymentLinkActionsProps) {
  const { t } = useTranslation('msp/service-requests');
  const { formatDate } = useFormatters();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    setCopyState('idle');
  }, [paymentLink.url]);

  const expiresAtDate = paymentLink.expiresAt ? new Date(paymentLink.expiresAt) : null;
  const formattedExpiry =
    expiresAtDate && !Number.isNaN(expiresAtDate.getTime())
      ? formatDate(expiresAtDate, { dateStyle: 'medium', timeStyle: 'short' })
      : null;

  const hasSafeUrl = isSafeHttpsUrl(paymentLink.url);

  const handleCopy = async () => {
    try {
      const copied = await copyTextToClipboard(paymentLink.url);
      setCopyState(copied ? 'copied' : 'failed');
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <div className="space-y-head">
      <p className="text-sm text-[rgb(var(--color-text-700))]">
        {formattedExpiry
          ? t('paymentLink.instructionsWithExpiry', {
              date: formattedExpiry,
              defaultValue: 'Send this link to the customer. It can be used until {{date}}.',
            })
          : t('paymentLink.instructions', {
              defaultValue: 'Send this link to the customer.',
            })}
      </p>
      <Input
        id={`${idPrefix}-url-input`}
        type="text"
        readOnly
        value={paymentLink.url}
        aria-label={t('paymentLink.urlLabel', { defaultValue: 'Payment link' })}
        onFocus={(event) => event.currentTarget.select()}
        className="font-code text-xs"
      />
      <div className="flex flex-wrap items-center gap-toolbar">
        <Button
          id={`${idPrefix}-copy-button`}
          type="button"
          variant="outline"
          size="sm"
          className="gap-toolbar"
          onClick={handleCopy}
        >
          {copyState === 'copied' ? (
            <Check className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Copy className="h-4 w-4" aria-hidden="true" />
          )}
          {t('paymentLink.copy', { defaultValue: 'Copy payment link' })}
        </Button>
        {hasSafeUrl && (
          <a
            id={`${idPrefix}-open-link`}
            href={paymentLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className={`${buttonVariants({ variant: 'outline', size: 'sm' })} gap-toolbar`}
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
            {t('paymentLink.open', { defaultValue: 'Open payment page' })}
          </a>
        )}
      </div>
      {copyState === 'copied' && (
        <p role="status" className="text-xs text-[rgb(var(--color-text-700))]">
          {t('paymentLink.copied', { defaultValue: 'Payment link copied.' })}
        </p>
      )}
      {copyState === 'failed' && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {t('paymentLink.copyFailed', {
              defaultValue: 'Could not copy the payment link. Select the link above and copy it manually.',
            })}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
