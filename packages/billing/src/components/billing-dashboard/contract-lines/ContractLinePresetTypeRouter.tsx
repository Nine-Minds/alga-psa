// server/src/components/billing-dashboard/contract-lines/ContractLinePresetTypeRouter.tsx
'use client'

import React, { useState, useEffect, useCallback } from 'react';
import { AlertCircle } from 'lucide-react';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getContractLinePresetById } from '@alga-psa/billing/actions/contractLinePresetActions';
import { IContractLinePreset } from '@alga-psa/types';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// Import the specialized components
import { FixedPresetConfiguration } from './FixedContractLinePresetConfiguration';
import { HourlyPresetConfiguration } from './HourlyContractLinePresetConfiguration';
import { UsagePresetConfiguration } from './UsageContractLinePresetConfiguration';

interface PresetTypeRouterProps {
  presetId: string;
  /** The back control of the page; the preset's title row shows it first. */
  back?: React.ReactNode;
}

export function PresetTypeRouter({ presetId, back }: PresetTypeRouterProps) {
  const { t } = useTranslation('msp/contract-lines');
  const [presetType, setPresetType] = useState<IContractLinePreset['contract_line_type'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchPresetType = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const preset = await getContractLinePresetById(presetId);
      if (isReturnedActionError(preset)) {
        setError(getErrorMessage(preset));
        return;
      }
      if (preset) {
        setPresetType(preset.contract_line_type);
      } else {
        setError(t('router.preset.notFound', {
          defaultValue: 'Contract line preset with ID {{id}} not found.',
          id: presetId,
        }));
      }
    } catch (err) {
      console.error(`Error fetching contract line preset type for ID ${presetId}:`, err);
      setError(t('router.preset.loadFailed', {
        defaultValue: 'Failed to load contract line preset details.',
      }));
    } finally {
      setLoading(false);
    }
  }, [presetId, t]);

  useEffect(() => {
    fetchPresetType();
  }, [fetchPresetType]);

  if (loading) {
    return (
      <div className="flex justify-center items-center p-empty">
        <LoadingIndicator
          spinnerProps={{ size: 'sm' }}
          text={t('router.preset.loading', { defaultValue: 'Loading contract line preset...' })}
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-start gap-block">
        {back}
        <Alert variant="destructive" className="min-w-0 flex-1">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      </div>
    );
  }

  switch (presetType) {
    case 'Fixed':
      return <FixedPresetConfiguration presetId={presetId} back={back} />;
    case 'Hourly':
      return <HourlyPresetConfiguration presetId={presetId} back={back} />;
    case 'Usage':
      return <UsagePresetConfiguration presetId={presetId} back={back} />;
    default:
      return (
        <div className="flex items-start gap-block">
          {back}
          <Alert variant="destructive" className="min-w-0 flex-1">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {t('router.preset.unsupportedType', {
                defaultValue: 'Unknown or unsupported contract line preset type: {{type}}',
                type: presetType ?? '',
              })}
            </AlertDescription>
          </Alert>
        </div>
      );
  }
}

export const ContractLinePresetTypeRouter = PresetTypeRouter;

export default PresetTypeRouter;
