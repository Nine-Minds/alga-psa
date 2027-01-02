'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useSearchParams } from 'next/navigation';
import type { AutopayOverview } from '@alga-psa/types';
import { actionError, getErrorMessage, handleError, isActionMessageError, isActionPermissionError, UserFacingError, userFacingErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import type { PaymentMethod } from '../../actions/account';
import { getPortalBillingProfiles } from '../../actions/client-portal-actions/client-billing-segments';
import { disableClientPortalAutopay, enrollClientPortalAutopay, getClientPortalAutopayProfile, getPaymentMethods, removePaymentMethod, setDefaultPaymentMethod, startClientPortalCardSetup } from '../../actions';
import AlgaPayPaymentMethodsPanel, {
  type AlgaPayPaymentMethodsPanelAvailability,
} from './AlgaPayPaymentMethodsPanel';

type Profile = { billingProfileId: string; name: string; isDefault: boolean };
const isPaymentActionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);
// LEVERAGE: pattern autopay-default-method — keep stale enrollment ids out of the chargeable card picker.
const defaultChargeableMethod = (enrollmentMethodId: string | undefined, chargeableMethods: AutopayOverview['chargeableMethods']) =>
  chargeableMethods.find(method => method.payment_method_id === enrollmentMethodId)?.payment_method_id
    ?? chargeableMethods[0]?.payment_method_id
    ?? '';

export default function PaymentMethodsTab() {
  const { t } = useTranslation('client-portal');
  const { enabled: algaPayEnabled } = useFeatureFlag('alga-pay', { defaultValue: false });
  const search = useSearchParams();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [overviews, setOverviews] = useState<Record<string, AutopayOverview>>({});
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [consented, setConsented] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [algaPayState, setAlgaPayState] = useState<AlgaPayPaymentMethodsPanelAvailability>({
    resolved: false,
    available: false,
    coveredProfileIds: [],
  });
  const handleAlgaPayAvailability = useCallback(
    (next: AlgaPayPaymentMethodsPanelAvailability) => {
      setAlgaPayState(next);
    },
    [],
  );
  const savedMethodsLoadError = t('errors.account.savedPaymentMethodsLoadFailed', {
    defaultValue: 'Could not load saved payment methods. Please try again.',
  });
  const autopayProfileLoadError = t('errors.account.autopayProfileLoadFailed', {
    defaultValue: 'Could not load auto-pay settings for a billing profile. Please try again.',
  });
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [profileResult, methodResult] = await Promise.allSettled([getPortalBillingProfiles(), getPaymentMethods()]);
      if (methodResult.status === 'rejected') {
        handleError(actionError(savedMethodsLoadError));
        setMethods([]);
      } else if (isPaymentActionError(methodResult.value)) {
        handleError(methodResult.value);
        setMethods([]);
      } else {
        setMethods(methodResult.value);
      }

      if (profileResult.status === 'rejected') throw profileResult.reason;
      if (isPaymentActionError(profileResult.value)) throw new UserFacingError(getErrorMessage(profileResult.value));

      const list = profileResult.value;
      const values = await Promise.allSettled(list.map(profile => getClientPortalAutopayProfile(profile.billingProfileId)));
      const mapped: Record<string, AutopayOverview> = {};
      const loadedProfiles = list.filter((profile, index) => {
        const result = values[index];
        if (result.status === 'rejected') {
          handleError(actionError(autopayProfileLoadError));
          return false;
        }
        if (isPaymentActionError(result.value)) {
          handleError(result.value);
          return false;
        }
        if (result.value?.enabled) mapped[profile.billingProfileId] = result.value;
        return true;
      });
      setProfiles(loadedProfiles);
      setOverviews(mapped);
      setConsented({});
      setSelected(Object.fromEntries(Object.entries(mapped).map(([id, info]) => [id, defaultChargeableMethod(info.enrollment?.payment_method_id ?? undefined, info.chargeableMethods)])));
    } finally {
      setLoading(false);
    }
  }, [savedMethodsLoadError, autopayProfileLoadError]);
  useEffect(() => { void load().catch(e => setMessage(userFacingErrorMessage(e, text('loadError', 'Failed to load billing data')))); }, [load]);
  useEffect(() => {
    const result = search.get('cardSetup');
    const bankSetup = search.get('bankSetup');
    if (bankSetup) {
      setMessage(bankSetup === 'pending'
        ? t('account.billing.bankSetup.pending', { defaultValue: 'Check your email from Stripe to finish verifying your bank account.' })
        : bankSetup === 'verified' ? t('account.billing.bankSetup.verified', { defaultValue: 'Bank account verified and saved.' })
          : t('account.billing.bankSetup.unavailable', { defaultValue: 'Your bank account is unavailable for auto-pay. Verify or add a bank account again.' }));
      return;
    }
    if (!result) return;
    setMessage(result === 'success' ? t('account.billing.cardSetup.success', { defaultValue: 'Card saved securely.' }) : t('account.billing.cardSetup.error', { defaultValue: 'We could not save the card. Please try again.' }));
    void load().catch(e => setMessage(userFacingErrorMessage(e, text('loadError', 'Failed to load billing data'))));
  }, [search, load, t]);
  const addCard = async (profileId: string, bankAccount = false) => {
    setMessage('');
    setBusy(true); try { const result = await (bankAccount ? startClientPortalCardSetup(profileId, true) : startClientPortalCardSetup(profileId)); if (isPaymentActionError(result)) throw new UserFacingError(getErrorMessage(result)); window.location.assign(result.url); } catch (e) { setMessage(userFacingErrorMessage(e, text('addPaymentError', 'Failed to add payment method'))); } finally { setBusy(false); }
  };
  const updateMethod = async (methodId: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await action();
      if (isPaymentActionError(result)) throw new UserFacingError(getErrorMessage(result));
      if (result && typeof result === 'object' && 'success' in result && result.success === false) throw new UserFacingError(text('methodUpdateError', 'Could not update this payment method. Please try again.'));
      await load();
    } catch (error) {
      setMessage(userFacingErrorMessage(error, text('methodUpdateError', 'Could not update this payment method. Please try again.')));
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (profileId: string, enabled: boolean) => {
    const info = overviews[profileId]; setBusy(true);
    setMessage('');
    try {
      const result = enabled ? await enrollClientPortalAutopay(profileId, selected[profileId] ?? '', info.consentTextVersion) : await disableClientPortalAutopay(profileId);
      if (isPaymentActionError(result)) throw new UserFacingError(getErrorMessage(result));
      setConsented(s => ({ ...s, [profileId]: false }));
      await load();
    } catch (e) { setMessage(userFacingErrorMessage(e, text('autopay.updateError', 'Could not update auto-pay. Please try again.'))); } finally { setBusy(false); }
  };
  const text = (key: string, fallback: string) => t(`account.billing.${key}`, { defaultValue: fallback });
  if (loading) return <p className="text-sm text-muted-foreground">{text('autopay.loading', 'Loading payment methods…')}</p>;
  return <div className="space-y-block">{message && <p role="status" className="text-sm text-[rgb(var(--color-text-700))]">{message}</p>}
    {algaPayEnabled && <AlgaPayPaymentMethodsPanel onAvailabilityChange={handleAlgaPayAvailability} />}
    {profiles.map(profile => {
      const info = overviews[profile.billingProfileId];
      const coveredByAlgaPay =
        algaPayEnabled &&
        (!algaPayState.resolved ||
          (algaPayState.available && algaPayState.coveredProfileIds.includes(profile.billingProfileId)));
      if (!info) {
        if (coveredByAlgaPay) return null;
        return <Card key={profile.billingProfileId} className="p-card"><p className="text-sm text-muted-foreground">{text('autopay.profileUnavailable', 'Payment method and auto-pay settings are unavailable for this billing profile.')}</p></Card>;
      }
      const enrolled = info.enrollment?.is_enabled === true;
      const enrolledMethodId = enrolled ? info.enrollment?.payment_method_id : undefined;
      const selectedChargeable = info.chargeableMethods.some(method => method.payment_method_id === selected[profile.billingProfileId]);
      // Switching cards keeps auto-pay on; a pending retry charges the new card promptly.
      const canChangeCard = enrolled && info.chargeableMethods.some(method => method.payment_method_id !== enrolledMethodId);
      const bankLabel = (method: AutopayOverview['methods'][number]) => `${method.bank_name ?? text('bankAccount', 'US bank account')} •••• ${method.last4}`;
      const enrolledMethod = info.methods.find(method => method.payment_method_id === enrolledMethodId);
      const methodLabel = (method: AutopayOverview['methods'][number]) => method.type === 'bank_account'
        ? bankLabel(method)
        : `${method.brand ?? text('autopay.cardFallback', 'Card')} •••• ${method.last4}`;
      const selectedBank = info.chargeableMethods.some(method => method.type === 'bank_account' && method.payment_method_id === selected[profile.billingProfileId]);
      const cardAuthorization = <><CustomSelect id={`portal-autopay-card-${profile.billingProfileId}`} value={selected[profile.billingProfileId] ?? ''} onValueChange={v => {
        setSelected(s => ({ ...s, [profile.billingProfileId]: v }));
        setConsented(s => ({ ...s, [profile.billingProfileId]: false }));
      }} options={info.chargeableMethods.map(m => ({ value: m.payment_method_id, label: m.type === 'bank_account' ? methodLabel(m) : `${methodLabel(m)} (${m.exp_month}/${m.exp_year})` }))} /><p className="text-sm">{info.consentText}</p><Checkbox id={`portal-autopay-consent-${profile.billingProfileId}`} checked={consented[profile.billingProfileId] ?? false} onChange={e => setConsented(s => ({...s, [profile.billingProfileId]: (e.target as HTMLInputElement).checked}))} label={selectedBank ? text('autopay.bankConsent', 'I authorize recurring bank debits for finalized invoices.') : text('autopay.consent', 'I authorize recurring charges to this card for finalized invoices.')} /></>;
      return <Card key={profile.billingProfileId} className="p-card space-y-field">
        <h3 className="font-medium">{text('autopay.title', 'Payment methods & auto-pay')} · {profile.name}</h3>
        {methods.filter(m => m.billingProfileId === profile.billingProfileId).map(method => {
          const details = info.methods.find(saved => saved.payment_method_id === method.id);
          const bank = details?.type === 'bank_account' ? details : null;
          const stopped = details?.status === 'requires_update';
          const stoppedCard = stopped && !bank;
          const status = bank?.bank_verification_status === 'pending' ? text('bankVerification.pending', 'Verification pending')
            : bank?.bank_verification_status === 'expired' ? text('bankVerification.expired', 'Verification expired')
              : bank?.status === 'requires_update' ? text('bankVerification.update', 'Update or renew authorization')
                : bank && !info.bankSetupAvailable ? text('bankVerification.usdOnly', 'Auto-pay requires USD billing') : '';
          const canDefault = bank
            ? info.chargeableMethods.some(saved => saved.payment_method_id === method.id)
            : !stopped;
          return <div key={method.id} className="flex items-center justify-between text-sm">
            <div>
              <span>{bank ? bankLabel(bank) : method.type === 'credit_card' ? `${method.last4} (${method.expMonth}/${method.expYear})` : method.last4}
                {status && ` · ${status}`}{method.isDefault && !stopped && ` · ${text('labels.defaultTag', '(Default)')}`}</span>
              {stoppedCard && <p className="flex items-center gap-toolbar text-warning"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{text('cardStopped', "Can't be charged. Add this card again or use another one.")}</p>}
            </div>
            <div className="flex gap-toolbar">{!method.isDefault && canDefault && <Button id={`portal-default-card-${method.id}`} variant="outline" size="sm" disabled={busy} onClick={() => void updateMethod(method.id, () => setDefaultPaymentMethod(method.id))}>{text('actions.setDefault', 'Set default')}</Button>}<Button id={`portal-remove-card-${method.id}`} variant="ghost" size="sm" disabled={busy} onClick={() => void updateMethod(method.id, () => removePaymentMethod(method.id))}>{text('actions.remove', 'Remove')}</Button></div>
          </div>;
        })}
        <CreateButton id={`portal-add-card-${profile.billingProfileId}`} variant="outline" disabled={busy} onClick={() => void addCard(profile.billingProfileId)} label={text('actions.addPaymentMethod', 'Add payment method')} />
        {info.bankSetupAvailable && <CreateButton id={`portal-add-bank-${profile.billingProfileId}`} variant="outline" disabled={busy} onClick={() => void addCard(profile.billingProfileId, true)} label={text('actions.addBankAccount', 'Add US bank account')} />}
        {enrolled ? <>{enrolledMethod?.status === 'requires_update'
          ? <Alert variant="warning"><AlertDescription>{enrolledMethod.type === 'bank_account'
              ? t('account.billing.autopay.notCollecting', { method: methodLabel(enrolledMethod), defaultValue: 'Auto-pay is not collecting: {{method}} needs new authorization. Add it again, then choose it for auto-pay.' })
              : t('account.billing.autopay.notCollectingCard', { method: methodLabel(enrolledMethod), defaultValue: "Auto-pay is not collecting: {{method}} can't be charged. Add this card again or use another one, then choose it for auto-pay." })}</AlertDescription></Alert>
          : <p className="text-sm">{text('autopay.enrolled', 'Auto-pay is enabled.')}</p>}{canChangeCard && <>{cardAuthorization}<Button id={`portal-change-autopay-card-${profile.billingProfileId}`} disabled={busy || !selectedChargeable || selected[profile.billingProfileId] === enrolledMethodId || !consented[profile.billingProfileId]} onClick={() => void toggle(profile.billingProfileId, true)}>{selectedBank ? text('autopay.changeBankAccount', 'Use this bank account for auto-pay') : text('autopay.changeCard', 'Use this card for auto-pay')}</Button></>}<Button id={`portal-disable-autopay-${profile.billingProfileId}`} variant="outline" disabled={busy} onClick={() => void toggle(profile.billingProfileId, false)}>{text('autopay.disable', 'Turn off auto-pay')}</Button></> : <>
          {info.chargeableMethods.length > 0 && <>{cardAuthorization}<Button id={`portal-enable-autopay-${profile.billingProfileId}`} disabled={busy || !selectedChargeable || !consented[profile.billingProfileId]} onClick={() => void toggle(profile.billingProfileId, true)}>{text('autopay.enable', 'Enable auto-pay')}</Button></>}
          {info.chargeableMethods.length === 0 && <p className="text-sm">{info.bankSetupAvailable ? text('autopay.noPaymentMethods', 'Add an eligible payment method to enable auto-pay.') : text('autopay.noCards', 'Add a card to enable auto-pay.')}</p>}
        </>}
      </Card>;
    })}</div>;
}
