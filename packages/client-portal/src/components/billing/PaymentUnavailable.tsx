'use client';

import { useCallback, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ArrowLeft, Loader2, RefreshCw, XCircle } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import {
  getClientPortalInvoicePaymentLink,
  type ClientPaymentErrorCode,
} from '@alga-psa/client-portal/actions/clientPaymentActions';

interface PaymentUnavailableProps {
  code: ClientPaymentErrorCode;
  invoiceId: string;
  retryable: boolean;
  stripePermission?: { permissionId: 'checkout_session_write' | 'customer_write'; capability: 'core-payments' };
}

function billingBackUrl(invoiceId: string): string {
  const params = new URLSearchParams({ tab: 'invoices', invoiceId });
  return `/client-portal/billing?${params.toString()}`;
}

function reasonKey(code: ClientPaymentErrorCode): string {
  switch (code) {
    case 'payment_not_configured':
      return 'paymentUnavailable.notConfigured';
    case 'payment_link_creation_failed':
      return 'paymentUnavailable.creationFailed';
    case 'stripe_permission_denied':
      return 'paymentUnavailable.permissionDenied';
    case 'already_paid':
      return 'paymentUnavailable.alreadyPaid';
    case 'invoice_unavailable':
      return 'paymentUnavailable.invoiceUnavailable';
    case 'access_denied':
      return 'paymentUnavailable.accessDenied';
    case 'offline_payment_method':
      return 'paymentUnavailable.offlinePaymentMethod';
    case 'algapay_provisioning_pending':
      return 'paymentUnavailable.provisioningPending';
    default:
      return 'paymentUnavailable.generic';
  }
}

/**
 * Failure state shown on the portal Pay page when a payment link cannot be
 * created or online payment is not configured. Explains the failure, offers
 * a retry for creation failures, and links back to the invoices tab.
 */
export function PaymentUnavailable({ code, invoiceId, retryable, stripePermission }: PaymentUnavailableProps) {
  const { t } = useTranslation('features/billing');
  const [retrying, setRetrying] = useState(false);
  const [retryMessage, setRetryMessage] = useState('');

  const handleTryAgain = useCallback(async () => {
    setRetrying(true);
    setRetryMessage('');
    try {
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      if (result.success && result.data?.paymentUrl) {
        window.location.href = result.data.paymentUrl;
        return;
      }
      if (result.error?.code === 'already_paid') {
        window.location.replace(billingBackUrl(invoiceId));
        return;
      }
      setRetryMessage(t('paymentUnavailable.retryFailed', { defaultValue: 'We still could not start the payment. Please try again in a moment.' }));
    } catch {
      setRetryMessage(t('paymentUnavailable.retryFailed', { defaultValue: 'We still could not start the payment. Please try again in a moment.' }));
    } finally {
      setRetrying(false);
    }
  }, [invoiceId, t]);

  return (
    <div className="max-w-lg mx-auto">
      <Card>
        <CardContent className="p-empty text-center">
          <div className="flex justify-center mb-head">
            <div className="h-16 w-16 rounded-full bg-destructive/10 flex items-center justify-center">
              <XCircle className="h-8 w-8 text-destructive" />
            </div>
          </div>
          <h1 className="text-2xl font-semibold text-gray-900 mb-title">
            {t('paymentUnavailable.title', { defaultValue: 'Payment unavailable' })}
          </h1>
          <p className="text-gray-600 mb-block">
            {t(reasonKey(code), {
              defaultValue:
                code === 'algapay_provisioning_pending'
                  ? 'Your payment link is still being prepared. Please try again in a moment.'
                  : 'Online payment could not be started.',
            })}
          </p>
          {stripePermission ? (
            <Alert variant="warning" showIcon={false} className="mb-block text-left">
              <AlertDescription className="space-y-title">
              <p>{t('paymentUnavailable.contactAdministrator', { defaultValue: 'Please contact your tenant administrator to enable online payment.' })}</p>
              <p>{t('paymentUnavailable.administratorDetail', { defaultValue: 'Administrator detail: grant Stripe permission {{permissionId}} for {{capability}} (invoice checkout).', permissionId: stripePermission.permissionId, capability: stripePermission.capability })}</p>
              </AlertDescription>
            </Alert>
          ) : null}
          {retryMessage ? <p className="text-sm text-gray-500 mb-block">{retryMessage}</p> : null}

          <div className="mt-block flex flex-col gap-toolbar">
            {retryable && (
              <Button id="try-again-button" variant="default" onClick={handleTryAgain} disabled={retrying}>
                <RefreshCw className="h-4 w-4 mr-toolbar" />
                {t('paymentUnavailable.tryAgain', { defaultValue: 'Try again' })}
              </Button>
            )}
            <Button id="back-to-billing-button" variant="soft" asChild>
              <Link href={billingBackUrl(invoiceId)} id="back-to-billing-link">
                <ArrowLeft className="h-4 w-4 mr-toolbar" />
                {t('paymentUnavailable.backToBilling', { defaultValue: 'Back to billing' })}
              </Link>
            </Button>
          </div>
        </CardContent>
      </Card>
      {retrying ? (
        <div className="flex items-center justify-center mt-block">
          <Loader2 className="h-5 w-5 animate-spin text-gray-400" />
        </div>
      ) : null}
    </div>
  );
}
