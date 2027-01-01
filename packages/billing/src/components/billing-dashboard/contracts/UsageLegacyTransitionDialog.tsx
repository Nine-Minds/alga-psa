'use client';

import React, { useEffect, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { flushSync } from 'react-dom';
import { Form, type FormHandle } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { getNextContractServiceBoundary, setUsageMeasurementMode } from '@alga-psa/billing/actions/contractLineSemanticsActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getActionErrorMessageKey,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type UsageLegacyTransitionMode = 'recurring_seats' | 'period_count';

interface UsageLegacyTransitionDialogProps {
  isOpen: boolean;
  mode: UsageLegacyTransitionMode;
  serviceName: string;
  /** Stored legacy quantity. Reference only — it has never billed and is not confirmed. */
  legacyQuantity: number;
  /** Stored rate in cents, or null when the service has none. */
  legacyRateCents: number | null;
  configId: string | null;
  contractLineId: string;
  serviceId: string;
  formatCurrencyCents: (cents: number | null) => string;
  onClose: () => void;
  /** Called after a transition was actually persisted, so the caller can reload. */
  onTransitioned: () => void;
}

/**
 * Review step for moving a legacy Usage configuration onto explicit semantics.
 *
 * Opening or cancelling this dialog writes nothing: the legacy quantity and
 * rate are shown as unconfirmed reference data, and only the confirm button
 * calls a server action. "Report a period count" switches the measurement mode
 * through the guarded semantics action (which refuses conversions that would
 * orphan unbilled entries and explains why). "Set up recurring seats" needs a
 * Fixed line with unit pricing — a different agreement shape — so it explains
 * the move and hands off to the contract-line authoring flow rather than
 * silently creating a billable configuration here.
 */
export const UsageLegacyTransitionDialog: React.FC<UsageLegacyTransitionDialogProps> = ({
  isOpen,
  mode,
  serviceName,
  legacyQuantity,
  legacyRateCents,
  configId,
  contractLineId,
  serviceId,
  formatCurrencyCents,
  onClose,
  onTransitioned,
}) => {
  const { t } = useTranslation('msp/contracts');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [effectiveBoundary, setEffectiveBoundary] = useState('');
  const [boundaryLoading, setBoundaryLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const form = React.useRef<FormHandle>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const pending = React.useRef(false);
  const boundaryFailure = t('contractOverview.legacyTransition.errors.boundaryLoadFailed', {
    defaultValue: 'Could not load the effective boundary.',
  });
  const transitionFailure = t('contractOverview.legacyTransition.errors.failed', {
    defaultValue: 'Could not change how this service is measured.',
  });

  useEffect(() => {
    if (!isOpen || mode !== 'period_count') return;
    let active = true;
    setError(null);
    setEffectiveBoundary('');
    setDateError(null);
    setBoundaryLoading(true);
    void getNextContractServiceBoundary(contractLineId).then((result: unknown) => {
      if (!active) return;
      if (typeof result === 'string') setEffectiveBoundary(result);
      else if (result) {
        const key = getActionErrorMessageKey(result);
        const message = isActionPermissionError(result) ? result.permissionError
          : isActionMessageError(result) ? result.actionError : boundaryFailure;
        setError(key ? t(key, { defaultValue: message }) : message);
      }
    }).catch(() => {
      if (active) setError(boundaryFailure);
    }).finally(() => {
      if (active) setBoundaryLoading(false);
    });
    return () => { active = false; };
  }, [isOpen, mode, contractLineId, boundaryFailure]);

  const handleReportPeriodCount = async () => {
    if (!isOpen || mode !== 'period_count' || boundaryLoading || pending.current) return;
    if (!configId) {
      setError(t('contractOverview.legacyTransition.errors.missingConfiguration', {
        defaultValue: 'This service has no saved configuration to convert. Refresh and try again.',
      }));
      return;
    }
    pending.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      const result = await setUsageMeasurementMode({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        measurement_mode: 'period_total',
        ...(effectiveBoundary ? {effective_period_start: effectiveBoundary} : {}),
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        const key = getActionErrorMessageKey(result);
        const reason = isActionMessageError(result) ? result.actionError : result.permissionError;
        const message = key ? t(key, { defaultValue: reason }) : reason;
        if (key?.startsWith('msp/contracts:contractOverview.legacyTransition.errors.date')) {
          flushSync(() => setDateError(message));
          form.current?.check();
        } else {
          setError(message);
        }
        return;
      }
      onTransitioned();
      onClose();
    } catch {
      setError(transitionFailure);
    } finally {
      pending.current = false;
      setIsSubmitting(false);
    }
  };

  const title = mode === 'recurring_seats'
    ? t('contractOverview.legacyTransition.recurringSeats.title', {
        defaultValue: 'Set up recurring seats',
      })
    : t('contractOverview.legacyTransition.periodCount.title', {
        defaultValue: 'Report a period count',
      });

  const content = (
    <>
      <p className="text-sm text-muted-foreground">{serviceName}</p>

      <div
        className="rounded border border-dashed border-[rgb(var(--color-border-300))] p-tile text-sm"
        data-testid="legacy-transition-reference"
      >
        <p className="font-medium">
          {t('contractOverview.legacyTransition.referenceHeading', {
            defaultValue: 'Unconfirmed reference from the previous configuration',
          })}
        </p>
        <p className="text-muted-foreground mt-fact">
          {t('contractOverview.legacyTransition.referenceQuantity', {
            defaultValue: 'Previously configured quantity: {{count}}',
            count: legacyQuantity,
          })}
          {legacyRateCents != null && (
            <>
              {' · '}
              {t('contractOverview.legacyTransition.referenceRate', {
                defaultValue: 'Saved rate: {{rate}}',
                rate: formatCurrencyCents(legacyRateCents),
              })}
            </>
          )}
        </p>
        <p className="text-muted-foreground mt-fact">
          {t('contractOverview.legacyTransition.referenceCaveat', {
            defaultValue:
              'These values have never billed. Nothing here is saved or charged until you confirm the values yourself in the flow below.',
          })}
        </p>
      </div>

      {mode === 'recurring_seats' ? (
        <div className="space-y-text text-sm" data-testid="legacy-transition-recurring-seats">
          <p>
            {t('contractOverview.legacyTransition.recurringSeats.explanation', {
              defaultValue:
                'Recurring seats bill quantity × unit rate every period without usage records, so they live on a Fixed contract line priced by recurring seats/units — not on this Usage line.',
            })}
          </p>
          <p>
            {t('contractOverview.legacyTransition.recurringSeats.manualHandoff', {
              defaultValue:
                'Go to Contract lines → Add custom line, choose Fixed, add this service, and select “Recurring seats/units”. Review the quantity, unit rate and billing schedule before saving. This creates a separate recurring commitment; it does not convert or close this Usage service. Coordinate its start with the end of usage billing and review outstanding usage before enabling both for the same period.',
            })}
          </p>
        </div>
      ) : (
        <>
          <FormField
            error={dateError}
            label={t('contractOverview.legacyTransition.effectiveFrom', {defaultValue: 'Measurement change effective from'})}
          >
            <DatePicker
              id="usage-legacy-effective-boundary"
              clearable
              value={dateFromString(effectiveBoundary)}
              onChange={(date) => {
                setDateError(null);
                setEffectiveBoundary(dateToString(date));
              }}
              disabled={boundaryLoading || isSubmitting}
            />
          </FormField>
          <p className="text-sm text-muted-foreground">
            {t('contractOverview.legacyTransition.periodCount.explanation', {
              defaultValue:
                'Reporting a period count switches this service to one replaceable count per service period: correcting 10 to 12 bills 12, never 22, and the minimum applies once. The next period starts unreported — no count carries forward.',
            })}
          </p>
          <p className="text-sm text-muted-foreground">
            {t('contractOverview.legacyTransition.periodCount.nextStep', {
              defaultValue:
                'Confirming changes only how this service is measured from the next unbilled service period. Existing entries stay additive, and no count is created — report the count for the period in Usage tracking afterwards.',
            })}
          </p>
        </>
      )}
    </>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      footer={
        mode !== 'period_count' ? undefined : (
          <FormActions
            id="usage-legacy-transition"
            saveId="usage-legacy-transition-confirm"
            mode="create"
            saveLabel={t('contractOverview.legacyTransition.actions.confirmPeriodCount', {
              defaultValue: 'Switch to period counts',
            })}
            isSaving={isSubmitting}
            saveDisabled={boundaryLoading}
            onCancel={onClose}
            form="usage-legacy-transition-form"
          />
        )
      }
    >
      {mode === 'period_count' ? (
        <Form ref={form} id="usage-legacy-transition-form" onSubmit={handleReportPeriodCount} error={error}>
          {content}
        </Form>
      ) : (
        <div className="space-y-field">{content}</div>
      )}
    </Dialog>
  );
};

export default UsageLegacyTransitionDialog;
