'use client';

import React, { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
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
  const [stored] = useState({ scope: loadContracts, contract: storedContract });
  const scopedStored = stored.scope === loadContracts ? stored.contract : undefined;
  const [selection, setSelection] = useState<{ scope: typeof loadContracts; contract: StoredContract | null }>();
  // Draft intent belongs to the client, independently of lookup status. In
  // particular, loading/failure must never turn a chosen contract into a clear.
  const chosen = selection && selection.scope === loadContracts ? selection.contract : scopedStored;
  const contractId = chosen?.contract_id ?? '';
  const listed = result.status === 'ready' ? result.data : [];
  const keepsStoredContract = contractId !== '' && contractId === scopedStored?.contract_id;
  const listedContract = listed.find((contract) => contract.contract_id === contractId);
  const canSubmit = !covered || keepsStoredContract
    || (result.status === 'ready' && (!contractId || Boolean(listedContract)));

  return {
    canChoose: Boolean(loadContracts),
    canSubmit,
    status: result.status,
    listed,
    selectedContract: chosen,
    contractId: covered ? contractId : '',
    retry,
    select: (id: string) => setSelection({ scope: loadContracts, contract: id
      ? listed.find((contract) => contract.contract_id === id) ?? (chosen?.contract_id === id ? chosen : { contract_id: id })
      : null }),
    recoverFromRejection: (error: unknown) => {
      if (getActionErrorMessageKey(error) !== MATERIAL_CONTRACT_UNAVAILABLE_KEY) return undefined;
      setSelection((current) => current === selection ? { scope: loadContracts, contract: null } : current);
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
  const { canChoose, contractId, listed, select, status, selectedContract, retry, canSubmit } = contractSelection;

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
    ...(selectedContract && selectedContract.contract_name && !listed.some((c) => c.contract_id === selectedContract.contract_id)
      ? [{ value: selectedContract.contract_id, label: selectedContract.contract_name }]
      : []),
  ];

  return (
    <>
      <div className="space-y-2">
        <CustomSelect
          id={`${id}-billing-mode-select`}
          label={t('materials.billingMode', 'Billing mode')}
          options={modeOptions}
          value={billingMode}
          disabled={disabled}
          onValueChange={(value) => onBillingModeChange(value as TicketMaterialBillingMode)}
        />
      </div>
      {covered && (
        <div className="space-y-2">
          <CustomSelect
            id={`${id}-contract-select`}
            label={t('materials.contract', 'Contract')}
            options={contractOptions}
            value={contractId || NO_CONTRACT}
            customStyles={{
              trigger: 'min-h-9 h-auto py-1.5 [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere]',
              content: 'max-w-[var(--radix-select-content-available-width)]',
              item: 'whitespace-normal [overflow-wrap:anywhere]',
            }}
            disabled={disabled || status === 'loading'}
            onValueChange={(value) => select(value === NO_CONTRACT ? '' : value)}
          />
          {status === 'failed' && <Button id={`${id}-contract-retry-button`} type="button" variant="outline" disabled={disabled}
            onClick={retry}>{t('catalogFilter.retry', 'Retry')}</Button>}
          {(status === 'failed' || (status === 'ready' && (!canSubmit || (listed.length === 0 && !contractId)))) && (
            <p id={`${id}-contract-empty-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
              {status === 'failed'
                ? t('materials.contractsLoadError', 'Unable to load contracts.')
                : !canSubmit ? t('errors.material.contractUnavailable', MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE)
                  : t('materials.noActiveContracts', 'This client has no active contracts. The material is recorded without a contract.')}
            </p>
          )}
        </div>
      )}
    </>
  );
}
