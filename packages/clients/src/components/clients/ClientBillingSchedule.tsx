'use client'

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Info } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { BillingCycleType } from '@alga-psa/types';
// Import the constant from its specific client-safe module, not the
// '@alga-psa/shared/billingClients' barrel: the barrel `export *`s server-only
// data-access modules (which import @alga-psa/db -> knex/secrets), which would
// pull the server chain into this client component's browser bundle.
import { CLIENT_CADENCE_SCHEDULE_CONTEXT } from '@alga-psa/shared/billingClients/clientCadenceScheduleContext';
import { cadenceNamesMatch } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import type { ProfileOwnCycle } from '@alga-psa/shared/billingClients/billingProfileCadence';
import { getClientBillingProfileCycles } from '../../actions/clientBillingProfileActions';
import {
  createNextBillingCycleAsync,
  getClientBillingCycleAnchorAsync,
  previewBillingHistoryBootstrapAsync,
  previewBillingPeriodsForScheduleAsync,
  updateClientBillingScheduleAsync
} from '../../lib/billingHelpers';
import { consumeInitial } from '../../lib/consumeInitial';

import type { ClientCadenceChangePreview } from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import { useOptionalClientCrossFeature } from '../../context/ClientCrossFeatureContext';
import { ClientCadenceFinancialPreview } from './ClientCadenceFinancialPreview';

// Local type definition to avoid circular dependency
interface BillingCyclePeriodPreview {
  periodStartDate: string;
  periodEndDate: string;
}
import type { ISO8601String } from '@alga-psa/types';
import type { ClientCadenceScheduleContext } from '@alga-psa/shared/billingClients';
import type { BillingHistoryBootstrapPreview } from '@alga-psa/shared/billingClients';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const BILLING_CYCLE_OPTIONS: BillingCycleType[] = [
  'weekly',
  'bi-weekly',
  'monthly',
  'quarterly',
  'semi-annually',
  'annually',
];

const MONTH_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 7] as const;

type AnchorDraft = {
  dayOfMonth: number | null;
  monthOfYear: number | null;
  dayOfWeek: number | null;
  referenceDate: string | null; // YYYY-MM-DD
};

/** English fallback for a cycle name, shared by the picker and the copy below. */
function cycleLabelFallback(cycle: BillingCycleType): string {
  if (cycle === 'bi-weekly') return 'Bi-weekly';
  if (cycle === 'semi-annually') return 'Semi-annually';
  return cycle.charAt(0).toUpperCase() + cycle.slice(1);
}

function defaultAnchorDraftForCycle(billingCycle: BillingCycleType): AnchorDraft {
  switch (billingCycle) {
    case 'weekly':
    case 'bi-weekly':
      return { dayOfMonth: null, monthOfYear: null, dayOfWeek: null, referenceDate: null };
    case 'monthly':
      return { dayOfMonth: 1, monthOfYear: null, dayOfWeek: null, referenceDate: null };
    case 'quarterly':
    case 'semi-annually':
    case 'annually':
      return { dayOfMonth: 1, monthOfYear: 1, dayOfWeek: null, referenceDate: null };
  }
}

import { useClientBillingWritePermissions } from './useClientBillingWritePermissions';

export function ClientBillingSchedule(props: {
  clientId: string;
  /** Preloaded by the billing-setup bundle; absent = fetch. */
  initialConfig?: Awaited<ReturnType<typeof getClientBillingCycleAnchorAsync>>;
  /** Likewise preloaded; read again whenever `profilesVersion` changes. */
  initialProfileCycles?: ProfileOwnCycle[];
  profilesVersion?: number;
  /** Without billing:update the schedule is shown but cannot be edited. */
  readOnly?: boolean;
}): React.JSX.Element {
  const { clientId, profilesVersion = 0, readOnly = false } = props;
  const initialConfigRef = React.useRef(props.initialConfig);
  const { canUpdateBilling, canCreateCycle } = useClientBillingWritePermissions(clientId);
  const initialProfileCyclesRef = React.useRef(props.initialProfileCycles);
  const { t } = useTranslation('msp/clients');

  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  // Cadence-change impact preview: shown before the change is applied.
  const previewChange = useOptionalClientCrossFeature()?.previewClientCadenceChange;
  const [cadenceImpact, setCadenceImpact] = useState<ClientCadenceChangePreview | null>(null);
  const [acknowledgedImpact, setAcknowledgedImpact] = useState<ClientCadenceChangePreview | null>(null);
  const impactRequestId = useRef(0);
  const needsAcknowledgement = Boolean(cadenceImpact?.requiresAcknowledgement && acknowledgedImpact !== cadenceImpact);
  const [loadingImpact, setLoadingImpact] = useState(false);
  const [creatingCycle, setCreatingCycle] = useState(false);
  const [preview, setPreview] = useState<BillingCyclePeriodPreview[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewReferenceDate, setPreviewReferenceDate] = useState<ISO8601String | null>(null);
  const [billingHistoryStartDate, setBillingHistoryStartDate] = useState<string | null>(null);
  const [bootstrapPreview, setBootstrapPreview] = useState<BillingHistoryBootstrapPreview | null>(null);
  const [bootstrapPreviewLoading, setBootstrapPreviewLoading] = useState(false);
  const previewRequestIdRef = useRef(0);
  const bootstrapPreviewRequestIdRef = useRef(0);
  const [cadenceContext, setCadenceContext] = useState<ClientCadenceScheduleContext>(CLIENT_CADENCE_SCHEDULE_CONTEXT);
  const [profileCycles, setProfileCycles] = useState<ProfileOwnCycle[]>(props.initialProfileCycles ?? []);

  const [billingCycle, setBillingCycle] = useState<BillingCycleType>('monthly');
  const [anchorDraft, setAnchorDraft] = useState<AnchorDraft>(defaultAnchorDraftForCycle('monthly'));

  const billingCycleOptions = useMemo(
    () =>
      BILLING_CYCLE_OPTIONS.map((value) => ({
        value,
        label: t(`clientBillingSchedule.cycleOptions.${value}`, {
          defaultValue: cycleLabelFallback(value)
        })
      })),
    [t]
  );

  const formatCycleName = (cycle: BillingCycleType) =>
    t(`clientBillingSchedule.cycleOptions.${cycle}`, { defaultValue: cycleLabelFallback(cycle) });

  const monthOptions = useMemo(
    () =>
      MONTH_OPTIONS.map((value) => ({
        value: String(value),
        label: t(`clientBillingSchedule.months.${value}`, {
          defaultValue: new Date(Date.UTC(2020, value - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
        })
      })),
    [t]
  );

  const weekdayOptions = useMemo(
    () =>
      WEEKDAY_OPTIONS.map((value) => ({
        value: String(value),
        label: t(`clientBillingSchedule.weekdays.${value}`, {
          defaultValue: new Date(Date.UTC(2020, 0, value + 5)).toLocaleString('en-US', { weekday: 'long', timeZone: 'UTC' })
        })
      })),
    [t]
  );

  const scheduleSummary = useMemo(() => {
    switch (billingCycle) {
      case 'weekly':
        return anchorDraft.dayOfWeek
          ? t('clientBillingSchedule.summary.weeklyAnchored', {
              defaultValue: 'Weekly (weekday={{dayOfWeek}})',
              dayOfWeek: anchorDraft.dayOfWeek
            })
          : t('clientBillingSchedule.weeklyRolling', { defaultValue: 'Weekly (rolling)' });
      case 'bi-weekly':
        return anchorDraft.referenceDate
          ? t('clientBillingSchedule.summary.biWeeklyAnchored', {
              defaultValue: 'Bi-weekly (starts {{referenceDate}})',
              referenceDate: anchorDraft.referenceDate
            })
          : t('clientBillingSchedule.biWeeklyRolling', { defaultValue: 'Bi-weekly (rolling)' });
      case 'monthly':
        return t('clientBillingSchedule.summary.monthly', {
          defaultValue: 'Monthly (day {{dayOfMonth}})',
          dayOfMonth: anchorDraft.dayOfMonth ?? 1
        });
      case 'quarterly':
        return t('clientBillingSchedule.summary.quarterly', {
          defaultValue: 'Quarterly ({{monthOfYear}}/{{dayOfMonth}})',
          monthOfYear: anchorDraft.monthOfYear ?? 1,
          dayOfMonth: anchorDraft.dayOfMonth ?? 1
        });
      case 'semi-annually':
        return t('clientBillingSchedule.summary.semiAnnually', {
          defaultValue: 'Semi-annually ({{monthOfYear}}/{{dayOfMonth}})',
          monthOfYear: anchorDraft.monthOfYear ?? 1,
          dayOfMonth: anchorDraft.dayOfMonth ?? 1
        });
      case 'annually':
        return t('clientBillingSchedule.summary.annually', {
          defaultValue: 'Annually ({{monthOfYear}}/{{dayOfMonth}})',
          monthOfYear: anchorDraft.monthOfYear ?? 1,
          dayOfMonth: anchorDraft.dayOfMonth ?? 1
        });
    }
  }, [anchorDraft, billingCycle, t]);

  // Replaces the sentence that recurring charges invoice on this schedule while
  // a billing profile bills its own invoice on another cycle.
  const describeProfileCycles = (): string | null => {
    const otherCycles = profileCycles.filter((profile) => !cadenceNamesMatch(profile.billingCycle, billingCycle));
    if (otherCycles.length === 0) return null;
    const sentences = otherCycles.map((profile) => profile.isDefault
      ? t('clientBillingSchedule.profileCycles.default', {
          defaultValue: 'The default billing profile bills on its own cycle ({{cycle}}). This schedule applies to billing profiles without their own cycle.',
          cycle: formatCycleName(profile.billingCycle).toLowerCase()
        })
      : t('clientBillingSchedule.profileCycles.separate', {
          defaultValue: 'Charges on the invoice of billing profile "{{name}}" follow that profile\'s cycle ({{cycle}}).',
          name: profile.name,
          cycle: formatCycleName(profile.billingCycle).toLowerCase()
        }));
    if (!otherCycles.some((profile) => profile.isDefault)) {
      sentences.push(t('clientBillingSchedule.profileCycles.others', { defaultValue: 'Other recurring charges invoice on this schedule.' }));
    }
    sentences.push(t('clientBillingSchedule.profileCycles.contractAnniversary', { defaultValue: 'Contract-anniversary charges bill on their own dates.' }));
    return sentences.join(' ');
  };
  const profileCycleNote = describeProfileCycles();

  const loadFromServer = async (): Promise<void> => {
    setLoading(true);
    try {
      const config = await consumeInitial(initialConfigRef, () => getClientBillingCycleAnchorAsync(clientId));

      setBillingCycle(config.billingCycle);
      setCadenceContext(config.cadenceContext);
      const defaults = defaultAnchorDraftForCycle(config.billingCycle);
      setAnchorDraft({
        dayOfMonth: config.anchor.dayOfMonth ?? defaults.dayOfMonth,
        monthOfYear: config.anchor.monthOfYear ?? defaults.monthOfYear,
        dayOfWeek: config.anchor.dayOfWeek ?? defaults.dayOfWeek,
        referenceDate: config.anchor.referenceDate ? config.anchor.referenceDate.slice(0, 10) : defaults.referenceDate
      });
    } catch (e) {
      handleError(e, t('clientBillingSchedule.loadError', { defaultValue: 'Failed to load billing schedule' }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadFromServer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);

  // Apart from loadFromServer, which would reset a schedule being edited.
  useEffect(() => {
    let cancelled = false;
    const loadError = () => t('clientBillingSchedule.loadError', { defaultValue: 'Failed to load billing schedule' });
    void consumeInitial(initialProfileCyclesRef, () => getClientBillingProfileCycles(clientId))
      .then((result) => {
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          handleError(result, loadError());
          return;
        }
        setProfileCycles(result);
      })
      .catch((e) => {
        if (!cancelled) handleError(e, loadError());
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, profilesVersion]);

  useEffect(() => {
    if (!dialogOpen) return;
    if (!previewReferenceDate) return;

    const requestId = ++previewRequestIdRef.current;

    const timeoutId = window.setTimeout(() => {
      setPreviewLoading(true);
      void previewBillingPeriodsForScheduleAsync(
        billingCycle,
        {
          dayOfMonth: anchorDraft.dayOfMonth,
          monthOfYear: anchorDraft.monthOfYear,
          dayOfWeek: anchorDraft.dayOfWeek,
          referenceDate: anchorDraft.referenceDate ? `${anchorDraft.referenceDate}T00:00:00Z` : null
        },
        { count: 3, referenceDate: previewReferenceDate }
      )
        .then((result) => {
          if (previewRequestIdRef.current !== requestId) return;
          setCadenceContext(result.cadenceContext);
          setPreview(result.periods);
        })
        .catch((e) => {
          if (previewRequestIdRef.current !== requestId) return;
          handleError(e, t('clientBillingSchedule.previewError', { defaultValue: 'Failed to preview billing periods' }));
        })
        .finally(() => {
          if (previewRequestIdRef.current !== requestId) return;
          setPreviewLoading(false);
        });
    }, 150);

    return () => window.clearTimeout(timeoutId);
  }, [
    dialogOpen,
    billingCycle,
    anchorDraft.dayOfMonth,
    anchorDraft.monthOfYear,
    anchorDraft.dayOfWeek,
    anchorDraft.referenceDate,
    previewReferenceDate,
  ]);

  useEffect(() => {
    if (!dialogOpen) return;
    if (!billingHistoryStartDate) {
      setBootstrapPreview(null);
      return;
    }

    const requestId = ++bootstrapPreviewRequestIdRef.current;
    const timeoutId = window.setTimeout(() => {
      setBootstrapPreviewLoading(true);
      void previewBillingHistoryBootstrapAsync({
        clientId,
        billingCycle,
        anchor: {
          dayOfMonth: anchorDraft.dayOfMonth,
          monthOfYear: anchorDraft.monthOfYear,
          dayOfWeek: anchorDraft.dayOfWeek,
          referenceDate: anchorDraft.referenceDate ? `${anchorDraft.referenceDate}T00:00:00Z` : null
        },
        billingHistoryStartDate: `${billingHistoryStartDate}T00:00:00Z` as ISO8601String,
      })
        .then((result) => {
          if (bootstrapPreviewRequestIdRef.current !== requestId) return;
          setBootstrapPreview(result);
        })
        .catch((e) => {
          if (bootstrapPreviewRequestIdRef.current !== requestId) return;
          handleError(e, t('clientBillingSchedule.historyPreviewError', { defaultValue: 'Failed to preview billing history bootstrap' }));
        })
        .finally(() => {
          if (bootstrapPreviewRequestIdRef.current !== requestId) return;
          setBootstrapPreviewLoading(false);
        });
    }, 150);

    return () => window.clearTimeout(timeoutId);
  }, [
    anchorDraft.dayOfMonth,
    anchorDraft.dayOfWeek,
    anchorDraft.monthOfYear,
    anchorDraft.referenceDate,
    billingCycle,
    billingHistoryStartDate,
    clientId,
    dialogOpen,
  ]);

  // Invalidate the review before a changed draft can be used to confirm a save.
  // Cleanup also invalidates requests when the dialog closes or unmounts.
  useLayoutEffect(() => {
    setCadenceImpact(null);
    setAcknowledgedImpact(null);
    setLoadingImpact(false);
    return () => { impactRequestId.current += 1; };
  }, [clientId, dialogOpen, billingCycle, anchorDraft, billingHistoryStartDate, previewChange]);

  const openDialog = async (): Promise<void> => {
    setPreviewReferenceDate((new Date().toISOString().split('T')[0] + 'T00:00:00Z') as ISO8601String);
    setBillingHistoryStartDate(null);
    setBootstrapPreview(null);
    setCadenceImpact(null);
    setDialogOpen(true);
    if (loading) {
      await loadFromServer();
    }
  };

  const onBillingCycleChange = (newCycle: BillingCycleType): void => {
    setBillingCycle(newCycle);
    setAnchorDraft(defaultAnchorDraftForCycle(newCycle));
    setPreview(null);
  };

  const buildAnchorInput = () => ({
    dayOfMonth: anchorDraft.dayOfMonth,
    monthOfYear: anchorDraft.monthOfYear,
    dayOfWeek: anchorDraft.dayOfWeek,
    referenceDate: anchorDraft.referenceDate ? `${anchorDraft.referenceDate}T00:00:00Z` : null,
  });

  // First click on Save computes the impact so the user can see what the change
  // will do (how many unbilled periods regenerate, whether billed periods are in
  // range) before committing.
  const reviewChange = async (): Promise<void> => {
    if (!previewChange) return;
    const requestId = ++impactRequestId.current;
    setAcknowledgedImpact(null);
    setLoadingImpact(true);
    try {
      const impact = await previewChange({
        clientId,
        billingCycle,
        anchor: buildAnchorInput(),
      });
      if (requestId !== impactRequestId.current) return;
      if (!('lineValues' in impact)) {
        handleError(impact);
        return;
      }
      setCadenceImpact(impact);
    } catch (e) {
      if (requestId === impactRequestId.current) {
        handleError(e, t('clientBillingSchedule.reviewError', { defaultValue: 'Failed to check the impact of this change' }));
      }
    } finally {
      if (requestId === impactRequestId.current) setLoadingImpact(false);
    }
  };

  const saveSchedule = async (): Promise<void> => {
    if (!cadenceImpact || needsAcknowledgement || saving) return;
    setSaving(true);
    try {
      const result = await updateClientBillingScheduleAsync({
        clientId,
        billingCycle,
        anchor: buildAnchorInput(),
        billingHistoryStartDate: billingHistoryStartDate ? `${billingHistoryStartDate}T00:00:00Z` : null,
      });
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }

      if (isActionPermissionError(result) || isActionMessageError(result)) throw result;
      await loadFromServer();
      setCadenceImpact(null);
      toast.success(t('clientBillingSchedule.saveSuccess', { defaultValue: 'Billing schedule saved' }));
    } catch (e) {
      handleError(e, t('clientBillingSchedule.saveError', { defaultValue: 'Failed to save billing schedule' }));
    } finally {
      setSaving(false);
    }
  };

  const createNextCycle = async (): Promise<void> => {
    setCreatingCycle(true);
    try {
      const result = await createNextBillingCycleAsync(clientId);
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      if (!result.success) {
        toast.error(result.message || t('clientBillingSchedule.createNextCycleError', { defaultValue: 'Failed to create next billing cycle' }));
        return;
      }
      toast.success(t('clientBillingSchedule.createNextCycleSuccess', { defaultValue: 'Created next billing cycle' }));
    } catch (e) {
      handleError(e, t('clientBillingSchedule.createNextCycleError', { defaultValue: 'Failed to create next billing cycle' }));
    } finally {
      setCreatingCycle(false);
    }
  };

  return (
    <div className="mt-field border-t pt-block" data-automation-id="client-billing-schedule-section">
      <div className="flex items-center justify-between gap-toolbar">
        <div className="flex items-center gap-toolbar">
          <h3 className="text-lg font-semibold">{t('clientBillingSchedule.title', { defaultValue: 'Billing schedule' })}</h3>
          <Tooltip content={cadenceContext.changeScopeDescription}>
            <Info className="h-4 w-4 text-gray-500" />
          </Tooltip>
        </div>
	        <div className="flex items-center gap-toolbar">
	          <Button
	            id="client-billing-create-next-cycle"
	            type="button"
	            variant="outline"
	            onClick={createNextCycle}
	            disabled={creatingCycle || !canCreateCycle}
	            data-automation-id="client-billing-create-next-cycle"
          >
            {creatingCycle
              ? t('clientBillingSchedule.createInProgress', { defaultValue: 'Creating...' })
              : t('clientBillingSchedule.createNextCycle', { defaultValue: 'Create next cycle' })}
	          </Button>
	          <Button
	            id="client-billing-edit-schedule"
	            type="button"
	            variant="default"
	            onClick={openDialog}
	            disabled={loading || readOnly || !canUpdateBilling}
	            data-automation-id="client-billing-edit-schedule"
          >
            {loading
              ? t('common.states.loading', { defaultValue: 'Loading...' })
              : t('clientBillingSchedule.edit', { defaultValue: 'Edit schedule' })}
	          </Button>
	        </div>
	      </div>

      <div className="mt-help text-sm text-gray-600">
        {loading ? t('clientBillingSchedule.currentScheduleLoading', { defaultValue: 'Loading current schedule...' }) : scheduleSummary}
      </div>
      <div className="mt-fact text-sm text-gray-500" data-automation-id="client-billing-schedule-description">
        {profileCycleNote ?? cadenceContext.scheduleDescription}
      </div>

      <Dialog
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={t('clientBillingSchedule.title', { defaultValue: 'Billing schedule' })}
        id="client-billing-schedule-dialog"
        disableFocusTrap
        footer={
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="client-billing-schedule-close"
              type="button"
              variant="outline"
              onClick={() => setDialogOpen(false)}
              disabled={saving}
            >
              {t('common.actions.close', { defaultValue: 'Close' })}
            </Button>
            <Button
              id="client-billing-save-schedule"
              type="button"
              onClick={cadenceImpact ? saveSchedule : reviewChange}
              disabled={readOnly || !canUpdateBilling || !previewChange || saving || loadingImpact || needsAcknowledgement || bootstrapPreview?.status === 'blocked_invoiced_history'}
              data-automation-id="client-billing-save-schedule"
            >
              {saving
                ? t('common:actions.saving')
                : loadingImpact
                ? t('clientBillingSchedule.reviewing', { defaultValue: 'Checking impact...' })
                : cadenceImpact
                ? t('clientBillingSchedule.confirmSave', { defaultValue: 'Confirm & save' })
                : t('clientBillingSchedule.reviewChanges', { defaultValue: 'Review changes' })}
            </Button>
          </div>
        }
      >
        <div className="space-y-field">
          <div className="text-sm text-gray-600">
            {t('clientBillingSchedule.billingPeriodsSemantics', {
              defaultValue: 'Billing periods use [start, end) semantics. The end date is the start of the next period.'
            })}
          </div>

          {cadenceImpact ? (
            <div
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-sm"
              data-automation-id="client-billing-cadence-impact"
            >
              <div className="font-medium">
                {t('clientBillingSchedule.impact.title', { defaultValue: 'Review before you apply' })}
              </div>
              <ul className="mt-fact list-disc space-y-0.5 pl-5 text-gray-700">
                <li>
                  {t('clientBillingSchedule.impact.periods', {
                    count: cadenceImpact.unbilledPeriodsToRegenerate,
                    lines: cadenceImpact.linesAffected,
                    defaultValue:
                      '{{count}} upcoming charge period(s) across {{lines}} contract line(s) will be rebuilt to match the new schedule.',
                  })}
                </li>
                {cadenceImpact.regenerationStart ? (
                  <li>
                    {t('clientBillingSchedule.impact.from', {
                      date: cadenceImpact.regenerationStart.slice(0, 10),
                      defaultValue: 'Rebuilt from {{date}} onward.',
                    })}
                  </li>
                ) : null}
                {cadenceImpact.billedPeriodsInRange ? (
                  <li>
                    {t('clientBillingSchedule.impact.billedPreserved', {
                      defaultValue: 'Charges that were already invoiced are preserved and will not change.',
                    })}
                  </li>
                ) : null}
              </ul>
              <ClientCadenceFinancialPreview lines={cadenceImpact.lineValues} cycleLabel={formatCycleName} />
              {cadenceImpact.requiresAcknowledgement && (
                <Checkbox
                  id="client-billing-acknowledge-financial-impact"
                  containerClassName="mt-block"
                  checked={acknowledgedImpact === cadenceImpact}
                  disabled={saving}
                  onChange={(event) => setAcknowledgedImpact(event.target.checked ? cadenceImpact : null)}
                  label={t('clientBillingSchedule.financialImpact.acknowledge', {
                    defaultValue: 'I understand that this schedule change can affect recurring charges.',
                  })}
                />
              )}
            </div>
          ) : null}
          <div className="space-y-label">
            <div className="text-sm font-medium">{t('clientBillingSchedule.cycleType', { defaultValue: 'Cycle type' })}</div>
            <CustomSelect
              id="client-billing-cycle-type"
              options={billingCycleOptions}
              value={billingCycle}
              onValueChange={(v) => onBillingCycleChange(v as BillingCycleType)}
              placeholder={t('clientBillingSchedule.selectBillingCycle', { defaultValue: 'Select billing cycle...' })}
            />
          </div>

          {(billingCycle === 'monthly') && (
            <div className="space-y-label">
              <div className="text-sm font-medium">{t('clientBillingSchedule.dayOfMonth', { defaultValue: 'Day of month (1–28)' })}</div>
              <CustomSelect
                id="client-billing-anchor-day-of-month"
                options={Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
                value={String(anchorDraft.dayOfMonth ?? 1)}
                onValueChange={(v) => setAnchorDraft(d => ({ ...d, dayOfMonth: Number(v) }))}
                placeholder={t('clientBillingSchedule.selectDay', { defaultValue: 'Select day...' })}
              />
            </div>
          )}

          {(billingCycle === 'weekly') && (
            <div className="space-y-label">
              <div className="text-sm font-medium">{t('clientBillingSchedule.weekday', { defaultValue: 'Weekday' })}</div>
              <CustomSelect
                id="client-billing-anchor-weekday"
                options={[{ value: '', label: t('clientBillingSchedule.rollingNoAnchor', { defaultValue: 'Rolling (no anchor)' }) }, ...weekdayOptions]}
                value={anchorDraft.dayOfWeek ? String(anchorDraft.dayOfWeek) : ''}
                onValueChange={(v) => setAnchorDraft(d => ({ ...d, dayOfWeek: v ? Number(v) : null }))}
                placeholder={t('clientBillingSchedule.selectWeekday', { defaultValue: 'Select weekday...' })}
              />
            </div>
          )}

          {(billingCycle === 'bi-weekly') && (
            <div className="space-y-2">
              <div className="text-sm font-medium">{t('clientBillingSchedule.firstCycleStartDate', { defaultValue: 'First cycle start date (UTC)' })}</div>
              <DatePicker
                id="client-billing-anchor-reference-date"
                label={t('clientBillingSchedule.firstCycleStartDate', { defaultValue: 'First cycle start date (UTC)' })}
                clearable
                className="w-full"
                value={dateFromString(anchorDraft.referenceDate ?? '')}
                onChange={(date) => setAnchorDraft(d => ({ ...d, referenceDate: dateToString(date) || null }))}
              />
              <div className="text-xs text-gray-500">{t('clientBillingSchedule.firstCycleStartHelp', { defaultValue: 'Used to establish stable parity; leave blank for rolling bi-weekly cycles.' })}</div>
            </div>
          )}

          {(billingCycle === 'quarterly' || billingCycle === 'semi-annually' || billingCycle === 'annually') && (
            <div className="space-y-block">
              <div className="space-y-label">
                <div className="text-sm font-medium">{t('clientBillingSchedule.startMonth', { defaultValue: 'Start month' })}</div>
                <CustomSelect
                  id="client-billing-anchor-start-month"
                  options={monthOptions}
                  value={String(anchorDraft.monthOfYear ?? 1)}
                  onValueChange={(v) => setAnchorDraft(d => ({ ...d, monthOfYear: Number(v) }))}
                  placeholder={t('clientBillingSchedule.selectMonth', { defaultValue: 'Select month...' })}
                />
              </div>
              <div className="space-y-label">
                <div className="text-sm font-medium">{t('clientBillingSchedule.dayOfMonth', { defaultValue: 'Day of month (1–28)' })}</div>
                <CustomSelect
                  id="client-billing-anchor-day-of-month"
                  options={Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
                  value={String(anchorDraft.dayOfMonth ?? 1)}
                  onValueChange={(v) => setAnchorDraft(d => ({ ...d, dayOfMonth: Number(v) }))}
                  placeholder={t('clientBillingSchedule.selectDay', { defaultValue: 'Select day...' })}
                />
              </div>
            </div>
          )}

          <div className="space-y-2 border-t pt-field">
            <div className="text-sm font-medium">{t('clientBillingSchedule.historyStartDate', { defaultValue: 'Billing history start date (optional)' })}</div>
            <DatePicker
              id="client-billing-history-start-date"
              label={t('clientBillingSchedule.historyStartDate', { defaultValue: 'Billing history start date (optional)' })}
              clearable
              className="w-full"
              value={dateFromString(billingHistoryStartDate ?? '')}
              onChange={(date) => setBillingHistoryStartDate(dateToString(date) || null)}
            />
            <div className="text-xs text-gray-500">
              {t('clientBillingSchedule.historyStartHelp', { defaultValue: 'If set, historical client billing cycles are generated from the containing billing-cycle boundary through today.' })}
            </div>
            {bootstrapPreview ? (
              <div className="space-y-fact text-xs">
                <div className="text-gray-700">
                  {t('clientBillingSchedule.normalizedHistoryBoundary', {
                    defaultValue: 'Normalized history boundary: {{date}}',
                    date: bootstrapPreview.normalizedHistoryStartBoundary.slice(0, 10)
                  })}
                </div>
                {bootstrapPreview.earliestInvoicedCycleStartBoundary ? (
                  <div className="text-gray-700">
                    {t('clientBillingSchedule.earliestInvoicedBoundary', {
                      defaultValue: 'Earliest invoiced boundary: {{date}}',
                      date: bootstrapPreview.earliestInvoicedCycleStartBoundary.slice(0, 10)
                    })}
                  </div>
                ) : null}
                <div className="text-gray-700">
                  {t('clientBillingSchedule.uninvoicedCyclesToRegenerate', {
                    defaultValue: 'Uninvoiced cycles to regenerate: {{count}}',
                    count: bootstrapPreview.affectedUninvoicedCycleCount
                  })}
                </div>
                {bootstrapPreview.status === 'blocked_invoiced_history' ? (
                  <div className="text-red-600">{bootstrapPreview.blockedReason}</div>
                ) : null}
              </div>
            ) : null}
            {bootstrapPreviewLoading ? (
              <div className="text-xs text-gray-500">{t('clientBillingSchedule.updatingHistoryPreview', { defaultValue: 'Updating billing history bootstrap preview...' })}</div>
            ) : null}
          </div>

          <div className="pt-2 border-t">
            <div className="text-sm font-medium mb-fact">{cadenceContext.previewHeading}</div>
            {profileCycleNote ? (
              <div className="mb-head text-sm text-[rgb(var(--color-text-600))]" data-automation-id="client-billing-preview-profile-cycles">
                {profileCycleNote}
              </div>
            ) : (
              <div className="mb-head text-sm text-gray-600">{cadenceContext.previewDescription}</div>
            )}
            {preview ? (
              <div className="space-y-fact text-sm text-gray-700">
                {preview.map((p, idx) => (
                  <div key={idx} data-automation-id="client-billing-preview-period" className="tabular-nums">
                    {p.periodStartDate.slice(0, 10)} → {p.periodEndDate.slice(0, 10)}
                  </div>
                ))}
                {previewLoading && (
                  <div className="text-xs text-gray-500">{t('clientBillingSchedule.updatingCadencePreview', { defaultValue: 'Updating client-cadence preview...' })}</div>
                )}
              </div>
            ) : (
              <div className="text-sm text-gray-500">{t('clientBillingSchedule.previewLoading', { defaultValue: 'Loading client-cadence preview...' })}</div>
            )}
          </div>
        </div>
      </Dialog>
    </div>
  );
}
