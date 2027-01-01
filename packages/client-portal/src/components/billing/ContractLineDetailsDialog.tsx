'use client';

import React, { useMemo } from 'react';
import { effectiveBillingCadence } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import type { IClientContractLine } from '@alga-psa/types';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Badge } from '@alga-psa/ui/components/Badge';
import { X, Package } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatBilledCadence } from './billedCadenceLabel';

interface ContractLineDetailsDialogProps {
  contractLine: IClientContractLine | null;
  isOpen: boolean;
  onClose: () => void;
  formatCurrency?: (amount: number, currencyCode?: string) => string;
  formatDate: (date: string | { toString(): string } | undefined | null) => string;
};

const ContractLineDetailsDialog: React.FC<ContractLineDetailsDialogProps> = React.memo(({
  contractLine,
  isOpen,
  onClose,
  formatCurrency,
  formatDate
}) => {
  const { t } = useTranslation('features/billing');
  const { money } = useCurrencyFormat();
  // Default formatter: minor units through the tenant's locale + currency
  // (a prop default can't call hooks).
  const fmt = formatCurrency ?? ((amount: number, currencyCode?: string) => money(amount, currencyCode));
  const { t: tCommon } = useTranslation('common');
  // Loading state when contract line is null but dialog is open
  const isLoading = isOpen && !contractLine;

  // What the customer is billed on: a line that follows the client's billing
  // schedule bills once per client period whatever its own frequency says (the
  // engine never reads that column), so the stored value is not the period.
  const billedCadence =
    effectiveBillingCadence(contractLine ?? {}, contractLine?.client_billing_cycle) ?? 'monthly';
  const cadenceOwnerLabel = contractLine?.cadence_owner === 'contract'
    ? t('contractLine.cadenceOwnerContract', 'Contract anniversary')
    : t('contractLine.cadenceOwnerClient', 'Client billing schedule');
  const billingTimingLabel = contractLine?.billing_timing === 'advance'
    ? t('contractLine.billingTimingAdvance', 'Advance')
    : contractLine?.billing_timing === 'arrears'
      ? t('contractLine.billingTimingArrears', 'Arrears')
      : null;
  const cadenceOwnerDescription = contractLine?.cadence_owner === 'contract'
    ? t(
      'contractLine.cadenceOwnerContractDescription',
      'Recurring service periods follow the contract anniversary cadence for this line.'
    )
    : t(
      'contractLine.cadenceOwnerClientDescription',
      'Recurring service periods follow the client billing schedule for this line.'
    );

  // Memoize the contract line details content to prevent unnecessary re-renders
  const contractLineContent = useMemo(() => {
    if (!contractLine) return null;
    
    return (
      <div className="space-y-block">
        <div className="grid grid-cols-2 gap-block">
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.name')}</p>
            <p className="mt-fact">{contractLine.contract_line_name}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.frequency')}</p>
            <p className="mt-fact">{formatBilledCadence(t, billedCadence)}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.startDate')}</p>
            <p className="mt-fact">{formatDate(contractLine.start_date)}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.endDate')}</p>
            <p className="mt-fact">{contractLine.end_date ? formatDate(contractLine.end_date) : t('contractLine.noEndDate')}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.status')}</p>
            <Badge variant={contractLine.is_active ? 'success' : 'error'} className="mt-1">
              {contractLine.is_active ? tCommon('common.active') : tCommon('common.inactive')}
            </Badge>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-500">{t('contractLine.cadenceOwner', 'Cadence owner')}</p>
            <p className="mt-fact">{cadenceOwnerLabel}</p>
          </div>
          {billingTimingLabel ? (
            <div>
              <p className="text-sm font-medium text-gray-500">{t('contractLine.billingTiming', 'Billing timing')}</p>
              <p className="mt-fact">{billingTimingLabel}</p>
            </div>
          ) : null}
          {contractLine.custom_rate !== undefined && (
            <div>
              <p className="text-sm font-medium text-gray-500">{t('contractLine.customRate')}</p>
              <p className="mt-fact">{fmt(contractLine.custom_rate, contractLine.currency_code)}</p>
            </div>
          )}
          {(contractLine.service_category_name || contractLine.service_category) && (
            <div>
              <p className="text-sm font-medium text-gray-500">{t('contractLine.serviceCategory')}</p>
              <p className="mt-fact">{contractLine.service_category_name || contractLine.service_category}</p>
            </div>
          )}
        </div>

        <div className="mt-block">
          <p className="text-sm text-gray-500">
            {t('contractLine.statusDescription', {
              status: contractLine.is_active ? tCommon('common.active').toLowerCase() : tCommon('common.inactive').toLowerCase(),
              expiry: contractLine.end_date ? t('contractLine.expiresOn', { date: formatDate(contractLine.end_date) }) : t('contractLine.noExpiry')
            })}
          </p>
          <p className="mt-fact text-sm text-gray-500">{cadenceOwnerDescription}</p>
        </div>
      </div>
    );
  }, [billingTimingLabel, cadenceOwnerDescription, cadenceOwnerLabel, contractLine, formatCurrency, formatDate]);

  // Loading skeleton for when contract line is being fetched
  const loadingSkeleton = (
    <div className="space-y-block">
      <div className="grid grid-cols-2 gap-block">
        {[...Array(6)].map((_, i) => (
          <div key={i}>
            <Skeleton className="h-4 w-24 mb-1" />
            <Skeleton className="h-6 w-32" />
          </div>
        ))}
      </div>
      
      <div>
        <Skeleton className="h-4 w-full mt-block" />
      </div>
    </div>
  );
  
  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('contractLine.detailsTitle')}
      data-automation-id="contract-line-details-dialog"
      footer={
        <div className="flex justify-end space-x-toolbar">
          <Button id="close-contract-line-dialog-button" variant="outline" onClick={onClose}>
            <X className="mr-toolbar h-4 w-4" />
            {tCommon('common.close')}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <div data-automation-id="contract-line-details-content">
          {isLoading ? loadingSkeleton : contractLineContent}
        </div>
      </DialogContent>
    </Dialog>
  );
});

// Add display name for debugging
ContractLineDetailsDialog.displayName = 'ContractLineDetailsDialog';

export default ContractLineDetailsDialog;
