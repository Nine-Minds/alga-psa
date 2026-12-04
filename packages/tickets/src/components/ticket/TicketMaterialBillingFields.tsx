'use client';

import React, { useEffect, useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketMaterialBillingMode } from '@alga-psa/types';

export type MaterialContractOption = { contract_id: string; contract_name: string };
export type LoadMaterialContracts = () => Promise<unknown>;

const NO_CONTRACT = '__none__';

/** Zero-rate modes are never invoiced, so their price is fixed at zero. */
export const isZeroRateMaterialMode = (mode: TicketMaterialBillingMode) => mode !== 'billable';

/**
 * Billing mode and covering-contract pickers shared by the add-material form and the
 * edit dialog. The contract picker only appears for "Covered by contract"; contracts load
 * lazily from `loadContracts`, and the edit dialog passes the stored contract name so a
 * since-expired contract still shows by name.
 */
export default function TicketMaterialBillingFields({
  id, billingMode, onBillingModeChange, contractId, onContractIdChange, loadContracts, storedContract, disabled,
}: {
  id: string;
  billingMode: TicketMaterialBillingMode;
  onBillingModeChange: (mode: TicketMaterialBillingMode) => void;
  /** Selected contract; '' means no specific contract. */
  contractId: string;
  onContractIdChange: (contractId: string) => void;
  /** Absent when the data source cannot list contracts: "Covered by contract" is then not offered. */
  loadContracts?: LoadMaterialContracts;
  storedContract?: { contract_id: string; contract_name: string | null | undefined } | null;
  disabled?: boolean;
}) {
  const { t } = useTranslation('features/tickets');
  const [contracts, setContracts] = useState<MaterialContractOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const covered = billingMode === 'contract_covered';

  useEffect(() => {
    if (!covered || !loadContracts) return;
    let cancelled = false;
    setContracts(null);
    setLoadError(null);
    (async () => {
      try {
        const result = await loadContracts();
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setLoadError(getErrorMessage(result));
          setContracts([]);
        } else {
          setContracts(result as MaterialContractOption[]);
        }
      } catch {
        if (cancelled) return;
        setLoadError(t('materials.contractsLoadError', 'Unable to load contracts.'));
        setContracts([]);
      }
    })();
    return () => { cancelled = true; };
  }, [covered, loadContracts]);

  const modeOptions = [
    { value: 'billable', label: t('materials.billingModeBillable', 'Billable') },
    { value: 'non_billable', label: t('materials.billingModeNonBillable', 'Non-billable') },
    ...(loadContracts || covered
      ? [{ value: 'contract_covered', label: t('materials.billingModeContractCovered', 'Covered by contract') }]
      : []),
  ];

  const listed = contracts ?? [];
  const contractOptions = [
    { value: NO_CONTRACT, label: t('materials.noSpecificContract', 'No specific contract') },
    ...listed.map((contract) => ({ value: contract.contract_id, label: contract.contract_name })),
    ...(storedContract && storedContract.contract_name && !listed.some((c) => c.contract_id === storedContract.contract_id)
      ? [{ value: storedContract.contract_id, label: storedContract.contract_name }]
      : []),
  ];

  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={`${id}-billing-mode-select`}>{t('materials.billingMode', 'Billing mode')}</Label>
        <CustomSelect
          id={`${id}-billing-mode-select`}
          options={modeOptions}
          value={billingMode}
          disabled={disabled}
          onValueChange={(value) => onBillingModeChange(value as TicketMaterialBillingMode)}
        />
      </div>
      {covered && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-contract-select`}>{t('materials.contract', 'Contract')}</Label>
          <CustomSelect
            id={`${id}-contract-select`}
            options={contractOptions}
            value={contractId || NO_CONTRACT}
            disabled={disabled || contracts === null}
            onValueChange={(value) => onContractIdChange(value === NO_CONTRACT ? '' : value)}
          />
          {contracts !== null && listed.length === 0 && (
            <p id={`${id}-contract-empty-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
              {loadError ?? t('materials.noActiveContracts', 'This client has no active contracts. The material is recorded without a contract.')}
            </p>
          )}
        </div>
      )}
    </>
  );
}
