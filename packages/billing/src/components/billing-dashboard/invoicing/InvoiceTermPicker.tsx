'use client';

import React, { useEffect, useState } from 'react';
import type { InvoiceTermSnapshot } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { paymentTermsLabels, paymentTermsOptions } from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { isPaymentTerms } from '@alga-psa/shared/billingClients/paymentPreferences';
import { paymentTermRuleSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { getInvoiceTermChoices } from '@alga-psa/billing/actions/billingProfileActions';

interface Props {
  clientId: string;
  profileId: string | null;
  snapshot?: InvoiceTermSnapshot & { billing_profile_id?: string | null };
  issue?: string;
  selection: string | null;
  onChange: (value: string | null) => void;
  manualDate?: string;
  onManualDate?: (date: string) => void;
  onRestore: () => void;
}

export function InvoiceTermPicker({ clientId, profileId, snapshot, issue, selection, onChange, manualDate, onManualDate, onRestore }: Props) {
  const { t } = useTranslation('features/billing');
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof getInvoiceTermChoices>>>();
  useEffect(() => {
    let current = true;
    setChoices(undefined);
    const load = async () => {
      try {
        const result = await getInvoiceTermChoices(clientId, profileId);
        if (current) setChoices(result);
      } catch {
        if (current) setChoices(null);
      }
    };
    void load();
    return () => { current = false; };
  }, [clientId, profileId]);

  if (choices === undefined) return null;
  if (!choices) return <p role="alert">{t('namedTerms.loadFailed')}</p>;

  const { catalog, inherited } = choices;
  const labels = paymentTermsLabels(t, catalog);
  const stored = paymentTermRuleSchema.safeParse(snapshot?.payment_term_rule);
  const keep = stored.success && (snapshot?.payment_term_source === 'invoice'
    ? selection === snapshot.payment_term_id
    : !selection && profileId === (snapshot?.billing_profile_id ?? null));
  const term = selection ? catalog.find(option => option.id === selection) : inherited;
  const rule = keep ? stored.data : term?.rule;
  const date = issue ?? choices.date;
  const options = paymentTermsOptions(t, catalog);
  const storedName = snapshot?.payment_term_name;
  const frozenLabel = isPaymentTerms(snapshot?.payment_term_id) ? labels[snapshot.payment_term_id] : storedName;
  if (keep && selection && frozenLabel) {
    const option = options.find(item => item.value === selection);
    if (option) option.label = frozenLabel;
    else options.push({ value: selection, label: frozenLabel });
  }
  const inheritedName = keep && !selection && frozenLabel ? frozenLabel : labels[inherited.id] ?? inherited.name;

  return <div className="space-y-field">
    <CustomSelect id="invoice-payment-term" label={t('namedTerms.term')} value={selection ?? 'inherit'}
      options={[{ value: 'inherit', label: t('namedTerms.inherit') + ' (' + inheritedName + ')' }, ...options]}
      onValueChange={value => onChange(value === 'inherit' ? null : value)} />
    {date && rule && <p className="text-sm text-muted-foreground">{t('namedTerms.calculated')} {dueDateForPaymentTerms(date, rule)}</p>}
    {onManualDate && <div className="space-y-label">
      <Label className="block mb-label" htmlFor="manual-invoice-due-date">{t('invoice.dueDate')}</Label>
      <DatePicker id="manual-invoice-due-date" label={t('invoice.dueDate')} clearable className="w-full"
        value={dateFromString(manualDate)} onChange={value => onManualDate(dateToString(value))} />
    </div>}
    {manualDate !== undefined && (snapshot || manualDate) &&
      <Button id="restore-invoice-due-date" type="button" variant="outline" onClick={onRestore}>{t('namedTerms.restore')}</Button>}
  </div>;
}
