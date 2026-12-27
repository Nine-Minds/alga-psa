'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useSearchParams } from 'next/navigation';
import { getErrorMessage, isActionMessageError, isActionPermissionError, UserFacingError, userFacingErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { getPortalBillingProfiles } from '../../actions/client-portal-actions/client-billing-segments';
import { disableClientPortalAutopay, enrollClientPortalAutopay, getClientPortalAutopayProfile, getPaymentMethods, removePaymentMethod, setDefaultPaymentMethod, startClientPortalCardSetup } from '../../actions';
import AlgaPayPaymentMethodsPanel, {
  type AlgaPayPaymentMethodsPanelAvailability,
} from './AlgaPayPaymentMethodsPanel';

type Profile = { billingProfileId: string; name: string; isDefault: boolean };
type Overview = { enabled: boolean; consentText: string; consentTextVersion: string; enrollment: null | { is_enabled: boolean; payment_method_id: string; authorized_at: string }; methods: Array<{ payment_method_id: string; brand: string | null; last4: string; exp_month: string; exp_year: string; status: string }>; chargeableMethods: Array<{ payment_method_id: string; brand: string | null; last4: string; exp_month: string; exp_year: string; status: string }> };
const actionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);
// LEVERAGE: pattern autopay-default-method — keep stale enrollment ids out of the chargeable card picker.
const defaultChargeableMethod = (enrollmentMethodId: string | undefined, chargeableMethods: Overview['chargeableMethods']) =>
  chargeableMethods.find(method => method.payment_method_id === enrollmentMethodId)?.payment_method_id
    ?? chargeableMethods[0]?.payment_method_id
    ?? '';

export default function PaymentMethodsTab() {
  const { t } = useTranslation('client-portal');
  const { enabled: algaPayEnabled } = useFeatureFlag('alga-pay', { defaultValue: false });
  const search = useSearchParams();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [overviews, setOverviews] = useState<Record<string, Overview>>({});
  const [methods, setMethods] = useState<any[]>([]);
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
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [profileResult, methodResult] = await Promise.all([getPortalBillingProfiles(), getPaymentMethods()]);
      // LEVERAGE: pattern throw-action-error — bail out of a try block with the returned action error's user-safe text.
      if (actionError(profileResult)) throw new UserFacingError(getErrorMessage(profileResult));
      if (actionError(methodResult)) throw new UserFacingError(getErrorMessage(methodResult));
      const list = profileResult as Profile[];
      setProfiles(list); setMethods(methodResult as any[]);
      const values = await Promise.all(list.map(async p => [p.billingProfileId, await getClientPortalAutopayProfile(p.billingProfileId)] as const));
      const mapped: Record<string, Overview> = {};
      for (const [id, value] of values) if (!actionError(value) && value) mapped[id] = value as Overview;
      setOverviews(mapped);
      setSelected(Object.fromEntries(Object.entries(mapped).map(([id, info]) => [id, defaultChargeableMethod(info.enrollment?.payment_method_id, info.chargeableMethods)])));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load().catch(e => setMessage(userFacingErrorMessage(e, text('loadError', 'Failed to load billing data')))); }, [load]);
  useEffect(() => {
    const result = search.get('cardSetup');
    if (!result) return;
    setMessage(result === 'success' ? t('account.billing.cardSetup.success', { defaultValue: 'Card saved securely.' }) : t('account.billing.cardSetup.error', { defaultValue: 'We could not save the card. Please try again.' }));
    void load().catch(e => setMessage(userFacingErrorMessage(e, text('loadError', 'Failed to load billing data'))));
  }, [search, load, t]);
  const addCard = async (profileId: string) => {
    setMessage('');
    setBusy(true); try { const result = await startClientPortalCardSetup(profileId); if (actionError(result)) throw new UserFacingError(getErrorMessage(result)); window.location.assign(result.url); } catch (e) { setMessage(userFacingErrorMessage(e, text('addPaymentError', 'Failed to add payment method'))); } finally { setBusy(false); }
  };
  const updateMethod = async (methodId: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await action();
      if (actionError(result)) throw new UserFacingError(getErrorMessage(result));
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
      if (actionError(result)) throw new UserFacingError(getErrorMessage(result));
      setConsented(s => ({ ...s, [profileId]: false }));
      await load();
    } catch (e) { setMessage(userFacingErrorMessage(e, text('autopay.updateError', 'Could not update auto-pay. Please try again.'))); } finally { setBusy(false); }
  };
  const text = (key: string, fallback: string) => t(`account.billing.${key}`, { defaultValue: fallback });
  if (loading) return <p className="text-sm text-muted-foreground">{text('autopay.loading', 'Loading payment methods…')}</p>;
  return <div className="space-y-4">{message && <p role="status" className="text-sm text-[rgb(var(--color-text-700))]">{message}</p>}
    {algaPayEnabled && <AlgaPayPaymentMethodsPanel onAvailabilityChange={handleAlgaPayAvailability} />}
    {profiles.map(profile => {
      const info = overviews[profile.billingProfileId];
      const coveredByAlgaPay =
        algaPayEnabled &&
        (!algaPayState.resolved ||
          (algaPayState.available && algaPayState.coveredProfileIds.includes(profile.billingProfileId)));
      if (!info) {
        if (coveredByAlgaPay) return null;
        return <Card key={profile.billingProfileId} className="p-5"><p className="text-sm text-muted-foreground">{text('autopay.profileUnavailable', 'Payment method and auto-pay settings are unavailable for this billing profile.')}</p></Card>;
      }
      if (!info.enabled) {
        if (coveredByAlgaPay) return null;
        return <Card key={profile.billingProfileId} className="p-5"><p className="text-sm text-muted-foreground">{text('autopay.profileUnavailable', 'Payment method and auto-pay settings are unavailable for this billing profile.')}</p></Card>;
      }
      const enrolled = info.enrollment?.is_enabled === true;
      const enrolledMethodId = enrolled ? info.enrollment?.payment_method_id : undefined;
      const selectedChargeable = info.chargeableMethods.some(method => method.payment_method_id === selected[profile.billingProfileId]);
      // Switching cards keeps auto-pay on; a pending retry charges the new card promptly.
      const canChangeCard = enrolled && info.chargeableMethods.some(method => method.payment_method_id !== enrolledMethodId);
      const cardAuthorization = <><CustomSelect id={`portal-autopay-card-${profile.billingProfileId}`} value={selected[profile.billingProfileId] ?? ''} onValueChange={v => setSelected(s => ({...s, [profile.billingProfileId]: v}))} options={info.chargeableMethods.map(m => ({ value: m.payment_method_id, label: `${m.brand ?? text('autopay.cardFallback', 'Card')} •••• ${m.last4} (${m.exp_month}/${m.exp_year})` }))} /><p className="text-sm">{info.consentText}</p><Checkbox id={`portal-autopay-consent-${profile.billingProfileId}`} checked={consented[profile.billingProfileId] ?? false} onChange={e => setConsented(s => ({...s, [profile.billingProfileId]: (e.target as HTMLInputElement).checked}))} label={text('autopay.consent', 'I authorize recurring charges to this card for finalized invoices.')} /></>;
      return <Card key={profile.billingProfileId} className="p-5 space-y-3">
        <h3 className="font-medium">{text('autopay.title', 'Payment methods & auto-pay')} · {profile.name}</h3>
        {methods.filter(m => m.billingProfileId === profile.billingProfileId).map(method => <div key={method.id} className="flex items-center justify-between text-sm">
          <span>{method.type === 'credit_card' ? `${method.last4} (${method.expMonth}/${method.expYear})` : method.last4}{method.isDefault ? ` · ${text('labels.defaultTag', '(Default)')}` : ''}</span>
          <div className="flex gap-2">{!method.isDefault && <Button id={`portal-default-card-${method.id}`} variant="outline" size="sm" disabled={busy} onClick={() => void updateMethod(method.id, () => setDefaultPaymentMethod(method.id))}>{text('actions.setDefault', 'Set default')}</Button>}<Button id={`portal-remove-card-${method.id}`} variant="ghost" size="sm" disabled={busy} onClick={() => void updateMethod(method.id, () => removePaymentMethod(method.id))}>{text('actions.remove', 'Remove')}</Button></div>
        </div>)}
        <Button id={`portal-add-card-${profile.billingProfileId}`} variant="outline" disabled={busy} onClick={() => void addCard(profile.billingProfileId)}>{text('actions.addPaymentMethod', 'Add payment method')}</Button>
        {enrolled ? <><p className="text-sm">{text('autopay.enrolled', 'Auto-pay is enabled.')}</p>{canChangeCard && <>{cardAuthorization}<Button id={`portal-change-autopay-card-${profile.billingProfileId}`} disabled={busy || !selectedChargeable || selected[profile.billingProfileId] === enrolledMethodId || !consented[profile.billingProfileId]} onClick={() => void toggle(profile.billingProfileId, true)}>{text('autopay.changeCard', 'Use this card for auto-pay')}</Button></>}<Button id={`portal-disable-autopay-${profile.billingProfileId}`} variant="outline" disabled={busy} onClick={() => void toggle(profile.billingProfileId, false)}>{text('autopay.disable', 'Turn off auto-pay')}</Button></> : <>
          {info.chargeableMethods.length > 0 && <>{cardAuthorization}<Button id={`portal-enable-autopay-${profile.billingProfileId}`} disabled={busy || !selectedChargeable || !consented[profile.billingProfileId]} onClick={() => void toggle(profile.billingProfileId, true)}>{text('autopay.enable', 'Enable auto-pay')}</Button></>}
          {info.chargeableMethods.length === 0 && <p className="text-sm">{text('autopay.noCards', 'Add a card to enable auto-pay.')}</p>}
        </>}
      </Card>;
    })}</div>;
}
