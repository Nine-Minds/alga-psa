'use client';

import React from 'react';
import { CreditCard, FileText, Lock, ShieldCheck, ArrowUpRight } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface AlgaPayOnboardingReviewCardProps {
  busy: boolean;
  isReconnect?: boolean;
  onStartOnboarding: () => void;
}

export function AlgaPayOnboardingReviewCard({
  busy,
  isReconnect = false,
  onStartOnboarding,
}: AlgaPayOnboardingReviewCardProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');

  return (
    <Card id="algapay-onboarding-review-card">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-toolbar">
          <div className="min-w-0 space-y-title">
            <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))]">
              <CreditCard className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
              <span>
                {isReconnect
                  ? t('payments.onboarding.reconnectTitle', { defaultValue: 'Connect AlgaPay' })
                  : t('payments.onboarding.title', { defaultValue: 'Connect AlgaPay' })}
              </span>
            </CardTitle>
            <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
              {t('payments.onboarding.subtitle', {
                defaultValue:
                  'Review scope, data sharing, and payment methods before starting hosted onboarding with AlgaPay.',
              })}
            </CardDescription>
          </div>
          <Button
            id={isReconnect ? 'algapay-reconnect-btn' : 'algapay-start-onboarding-btn'}
            onClick={onStartOnboarding}
            disabled={busy}
            size="sm"
          >
            <span>
              {busy
                ? t('payments.actions.starting', { defaultValue: 'Starting onboarding...' })
                : isReconnect
                  ? t('payments.actions.connectAlgaPay', { defaultValue: 'Connect AlgaPay' })
                  : t('payments.actions.startOnboarding', { defaultValue: 'Start hosted onboarding' })}
            </span>
            <ArrowUpRight className="ml-1.5 h-3.5 w-3.5" />
          </Button>
        </div>
      </CardHeader>

      <CardContent className="pt-0">
        <div className="grid grid-cols-1 gap-block md:grid-cols-3">
          <div
            id="algapay-review-terms"
            className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-fact min-w-0"
          >
            <div className="flex items-center gap-toolbar">
              <ShieldCheck className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
              <h4 className="text-sm font-semibold text-[rgb(var(--color-text-800))] truncate">
                {t('payments.onboarding.terms.title', { defaultValue: 'Terms and scope' })}
              </h4>
            </div>
            <p className="text-xs leading-relaxed text-[rgb(var(--color-text-500))]">
              {t('payments.onboarding.terms.body', {
                defaultValue:
                  'AlgaPay handles post-invoice payment collection while AlgaPSA remains the sole invoice author. No processor keys or public appliance URL are required. Enrollment is opt-in with no retroactive invoice publication.',
              })}
            </p>
          </div>

          <div
            id="algapay-review-data-sharing"
            className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-fact min-w-0"
          >
            <div className="flex items-center gap-toolbar">
              <Lock className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
              <h4 className="text-sm font-semibold text-[rgb(var(--color-text-800))] truncate">
                {t('payments.onboarding.dataSharing.title', { defaultValue: 'Data sharing' })}
              </h4>
            </div>
            <p className="text-xs leading-relaxed text-[rgb(var(--color-text-500))]">
              {t('payments.onboarding.dataSharing.body', {
                defaultValue:
                  'Only the minimum invoice summary is shared by default. Contact details and invoice descriptions are configured separately, PDF transfer requires explicit opt-in, and structured line items are never shared.',
              })}
            </p>
          </div>

          <div
            id="algapay-review-methods"
            className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-fact min-w-0"
          >
            <div className="flex items-center gap-toolbar">
              <FileText className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
              <h4 className="text-sm font-semibold text-[rgb(var(--color-text-800))] truncate">
                {t('payments.onboarding.methods.title', { defaultValue: 'Payment methods and fees' })}
              </h4>
            </div>
            <p className="text-xs leading-relaxed text-[rgb(var(--color-text-500))]">
              {t('payments.onboarding.methods.body', {
                defaultValue:
                  'Supports online ACH debit and card collection. Merchant-specific processing rates and supported currencies are loaded from AlgaPay once your connection is approved.',
              })}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
