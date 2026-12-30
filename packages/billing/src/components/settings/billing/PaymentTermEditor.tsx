'use client';

import React, { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { SettingsPart } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { isPaymentTerms } from '@alga-psa/shared/billingClients/paymentPreferences';
import { paymentTermDefinitionSchema, paymentTermRuleSchema, type PaymentTerm, type PaymentTermRule } from '@alga-psa/shared/billingClients/paymentTermRules';
import { reorderBillingPaymentTerms, saveBillingPaymentTerm } from '../../../actions/billingSettingsActions';

export function PaymentTermEditor({ catalog, onChange }: {
  catalog: PaymentTerm[];
  onChange: (terms: PaymentTerm[]) => void;
}) {
  const { t } = useTranslation('features/billing');
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<PaymentTermRule['kind']>('days');
  const [amount, setAmount] = useState('20');
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const calendar = kind === 'month_day' || kind === 'next_month_day';
  const end = kind === 'month_end' || kind === 'next_month_end';
  const rule = paymentTermRuleSchema.safeParse({ kind, days: end ? 0 : amount === '' ? NaN : Number(amount) });
  const invalid = t('namedTerms.invalid');
  const options = ['days', 'month_day', 'next_month_day', 'month_end', 'next_month_end', 'after_month_end']
    .map(value => ({ value, label: t(`namedTerms.${value}`) }));

  const customTerms = catalog.filter(term => !isPaymentTerms(term.id));
  const activeCustomTerms = customTerms.filter(term => term.active);
  const archivedCustomTerms = customTerms.filter(term => !term.active);

  const edit = (term?: PaymentTerm) => {
    setEditing(term?.id ?? '');
    setName(term?.name ?? '');
    setKind(term?.rule.kind ?? 'days');
    setAmount(String(term?.rule.days ?? 20));
    setError('');
  };

  const reorder = async (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= activeCustomTerms.length) return;
    const nextOrder = activeCustomTerms.map(term => term.id);
    [nextOrder[index], nextOrder[targetIndex]] = [nextOrder[targetIndex], nextOrder[index]];
    setBusy(true);
    try {
      const result = await reorderBillingPaymentTerms(nextOrder);
      if (!Array.isArray(result)) return setError(getErrorMessage(result));
      onChange(result);
      setError('');
    } catch {
      setError(t('namedTerms.failed'));
    } finally {
      setBusy(false);
    }
  };

  const save = async (archiveId?: string) => {
    const definition = paymentTermDefinitionSchema.safeParse({ name, rule: rule.data });
    if (!archiveId && !definition.success) return setError(invalid);
    setBusy(true);
    try {
      const result = await saveBillingPaymentTerm(archiveId
        ? { id: archiveId, archive: true }
        : { name: definition.data!.name, rule: definition.data!.rule!, id: editing || undefined });
      if (!Array.isArray(result)) return setError(getErrorMessage(result));
      onChange(result);
      setEditing(null);
      setError('');
    } catch {
      setError(t('namedTerms.failed'));
    } finally {
      setBusy(false);
    }
  };

  return <SettingsPart title={t('namedTerms.title')} help={t('namedTerms.help')}>
    {activeCustomTerms.map((term, index) => (
      <div key={term.id} className="flex items-center gap-2">
        <span className="flex-1 break-words">{term.name}</span>
        {activeCustomTerms.length > 1 && <>
          <Button
            id={`move-up-term-${term.id}`}
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || index === 0}
            aria-label={t('namedTerms.moveUp', { defaultValue: 'Move up' })}
            onClick={() => reorder(index, -1)}
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            id={`move-down-term-${term.id}`}
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || index === activeCustomTerms.length - 1}
            aria-label={t('namedTerms.moveDown', { defaultValue: 'Move down' })}
            onClick={() => reorder(index, 1)}
          >
            <ArrowDown className="h-4 w-4" aria-hidden="true" />
          </Button>
        </>}
        <Button id={`edit-term-${term.id}`} type="button" variant="outline" disabled={busy} onClick={() => edit(term)}>{t('namedTerms.edit')}</Button>
        <Button id={`archive-term-${term.id}`} type="button" variant="ghost" disabled={busy} onClick={() => save(term.id)}>{t('namedTerms.archive')}</Button>
      </div>
    ))}
    {archivedCustomTerms.map(term => (
      <div key={term.id} className="flex items-center gap-2">
        <span className="flex-1 break-words text-muted-foreground">{term.name}</span>
        <span className="text-sm text-muted-foreground">{t('namedTerms.archived')}</span>
      </div>
    ))}
    {editing === null
      ? <CreateButton id="new-payment-term" variant="outline" onClick={() => edit()} label={t('namedTerms.add')} />
      : <div className="space-y-field">
        <label className="block">{t('namedTerms.name')}
          <Input id="payment-term-name" value={name} maxLength={120} onChange={e => setName(e.target.value)} />
        </label>
        <CustomSelect id="payment-term-kind" label={t('namedTerms.rule')} value={kind} options={options}
          onValueChange={value => setKind(value as PaymentTermRule['kind'])} />
        {!end && <label className="block">{calendar ? t('namedTerms.day') : t('namedTerms.count')}
          <NumericInput
            id="payment-term-days"
            maxDecimals={0}
            min={calendar ? 1 : 0}
            max={calendar ? 31 : 3650}
            value={textToNumber(amount)}
            onChange={(value) => setAmount(numberToText(value))}
          />
        </label>}
        <div className="space-y-1">
          <Label className="block mb-1" htmlFor="payment-term-example">{t('namedTerms.issue')}</Label>
          <DatePicker id="payment-term-example" label={t('namedTerms.issue')} clearable className="w-full"
            value={dateFromString(date)} onChange={value => setDate(dateToString(value))} />
        </div>
        {rule.success && date && <p>{t('namedTerms.calculated')} {dueDateForPaymentTerms(date, rule.data)}</p>}
        <FormActions
          id="payment-term"
          cancelId="cancel-payment-term"
          saveId="save-payment-term"
          mode={editing ? 'edit' : 'create'}
          isSaving={busy}
          onCancel={() => { setEditing(null); setError(''); }}
          onSave={() => save()}
          className="justify-start"
        />
      </div>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </SettingsPart>;
}
