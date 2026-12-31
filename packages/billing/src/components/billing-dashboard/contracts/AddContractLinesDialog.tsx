'use client';

import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { copyPresetToContractLine } from '@alga-psa/billing/actions/contractLinePresetActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  ClientCadenceCycleUnavailableNotice,
  useClientCadenceFrequencyIntentMessage,
} from './ClientCadenceFrequencyNotice';
import { ContractLinePresetPicker } from './ContractLinePresetPicker';
import { DivergentPresetFrequencyChoice, divergentPresetFrequencyBlocker } from './DivergentPresetFrequencyChoice';
import { useContractLinePresetSelection } from './useContractLinePresetSelection';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface AddContractLinesDialogProps {
  isOpen: boolean;
  onClose: () => void;
  contractId: string;
  onAdd: () => Promise<void>;
  currencyCode: string;
  /** The contract's client, or null when none is assigned; tells a missing cycle apart from a missing client. */
  clientId?: string | null;
  /** `clients.billing_cycle` of the contract's client; drives the frequency choice. */
  clientBillingCycle?: string | null;
  /** True while the owning client's schedule fetch is still outstanding. */
  isClientBillingCycleLoading?: boolean;
}

export const AddContractLinesDialog: React.FC<AddContractLinesDialogProps> = ({
  isOpen,
  onClose,
  contractId,
  onAdd,
  currencyCode,
  clientId = null,
  clientBillingCycle,
  isClientBillingCycleLoading = false,
}) => {
  const { t } = useTranslation('msp/contracts');
  const intentMessage = useClientCadenceFrequencyIntentMessage();
  const [isAdding, setIsAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The frequency choice is settled before the first copy, so Add stays
  // disabled while a client's cycle is still missing. Settled and still
  // unreadable means the reason has to be on the screen, not just a greyed-out
  // button.
  //
  // A contract with NO client assigned is not that case: there is no schedule
  // for a preset frequency to diverge from, nothing to decide here, and the copy
  // keeps the preset's own frequency (`resolveClientCadenceFrequencyIntent`
  // returns `ok-client-cycle` for a null cycle). Gating on the cycle there would
  // disable Add for good and blame a billing permission no administrator can
  // grant, because no client exists to be permitted to.
  const hasClient = !!clientId;
  const isClientCycleUnreadable = hasClient && !clientBillingCycle && !isClientBillingCycleLoading;
  const awaitsClientCycle = hasClient && !clientBillingCycle;

  const presetSelection = useContractLinePresetSelection({
    frequencyApprovalContext: JSON.stringify([contractId, clientBillingCycle]),
    onActionError: setError,
    onLoadError: () => setError(t('addLines.errors.failedToLoadPresets', {
      defaultValue: 'Failed to load contract line presets.',
    })),
    onDetailsError: () => setError(t('addLines.errors.failedToLoadPresetDetails', {
      defaultValue: 'Failed to load preset details.',
    })),
  });
  const { selectedPresetIds, buildPresetOverrides, reset: resetPresetSelection } = presetSelection;

  // Load contract line presets when dialog opens
  useEffect(() => {
    if (isOpen) {
      setError(null);
      void presetSelection.loadPresets();
    } else {
      // Reset state when dialog closes
      resetPresetSelection();
      setError(null);
    }
  }, [isOpen]);

  /** Show what did get committed; a failed refresh must not replace the reported error. */
  const refreshAfterPartialAdd = async () => {
    try {
      await onAdd();
    } catch (refreshError) {
      console.error('Error refreshing contract lines after a partial add:', refreshError);
    }
  };

  const handleAdd = async () => {
    if (selectedPresetIds.size === 0 || awaitsClientCycle) return;

    // Presets are copied in parallel, each in its own transaction, so a refusal
    // during the copy would add some and not others. Ask before the first write.
    const divergentBlocker = divergentPresetFrequencyBlocker(presetSelection, clientBillingCycle);
    if (divergentBlocker) {
      setError(`${divergentBlocker.presetName}: ${intentMessage(divergentBlocker.intent)}`);
      return;
    }

    setIsAdding(true);
    setError(null);
    try {
      // Add each selected preset to the contract
      const results = await Promise.all(
        Array.from(selectedPresetIds).map(presetId =>
          copyPresetToContractLine(contractId, presetId, buildPresetOverrides(presetId))
        )
      );
      const expectedError = results.find(isReturnedActionError);
      if (expectedError) {
        setError(getErrorMessage(expectedError));
        // Each copy is its own transaction, so the ones that succeeded are
        // already committed. Refresh anyway, or the failure is reported over a
        // stale list and a retry adds the committed lines a second time.
        await refreshAfterPartialAdd();
        return;
      }

      await onAdd();
      onClose();
    } catch (error) {
      console.error('Error adding contract line presets:', error);
      setError(t('addLines.errors.failedToAddPresets', {
        defaultValue: 'Failed to add selected presets.',
      }));
      await refreshAfterPartialAdd();
    } finally {
      setIsAdding(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('addLines.title', { defaultValue: 'Add contract lines from presets' })}
      className="max-w-4xl"
      footer={(
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="cancel-add-contract-lines"
            variant="outline"
            onClick={onClose}
            disabled={isAdding}
          >
            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="confirm-add-contract-lines"
            onClick={handleAdd}
            disabled={selectedPresetIds.size === 0 || isAdding || awaitsClientCycle}
          >
            {isAdding
              ? t('addLines.actions.adding', { defaultValue: 'Adding...' })
              : selectedPresetIds.size === 1
              ? t('addLines.actions.addSingle', { defaultValue: 'Add ({{count}}) preset', count: selectedPresetIds.size })
              : t('addLines.actions.addPlural', { defaultValue: 'Add ({{count}}) presets', count: selectedPresetIds.size })}
          </Button>
        </div>
      )}
    >
      <DialogContent className="flex flex-col">
        <div className="space-y-field flex flex-col h-full">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {isClientCycleUnreadable ? (
            <ClientCadenceCycleUnavailableNotice automationId="add-contract-lines-client-cycle-unavailable" />
          ) : null}
          <ContractLinePresetPicker
            selection={presetSelection}
            currencyCode={currencyCode}
            typeFilterId="preset-type-filter"
            resetFiltersId="clear-contract-line-filters"
            filtersClassName="flex flex-wrap items-center gap-toolbar shrink-0"
            listClassName="flex-1 overflow-y-auto border rounded-md space-y-fact max-h-[50vh]"
            labels={{
              searchPlaceholder: t('addLines.filters.searchPlaceholder', { defaultValue: 'Search presets...' }),
              noneAvailable: t('addLines.empty.noneAvailable', {
                defaultValue: 'No contract line presets available.',
              }),
              noMatches: t('addLines.empty.noMatches', { defaultValue: 'No presets match your search.' }),
            }}
          />

          <DivergentPresetFrequencyChoice
            presetSelection={presetSelection}
            clientBillingCycle={clientBillingCycle}
            currencyCode={currencyCode}
          />

          {/* Selected count */}
          {selectedPresetIds.size > 0 && (
            <div className="text-sm text-blue-600 font-medium">
              {selectedPresetIds.size === 1
                ? t('addLines.selection.selectedSingle', {
                  defaultValue: '{{count}} preset selected',
                  count: selectedPresetIds.size,
                })
                : t('addLines.selection.selectedPlural', {
                  defaultValue: '{{count}} presets selected',
                  count: selectedPresetIds.size,
                })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
