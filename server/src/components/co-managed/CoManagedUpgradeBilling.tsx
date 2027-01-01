'use client';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { manageCoManagedUpgradeBillingAction } from '@ee/lib/actions/coManagedUpgradeActions';

export default function CoManagedUpgradeBilling({ seatsRequired, paidSeats, canChangeSeats }: {
  seatsRequired: number; paidSeats?: number | null; canChangeSeats: boolean;
}) {
  const { t } = useTranslation('msp/licensing');
  const [quantity, setQuantity] = useState<number | undefined>(Math.max(seatsRequired, paidSeats ?? 0));
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const open = async (kind: 'payment_method' | 'seats') => {
    setBusy(true); setError(false);
    try {
      const result = await manageCoManagedUpgradeBillingAction({ kind, ...(kind === 'seats' ? { quantity } : {}) });
      if (alive.current) window.location.assign(result.url);
    } catch { if (alive.current) setError(true); }
    finally { if (alive.current) setBusy(false); }
  };
  return <section className="space-y-field border-t border-[rgb(var(--color-border-200))] pt-block">
    <h2 className="font-semibold">{t('coManaged.upgrade.billingTitle')}</h2>
    {error && <p role="alert" className="text-destructive">{t('coManaged.upgrade.billingError')}</p>}
    <Button id="co-upgrade-payment-method" variant="outline" disabled={busy} onClick={() => void open('payment_method')}>
      {t('coManaged.upgrade.paymentMethod')}</Button>
    {canChangeSeats && <div className="flex flex-wrap items-end gap-toolbar">
      <div className="space-y-label"><Label htmlFor="co-upgrade-paid-seats">{t('coManaged.upgrade.paidSeats')}</Label>
        <NumericInput id="co-upgrade-paid-seats" maxDecimals={0} min={seatsRequired} max={100000} value={quantity}
          disabled={busy} onChange={setQuantity} /></div>
      <Button id="co-upgrade-review-seats" variant="outline" disabled={busy || quantity === paidSeats || quantity === undefined || quantity < seatsRequired || quantity > 100000}
        onClick={() => void open('seats')}>{t('coManaged.upgrade.reviewSeatChange')}</Button>
    </div>}
  </section>;
}
