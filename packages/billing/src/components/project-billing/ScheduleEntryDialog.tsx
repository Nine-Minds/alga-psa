'use client';

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type { IProjectPhase } from '@alga-psa/types';
import type { ScheduleEntryView } from '@alga-psa/types';
import {
  createScheduleEntry,
  updateScheduleEntry,
} from '../../actions/projectBillingScheduleActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

type EntryType = 'milestone' | 'deposit';
type ValueMode = 'amount' | 'percentage';
type TriggerType = 'phase' | 'date' | 'manual';

interface ScheduleEntryDialogProps {
  configId: string;
  currency: string | null;
  /** Only phases that still exist can be picked as a trigger. */
  phases: IProjectPhase[];
  /** Existing entry when editing; null when adding. */
  entry: ScheduleEntryView | null;
  onClose: () => void;
  onSaved: () => void;
}

function centsToMajor(cents: number, digits: number): string {
  return (cents / Math.pow(10, digits)).toString();
}

function parseDateOnly(value: Date | string | null): Date | undefined {
  if (!value) return undefined;
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return undefined;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function formatDateOnly(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * F119 — add/edit a schedule entry. Amount XOR percentage, entry type
 * (milestone/deposit), and a trigger picker (live phase / date / manual). Only
 * pending entries are editable; the caller guarantees that precondition.
 */
export default function ScheduleEntryDialog({
  configId,
  currency,
  phases,
  entry,
  onClose,
  onSaved,
}: ScheduleEntryDialogProps) {
  const { t, i18n } = useTranslation(['features/projects', 'common']);
  const { currencyCode, fractionDigits } = useCurrencyFormat();
  const resolvedCurrency = currency ?? currencyCode;
  const isEdit = entry != null;

  const [description, setDescription] = useState(entry?.description ?? '');
  const [entryType, setEntryType] = useState<EntryType>(entry?.entry_type ?? 'milestone');
  const [valueMode, setValueMode] = useState<ValueMode>(entry?.percentage != null ? 'percentage' : 'amount');
  const [amountText, setAmountText] = useState(
    entry?.amount != null ? centsToMajor(entry.amount, fractionDigits(currency ?? undefined)) : '',
  );
  const [percentageText, setPercentageText] = useState(
    entry?.percentage != null ? String(entry.percentage) : '',
  );
  const [triggerType, setTriggerType] = useState<TriggerType>(entry?.trigger_type ?? 'phase');
  const [phaseId, setPhaseId] = useState<string>(entry?.phase_id ?? '');
  const [triggerDate, setTriggerDate] = useState<Date | undefined>(
    parseDateOnly(entry?.trigger_date ?? null),
  );
  const [requiresPaymentBeforeWork, setRequiresPaymentBeforeWork] = useState(
    entry?.requires_payment_before_work ?? false,
  );
  const [increaseTotal, setIncreaseTotal] = useState(false);
  const [saving, setSaving] = useState(false);

  const phaseOptions = useMemo(
    () => phases.map((phase) => ({ value: phase.phase_id, label: phase.phase_name })),
    [phases],
  );

  const handleSave = async () => {
    if (saving) return;
    let amount: number | undefined;
    let percentage: number | undefined;
    if (valueMode === 'amount') {
      const major = Number(amountText);
      amount = toMinorUnits(major, i18n.language, resolvedCurrency);
    } else {
      const value = Number(percentageText);
      percentage = value;
    }

    const payload = {
      entry_type: entryType,
      description: description.trim(),
      amount,
      percentage,
      trigger_type: triggerType,
      phase_id: triggerType === 'phase' ? phaseId : null,
      trigger_date: triggerType === 'date' && triggerDate ? formatDateOnly(triggerDate) : null,
      requires_payment_before_work: requiresPaymentBeforeWork,
      ...(!isEdit ? { increase_total: valueMode === 'amount' && (amount ?? 0) > 0 && increaseTotal } : {}),
    };

    setSaving(true);
    try {
      if (isEdit && entry) {
        const result = await updateScheduleEntry(entry.schedule_entry_id, payload);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          toast.error(getErrorMessage(result));
          return;
        }
      } else {
        const result = await createScheduleEntry(configId, payload);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          toast.error(getErrorMessage(result));
          return;
        }
      }
      toast.success(isEdit
        ? t('billing.entry.updated', 'Schedule entry updated')
        : t('billing.entry.created', 'Schedule entry added'));
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen
      onClose={onClose}
      id="project-billing-entry-dialog"
      title={isEdit
        ? t('billing.entry.editTitle', 'Edit schedule entry')
        : t('billing.entry.addTitle', 'New milestone or deposit')}
      footer={
        <FormActions
          id="project-billing-entry"
          cancelId="billing-entry-cancel"
          saveId="billing-entry-save"
          mode={isEdit ? 'edit' : 'create'}
          isSaving={saving}
          onCancel={onClose}
          form="project-billing-entry-form"
        />
      }
    >
      <Form id="project-billing-entry-form" onSubmit={() => void handleSave()}>
        <FormField
          label={t('billing.entry.description', 'Description')}
          required
          error={!description.trim() ? t('billing.entry.errorDescription', 'A description is required') : null}
        >
          <Input
            id="billing-entry-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('billing.entry.descriptionPlaceholder', 'e.g. Discovery complete')}
          />
        </FormField>

        <FormRow>
          <FormField label={t('billing.entry.type', 'Type')}>
            <CustomSelect
              id="billing-entry-type"
              value={entryType}
              onValueChange={(v) => setEntryType(v as EntryType)}
              options={[
                { value: 'milestone', label: t('billing.entry.typeMilestone', 'Milestone') },
                { value: 'deposit', label: t('billing.entry.typeDeposit', 'Deposit') },
              ]}
            />
          </FormField>
          <FormField label={t('billing.entry.valueMode', 'Value as')}>
            <CustomSelect
              id="billing-entry-value-mode"
              value={valueMode}
              onValueChange={(v) => setValueMode(v as ValueMode)}
              options={[
                { value: 'amount', label: t('billing.entry.valueAmount', 'Fixed amount') },
                { value: 'percentage', label: t('billing.entry.valuePercentage', 'Percentage of total') },
              ]}
            />
          </FormField>
        </FormRow>

        {valueMode === 'amount' ? (
          <>
            <FormField
              label={t('billing.entry.amount', 'Amount ({{currency}})', { currency: resolvedCurrency })}
              required
              error={amountText.trim() !== '' && Number(amountText) >= 0 ? null : t('billing.entry.errorAmount', 'Enter an amount of zero or greater')}
            >
              <CurrencyInput
                id="billing-entry-amount"
                currencyCode={resolvedCurrency}
                min={0}
                value={textToNumber(amountText)}
                onChange={(amount) => setAmountText(numberToText(amount))}
              />
            </FormField>
            {!isEdit && Number(amountText) > 0 && (
              <FormField
                layout="inline"
                label={t(
                  'billing.entry.increaseTotal',
                  'Increase project total by this amount',
                )}
                help={t(
                  'billing.entry.increaseTotalHint',
                  'For add-on / scope-change work. The project total increases and existing percentage allocations are recalculated against the new total.',
                )}
              >
                <Checkbox
                  id="billing-entry-increase-total"
                  checked={increaseTotal}
                  onChange={(event) => setIncreaseTotal(event.currentTarget.checked)}
                />
              </FormField>
            )}
          </>
        ) : (
          <FormField
            label={t('billing.entry.percentage', 'Percentage')}
            required
            error={Number(percentageText) > 0 && Number(percentageText) <= 100 ? null : t('billing.entry.errorPercentage', 'Enter a percentage between 0 and 100')}
          >
            <NumericInput
              id="billing-entry-percentage"
              maxDecimals={4}
              min={0}
              max={100}
              value={textToNumber(percentageText)}
              onChange={(value) => setPercentageText(numberToText(value))}
            />
          </FormField>
        )}

        <FormField label={t('billing.entry.trigger', 'Trigger')}>
          <CustomSelect
            id="billing-entry-trigger"
            value={triggerType}
            onValueChange={(v) => setTriggerType(v as TriggerType)}
            options={[
              { value: 'phase', label: t('billing.entry.triggerPhase', 'Phase completion') },
              { value: 'date', label: t('billing.entry.triggerDate', 'On a date') },
              { value: 'manual', label: t('billing.entry.triggerManual', 'Manual') },
            ]}
          />
        </FormField>

        {triggerType === 'phase' && (
          <FormField
            label={t('billing.entry.phase', 'Phase')}
            required
            error={phaseId ? null : t('billing.entry.errorPhase', 'Select a phase for a phase trigger')}
          >
            <CustomSelect
              id="billing-entry-phase"
              value={phaseId}
              onValueChange={setPhaseId}
              options={phaseOptions}
              placeholder={t('billing.entry.phasePlaceholder', 'Select a phase')}
            />
          </FormField>
        )}

        {triggerType === 'date' && (
          <FormField
            label={t('billing.entry.date', 'Trigger date')}
            required
            error={triggerDate ? null : t('billing.entry.errorDate', 'Select a date for a date trigger')}
          >
            <DatePicker
              id="billing-entry-date"
              value={triggerDate}
              onChange={setTriggerDate}
              clearable
              placeholder={t('billing.entry.datePlaceholder', 'Select a date')}
            />
          </FormField>
        )}

        <FormField
          layout="inline"
          label={t(
            'billing.entry.requiresPaymentBeforeWork',
            'Payment required before continuing work',
          )}
          help={t(
            'billing.entry.requiresPaymentBeforeWorkHint',
            'Show a warning to technicians until the linked invoice is paid. This warning does not block work.',
          )}
        >
          <Checkbox
            id="billing-entry-requires-payment"
            checked={requiresPaymentBeforeWork}
            onChange={(event) => setRequiresPaymentBeforeWork(event.currentTarget.checked)}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
