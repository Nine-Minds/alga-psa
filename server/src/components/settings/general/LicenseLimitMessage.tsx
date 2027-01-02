'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import type { UserSeatAvailability } from '@/lib/actions/licensingActions';

export const LICENSE_PURCHASE_PATH = '/msp/licenses/purchase';

type Translate = (key: string, options?: Record<string, unknown>) => string;

interface LicenseLimitMessageProps {
  message: string;
  /** From getUserSeatAvailabilityAction; without it the message is shown as it always was. */
  access: Pick<UserSeatAvailability, 'purchaseInApp' | 'canPurchaseLicenses'> | null;
  buttonId: string;
  /** msp/settings translator. */
  t: Translate;
  /** Same-tab navigation; omitted, the purchase page opens in a new tab so nothing typed here is lost. */
  onNavigate?: (path: string) => void;
}

/**
 * A seat-limit message with the way out the viewer can actually take: buy
 * licenses (hosted Enterprise, account management update), or ask an account
 * administrator. Community Edition and appliance installs keep the message alone.
 */
export function LicenseLimitMessage({ message, access, buttonId, t, onNavigate }: LicenseLimitMessageProps) {
  if (!access?.purchaseInApp) {
    return <span>{message}</span>;
  }
  if (!access.canPurchaseLicenses) {
    return (
      <span>
        {message}{' '}
        {t('users.license.askAdmin', { defaultValue: 'Ask an account administrator to add licenses.' })}
      </span>
    );
  }

  const openPurchase = () => {
    if (onNavigate) {
      onNavigate(LICENSE_PURCHASE_PATH);
    } else {
      window.open(LICENSE_PURCHASE_PATH, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <span className="flex flex-wrap items-center gap-x-toolbar gap-y-fact">
      <span>{message}</span>
      <Button id={buttonId} size="sm" variant="outline" onClick={openPurchase}>
        {t('users.license.addLicenses', { defaultValue: 'Add licenses' })}
      </Button>
      {!onNavigate && (
        <span className="text-xs text-muted-foreground">
          {t('users.license.opensInNewTab', {
            defaultValue: 'Opens in a new tab, so what you entered here stays as it is.',
          })}
        </span>
      )}
    </span>
  );
}
