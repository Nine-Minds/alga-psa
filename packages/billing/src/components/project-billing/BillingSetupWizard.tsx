'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Receipt } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type {
  ProjectBillingDepositTreatment,
  ProjectBillingInvoiceMode,
  ProjectBillingModel,
} from '@alga-psa/types';
import { createProjectBillingConfig } from '../../actions/projectBillingConfigActions';
import { getContractsWithClients } from '../../actions/contractActions';
import { resolveClientBillingCurrency } from '../../actions/billingCurrencyActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

interface BillingSetupWizardProps {
  projectId: string;
  clientId: string | null;
  canManage: boolean;
  onEnabled: () => void;
}

const NO_CONTRACT = '__none__';

/**
 * F116 — enable-billing setup. Shown in the billing view when a project has no
 * config: a quiet empty state that opens a compact dialog to pick the model,
 * price or cap, invoice mode, and an optional contract link. Currency is resolved
 * server-side from the client, so it is not collected here.
 */
export default function BillingSetupWizard({ projectId, clientId, canManage, onEnabled }: BillingSetupWizardProps) {
  const { t, i18n } = useTranslation(['features/projects', 'common']);
  const { currencyCode } = useCurrencyFormat();
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState<ProjectBillingModel>('fixed_price');
  const [totalText, setTotalText] = useState('');
  const [invoiceMode, setInvoiceMode] = useState<ProjectBillingInvoiceMode>('standalone');
  const [depositTreatment, setDepositTreatment] = useState<ProjectBillingDepositTreatment>('credit');
  const [capText, setCapText] = useState('');
  const [thresholdsText, setThresholdsText] = useState('75, 90, 100');
  const [contractId, setContractId] = useState(NO_CONTRACT);
  const [contracts, setContracts] = useState<{ value: string; label: string }[]>([]);
  const [currency, setCurrency] = useState(currencyCode);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !clientId) return;
    let cancelled = false;
    Promise.all([getContractsWithClients(), resolveClientBillingCurrency(clientId)])
      .then(([res, resolvedCurrency]) => {
        if (cancelled || !Array.isArray(res)) return;
        setContracts(
          res
            .filter((contract) => contract.client_id === clientId)
            .map((contract) => ({ value: contract.contract_id, label: contract.contract_name })),
        );
        if (typeof resolvedCurrency === 'string') setCurrency(resolvedCurrency);
      })
      .catch(() => { if (!cancelled) setContracts([]); });
    return () => { cancelled = true; };
  }, [open, clientId]);

  const handleCreate = async () => {
    if (saving) return;
    let totalPrice: number | undefined;
    let capAmount: number | undefined;
    let thresholds: number[] | undefined;

    if (model === 'fixed_price') {
      const major = Number(totalText);
      totalPrice = toMinorUnits(major, i18n.language, currency);
    } else if (capText.trim() !== '') {
      const major = Number(capText);
      capAmount = toMinorUnits(major, i18n.language, currency);
      thresholds = thresholdsText
        .split(',')
        .map((token) => Number(token.trim()))
        .filter((value) => Number.isFinite(value) && value > 0 && value <= 100)
        .sort((a, b) => a - b);
    }

    setSaving(true);
    try {
      const result = await createProjectBillingConfig({
        project_id: projectId,
        billing_model: model,
        total_price: totalPrice,
        invoice_mode: invoiceMode,
        contract_id: contractId === NO_CONTRACT ? null : contractId,
        cap_amount: capAmount ?? null,
        cap_behavior: model === 'time_and_materials' && capAmount != null ? 'hard_cap' : undefined,
        cap_notify_thresholds: thresholds,
        deposit_treatment: model === 'fixed_price' ? depositTreatment : undefined,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('billing.setup.enabled', 'Project billing enabled'));
      setOpen(false);
      onEnabled();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card id="project-billing-setup" className="flex flex-col items-center justify-center gap-field p-empty text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary-50 text-primary-600 dark:bg-primary-900/20">
        <Receipt className="h-5 w-5" />
      </span>
      <div>
        <h3 className="text-base font-bold text-[rgb(var(--color-text-900))]">{t('billing.setup.title', 'Bill this project')}</h3>
        <p className="mt-title max-w-md text-sm text-[rgb(var(--color-text-500))]">
          {t('billing.setup.subtitle', 'Sell this project as a fixed price with a milestone schedule, or time & materials with an optional budget cap.')}
        </p>
      </div>
      {canManage ? (
        <Button id="billing-setup-open" onClick={() => setOpen(true)}>
          {t('billing.setup.enable', 'Enable billing')}
        </Button>
      ) : (
        <p className="text-xs text-[rgb(var(--color-text-400))]">{t('billing.setup.noPermission', 'Billing is not configured for this project.')}</p>
      )}

      {open && (
        <Dialog
          isOpen
          onClose={() => setOpen(false)}
          id="billing-setup-dialog"
          title={t('billing.setup.dialogTitle', 'Enable project billing')}
          footer={
            <FormActions
              id="billing-setup"
              saveId="billing-setup-create"
              mode="create"
              saveLabel={t('billing.setup.enable', 'Enable billing')}
              isSaving={saving}
              onCancel={() => setOpen(false)}
              form="billing-setup-form"
            />
          }
        >
          <Form id="billing-setup-form" onSubmit={() => void handleCreate()}>
            <FormField label={t('billing.setup.model', 'Billing model')}>
              <CustomSelect
                id="billing-setup-model"
                value={model}
                onValueChange={(v) => setModel(v as ProjectBillingModel)}
                options={[
                  { value: 'fixed_price', label: t('billing.setup.fixed', 'Fixed price') },
                  { value: 'time_and_materials', label: t('billing.setup.tm', 'Time & materials') },
                ]}
              />
            </FormField>

            {model === 'fixed_price' ? (
              <>
                <FormField
                  label={t('billing.setup.total', 'Total price')}
                  required
                  error={Number(totalText) > 0 ? null : t('billing.setup.errorTotal', 'Enter a total price greater than zero')}
                >
                  <CurrencyInput
                    id="billing-setup-total"
                    currencyCode={currency}
                    min={0}
                    value={textToNumber(totalText)}
                    onChange={(total) => setTotalText(numberToText(total))}
                  />
                </FormField>
                <FormField label={t('billing.setup.deposit', 'Deposit treatment')}>
                  <CustomSelect
                    id="billing-setup-deposit"
                    value={depositTreatment}
                    onValueChange={(v) => setDepositTreatment(v as ProjectBillingDepositTreatment)}
                    options={[
                      { value: 'credit', label: t('billing.setup.depositCredit', 'Apply as credit') },
                      { value: 'deduct_final', label: t('billing.setup.depositDeduct', 'Deduct from final') },
                    ]}
                  />
                </FormField>
              </>
            ) : (
              <>
                <FormField
                  label={t('billing.setup.cap', 'Budget cap')}
                  error={capText.trim() === '' || Number(capText) > 0 ? null : t('billing.setup.errorCap', 'Enter a cap greater than zero')}
                >
                  <CurrencyInput
                    id="billing-setup-cap"
                    placeholder={t('billing.setup.noCap', 'No cap')}
                    currencyCode={currency}
                    min={0}
                    value={textToNumber(capText)}
                    onChange={(cap) => setCapText(numberToText(cap))}
                  />
                </FormField>
                {capText.trim() !== '' && (
                  <div className="grid grid-cols-2 gap-field">
                    <div className="rounded-md border border-[rgb(var(--color-border-200))] p-tile">
                      <p className="text-xs font-semibold text-[rgb(var(--color-text-700))]">
                        {t('billing.cap.hard', 'Hard cap (write down)')}
                      </p>
                      <p className="mt-title text-[11px] text-[rgb(var(--color-text-500))]">
                        {t('billing.cap.hardHint', 'Labor and materials beyond the cap are written down automatically.')}
                      </p>
                    </div>
                    <FormField label={t('billing.cap.thresholds', 'Notify at (%)')}>
                      <Input
                        id="billing-setup-thresholds"
                        value={thresholdsText}
                        onChange={(e) => setThresholdsText(e.target.value)}
                        placeholder="75, 90, 100"
                      />
                    </FormField>
                  </div>
                )}
              </>
            )}

            <FormField label={t('billing.setup.invoiceMode', 'Invoicing')}>
              <CustomSelect
                id="billing-setup-invoice-mode"
                value={invoiceMode}
                onValueChange={(v) => setInvoiceMode(v as ProjectBillingInvoiceMode)}
                options={[
                  { value: 'standalone', label: t('billing.setup.standalone', 'Standalone project invoices') },
                  { value: 'recurring', label: t('billing.setup.recurring', "Roll into client's recurring invoice") },
                ]}
              />
            </FormField>

            <FormField label={t('billing.setup.contract', 'Link a contract')}>
              <CustomSelect
                id="billing-setup-contract"
                value={contractId}
                onValueChange={setContractId}
                options={[{ value: NO_CONTRACT, label: t('billing.setup.noContract', 'No contract') }, ...contracts]}
              />
            </FormField>
          </Form>
        </Dialog>
      )}
    </Card>
  );
}
