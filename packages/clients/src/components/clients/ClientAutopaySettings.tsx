'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { toast } from 'react-hot-toast';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import type { AutopayOverview, AutopayOverviewResult } from '@alga-psa/types';
import { getClientAutopaySettings, setClientAutopay, startClientAutopaySetup } from '../../actions/clientBillingProfileActions';

// LEVERAGE: pattern autopay-default-method — keep stale enrollment ids out of the chargeable card picker.
const defaultChargeableMethod = (enrollmentMethodId: string | undefined, chargeableMethods: AutopayOverview['chargeableMethods']) =>
  chargeableMethods.find((method) => method.payment_method_id === enrollmentMethodId)?.payment_method_id
    ?? chargeableMethods[0]?.payment_method_id
    ?? '';

export function ClientAutopaySettings({ clientId, billingProfileId, profileName, initialOverview }: { clientId: string; billingProfileId: string; profileName: string; initialOverview?: AutopayOverviewResult }) {
  const { t } = useTranslation('msp/clients');
  const { formatDate } = useFormatters();
  const [overview, setOverview] = useState<AutopayOverview | null>(null);
  const [methodId, setMethodId] = useState('');
  const [attested, setAttested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [setupUrl, setSetupUrl] = useState<string | null>(null);

  const applyOverview = useCallback((result: AutopayOverviewResult) => {
    const value = result.enabled ? result : null;
    setOverview(value);
    setAttested(false);
    setMethodId(defaultChargeableMethod(value?.enrollment?.payment_method_id ?? undefined, value?.chargeableMethods ?? []));
  }, []);

  const loadError = t('clientAutopay.loadError', { defaultValue: 'Could not load auto-pay settings. Please try again.' });
  const reload = useCallback(async (isActive: () => boolean = () => true) => {
    try {
      const result = await getClientAutopaySettings(clientId, billingProfileId);
      if (!isActive()) return;
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result, loadError);
        return;
      }
      applyOverview(result);
    } catch (error) {
      if (isActive()) handleError(error, loadError);
    }
  }, [applyOverview, clientId, billingProfileId, loadError]);

  useEffect(() => {
    if (initialOverview !== undefined) {
      applyOverview(initialOverview);
      return;
    }
    let active = true;
    void reload(() => active);
    return () => { active = false; };
  }, [applyOverview, initialOverview, reload]);

  const changeEnrollment = async (enabled: boolean) => {
    setBusy(true);
    try {
      const result = await setClientAutopay({ clientId, billingProfileId, paymentMethodId: methodId, enabled, consentTextVersion: overview?.consentTextVersion ?? '1', clientAuthorized: enabled ? attested : undefined });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result);
        return;
      }
      toast.success(enabled ? t('clientAutopay.enabled', { defaultValue: 'Auto-pay enabled' }) : t('clientAutopay.disabled', { defaultValue: 'Auto-pay disabled' }));
      setAttested(false);
      await reload();
    } catch (error) {
      handleError(error, t('clientAutopay.updateError', { defaultValue: 'Could not update auto-pay settings. Please try again.' }));
    } finally {
      setBusy(false);
    }
  };

  const copySetupLink = async () => {
    setBusy(true);
    try {
      const result = await startClientAutopaySetup(clientId, billingProfileId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result);
        return;
      }
      if (!result?.url) throw new Error('Card setup did not return a URL');
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(result.url);
        toast.success(t('clientAutopay.linkCopied', { defaultValue: 'Card setup link copied' }));
      } catch {
        setSetupUrl(result.url);
      }
    } catch (error) {
      handleError(error, t('clientAutopay.setupLinkFailed', { defaultValue: 'Unable to create setup link' }));
    } finally {
      setBusy(false);
    }
  };

  if (!overview?.enabled) return null;
  const enrolled = overview.enrollment?.is_enabled === true;
  const selectedMethod = overview.chargeableMethods.find((method) => method.payment_method_id === methodId);
  const enrolledMethodId = enrolled ? overview.enrollment?.payment_method_id : undefined;
  // Re-enrolling on another card keeps auto-pay on; a pending retry charges the new card promptly.
  const canChangeCard = enrolled && overview.chargeableMethods.some((method) => method.payment_method_id !== enrolledMethodId);
  const cardLabel = t('clientBillingProfileSettings.cardType.card', { defaultValue: 'Card' });
  // Stored codes stay as they are; only the displayed label is translated.
  const authorizationSources: Record<string, string> = {
    client_portal: t('clientAutopay.source.clientPortal', { defaultValue: 'Client portal' }),
    msp: t('clientAutopay.source.msp', { defaultValue: 'MSP' }),
  };
  const attemptStatuses: Record<string, string> = {
    scheduled: t('clientAutopay.attemptStatus.scheduled', { defaultValue: 'Scheduled' }),
    processing: t('clientAutopay.attemptStatus.processing', { defaultValue: 'Processing' }),
    succeeded: t('clientAutopay.attemptStatus.succeeded', { defaultValue: 'Succeeded' }),
    returned: t('clientAutopay.attemptStatus.returned', { defaultValue: 'Bank debit returned' }),
    failed: t('clientAutopay.attemptStatus.failed', { defaultValue: 'Failed' }),
    requires_action: t('clientAutopay.attemptStatus.requiresAction', { defaultValue: 'Requires action' }),
    cancelled: t('clientAutopay.attemptStatus.cancelled', { defaultValue: 'Cancelled' }),
  };
  const cardStatuses: Record<string, string> = {
    active: t('clientAutopay.cardStatus.active', { defaultValue: 'Active' }),
  };
  const enrolledMethod = overview.methods.find(method => method.payment_method_id === enrolledMethodId);
  const methodLabel = (method: AutopayOverview['methods'][number]) => method.type === 'bank_account'
    ? `${method.bank_name ?? t('clientAutopay.bankAccount', { defaultValue: 'US bank account' })} •••• ${method.last4}`
    : `${method.brand ?? cardLabel} •••• ${method.last4}`;
  const authorizationSource = overview.enrollment?.authorization_source ?? '';
  const authorizedAt = overview.enrollment?.authorized_at;
  const cardAuthorization = <>
    <CustomSelect id={`msp-autopay-card-${billingProfileId}`} value={methodId} onValueChange={(value) => {
      setMethodId(value);
      setAttested(false);
    }} options={overview.chargeableMethods.map((method) => ({ value: method.payment_method_id, label: `${methodLabel(method)}${method.type === 'bank_account' ? '' : ` (${method.exp_month}/${method.exp_year})`} · ${cardStatuses[method.status] ?? method.status}` }))} />
    <p className="text-sm text-muted-foreground">{overview.consentText}</p>
    <Checkbox id={`msp-autopay-attestation-${billingProfileId}`} checked={attested} onChange={(event) => setAttested((event.target as HTMLInputElement).checked)} label={t('clientAutopay.attestation', { defaultValue: 'Client has authorized recurring charges' })} />
  </>;

  return <><Card className="mt-block border-border">
    <CardHeader><CardTitle className="text-base">{t('clientAutopay.title', { profile: profileName, defaultValue: 'Auto-pay · {{profile}}' })}</CardTitle></CardHeader>
    <CardContent className="space-y-field">
      {enrolled ? <>
        {enrolledMethod?.status === 'requires_update'
          ? <Alert variant="warning"><AlertDescription>{enrolledMethod.type === 'bank_account'
              ? t('clientAutopay.notCollecting', { method: methodLabel(enrolledMethod), defaultValue: 'Auto-pay is not collecting: {{method}} needs new authorization. The client must add it again in the client portal and choose it for auto-pay.' })
              : t('clientAutopay.notCollectingCard', { method: methodLabel(enrolledMethod), defaultValue: "Auto-pay is not collecting: {{method}} can't be charged. The client must add this card again or use another one in the client portal, then choose it for auto-pay." })}</AlertDescription></Alert>
          : <p className="text-sm">{t('clientAutopay.active', { defaultValue: 'Enabled' })}: {enrolledMethod ? methodLabel(enrolledMethod) : cardLabel}</p>}
        <p className="text-xs text-muted-foreground">{t('clientAutopay.authorization', { source: authorizationSources[authorizationSource] ?? authorizationSource, user: overview.enrollment?.authorized_by_display_name ?? t('clientAutopay.unknownUser', { defaultValue: 'Unknown user' }), date: authorizedAt ? formatDate(authorizedAt, { dateStyle: 'medium', timeStyle: 'short' }) : '', defaultValue: 'Authorized by {{user}} on {{date}} ({{source}})' })}</p>
        {canChangeCard && cardAuthorization}
        <div className="flex flex-wrap gap-toolbar">
          {canChangeCard && <Button id={`msp-change-autopay-card-${billingProfileId}`} disabled={busy || !selectedMethod || methodId === enrolledMethodId || !attested} onClick={() => void changeEnrollment(true)}>{selectedMethod?.type === 'bank_account' ? t('clientAutopay.changeBankAccount', { defaultValue: 'Use this bank account for auto-pay' }) : t('clientAutopay.changeCard', { defaultValue: 'Use this card for auto-pay' })}</Button>}
          <Button id={`msp-disable-autopay-${billingProfileId}`} variant="outline" disabled={busy} onClick={() => void changeEnrollment(false)}>{t('clientAutopay.disable', { defaultValue: 'Disable auto-pay' })}</Button>
        </div>
      </> : <>
        <Button id={`msp-copy-card-setup-${billingProfileId}`} variant="outline" disabled={busy} onClick={() => void copySetupLink()}>{t('clientAutopay.copySetupLink', { defaultValue: 'Copy setup link' })}</Button>
        {overview.chargeableMethods.length > 0 && <>
          {cardAuthorization}
          <Button id={`msp-enable-autopay-${billingProfileId}`} disabled={busy || !selectedMethod || !attested} onClick={() => void changeEnrollment(true)}>{t('clientAutopay.enable', { defaultValue: 'Enable auto-pay' })}</Button>
        </>}
      </>}
      <div className="space-y-fact">
        <p className="text-sm font-medium">{t('clientAutopay.recentAttempts', { defaultValue: 'Recent attempts' })}</p>
        {overview.attempts.length === 0 ? <p className="text-sm text-muted-foreground">{t('clientAutopay.noAttempts', { defaultValue: 'No attempts yet' })}</p> : overview.attempts.map((attempt) => <p key={attempt.attempt_id} className="text-xs text-muted-foreground">{formatDate(attempt.scheduled_for)} · {attemptStatuses[attempt.status] ?? attempt.status}{attempt.failure_code ? ` · ${attempt.failure_code}` : ''}{attempt.failure_message ? `: ${attempt.failure_message}` : ''}{attempt.ach_notice_review && <> · {t('clientAutopay.noticeReview', { defaultValue: 'Verify the email delivery in your provider log before resending' })}</>}</p>)}
      </div>
    </CardContent>
  </Card><Dialog isOpen={!!setupUrl} onClose={() => setSetupUrl(null)} title={t('clientAutopay.setupLinkTitle', { defaultValue: 'Card setup link' })} className="max-w-lg"><DialogContent><p className="mb-block text-sm text-muted-foreground">{t('clientAutopay.setupLinkFallback', { defaultValue: 'Copy this link to share it with your client.' })}</p><Input id={`msp-card-setup-link-${billingProfileId}`} readOnly value={setupUrl ?? ''} onFocus={(event) => event.currentTarget.select()} /></DialogContent></Dialog></>;
}
