'use client';

import React, { useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketMaterialBillingMode } from '@alga-psa/types';
import { MATERIAL_CONTRACT_UNAVAILABLE_KEY, MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE } from '../../lib/ticketMaterialErrors';
import type { listClientActiveContractsForMaterial } from '../../actions/materialCatalogActions';
import { useMaterialLookup } from './useMaterialLookup';

export type LoadMaterialContracts = () => ReturnType<typeof listClientActiveContractsForMaterial>;
type StoredContract = { contract_id: string; contract_name?: string | null };

const NO_CONTRACT = '__none__';

/** Zero-rate modes are never invoiced, so their price is fixed at zero. */
export const isZeroRateMaterialMode = (mode: TicketMaterialBillingMode) => mode !== 'billable';

export function useMaterialContractSelection(
  billingMode: TicketMaterialBillingMode,
  loadContracts?: LoadMaterialContracts,
  storedContract?: StoredContract | null,
) {
  const { t } = useTranslation('features/tickets');
  const covered = billingMode === 'contract_covered';
  const { result, retry } = useMaterialLookup(covered ? loadContracts : undefined);
  const [selection, setSelection] = useState<{ scope: typeof loadContracts; id: string }>();
  // The loader is bound to the client. Derive the selection in render so a client
  // change invalidates it before effects run and before either action can submit.
  const chosenId = selection && selection.scope === loadContracts ? selection.id : storedContract?.contract_id ?? '';
  const listed = result.status === 'ready' ? result.data : [];
  const keepsStoredContract = chosenId !== '' && chosenId === storedContract?.contract_id;
  const contractId = keepsStoredContract || listed.some((contract) => contract.contract_id === chosenId) ? chosenId : '';

  return {
    canChoose: Boolean(loadContracts),
    canSubmit: result.status !== 'loading' || keepsStoredContract,
    status: result.status,
    listed,
    storedContract,
    contractId: covered ? contractId : '',
    select: (id: string) => setSelection({ scope: loadContracts, id }),
    recoverFromRejection: (error: unknown) => {
      if (getActionErrorMessageKey(error) !== MATERIAL_CONTRACT_UNAVAILABLE_KEY) return undefined;
      setSelection((current) => current === selection ? { scope: loadContracts, id: '' } : current);
      retry();
      return t('errors.material.contractUnavailable', MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE);
    },
  };
}

/**
 * Billing mode and covering-contract pickers shared by the add-material form and the
 * edit dialog. The contract picker only appears for "Covered by contract"; contracts load
 * lazily from `loadContracts`, and the edit dialog passes the stored contract name so a
 * since-expired contract still shows by name.
 */
export default function TicketMaterialBillingFields({
  id, billingMode, onBillingModeChange, contractSelection, disabled,
}: {
  id: string;
  billingMode: TicketMaterialBillingMode;
  onBillingModeChange: (mode: TicketMaterialBillingMode) => void;
  contractSelection: ReturnType<typeof useMaterialContractSelection>;
  disabled?: boolean;
}) {
  const { t } = useTranslation('features/tickets');
  const covered = billingMode === 'contract_covered';
  const { canChoose, contractId, listed, select, status, storedContract } = contractSelection;

  const modeOptions = [
    { value: 'billable', label: t('materials.billingModeBillable', 'Billable') },
    { value: 'non_billable', label: t('materials.billingModeNonBillable', 'Non-billable') },
    ...(canChoose || covered
      ? [{ value: 'contract_covered', label: t('materials.billingModeContractCovered', 'Covered by contract') }]
      : []),
  ];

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
            disabled={disabled || status === 'loading'}
            onValueChange={(value) => select(value === NO_CONTRACT ? '' : value)}
          />
          {(status === 'failed' || (status === 'ready' && listed.length === 0)) && (
            <p id={`${id}-contract-empty-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
              {status === 'failed'
                ? t('materials.contractsLoadError', 'Unable to load contracts.')
                : t('materials.noActiveContracts', 'This client has no active contracts. The material is recorded without a contract.')}
            </p>
          )}
        </div>
      )}
    </>
  );
}
