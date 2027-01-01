'use client';

import React from 'react';
import toast from 'react-hot-toast';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { VENDOR_SUPPORT_FALLBACK_URL } from 'server/src/components/layout/VendorSupportDialog';
import { BILLING_CUSTOMER_UNVERIFIED_KEY } from '../../lib/billingErrorCodes';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * What a user sees when billing refuses because the workspace's Stripe customer
 * could not be verified: retrying will not help, and how to reach support.
 * `t` must be bound to the msp/licensing namespace.
 */
export function BillingCustomerUnverifiedMessage({ t, linkId }: { t: Translate; linkId?: string }) {
  return (
    <span>
      {t(BILLING_CUSTOMER_UNVERIFIED_KEY, {
        defaultValue:
          'We could not verify the billing account for this workspace, so billing changes are paused. Trying again will not help: our support team needs to verify and link the account.',
      })}{' '}
      <a
        id={linkId ?? 'billing-customer-unverified-support-link'}
        href={VENDOR_SUPPORT_FALLBACK_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="underline font-medium"
      >
        {t('billingErrors.contactSupport', { defaultValue: 'Contact Nine Minds support' })}
      </a>
    </span>
  );
}

export function toastBillingCustomerUnverified(t: Translate): void {
  toast.error(<BillingCustomerUnverifiedMessage t={t} linkId="billing-customer-unverified-toast-link" />, {
    id: 'billing-customer-unverified',
    duration: 15000,
  });
}

export default function BillingCustomerUnverifiedNotice({ className }: { className?: string }) {
  const { t } = useTranslation('msp/licensing');
  return (
    <Alert id="billing-customer-unverified-notice" variant="destructive" className={className}>
      <AlertDescription>
        <BillingCustomerUnverifiedMessage t={t} />
      </AlertDescription>
    </Alert>
  );
}
