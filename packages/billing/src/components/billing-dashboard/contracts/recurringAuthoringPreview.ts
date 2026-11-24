import type { TFunction } from 'i18next';
import type { BillingCycleType, IPersistedRecurringObligationRef } from '@alga-psa/types';

import { materializeClientCadenceServicePeriods } from '@alga-psa/shared/billingClients/materializeClientCadenceServicePeriods';
import { materializeContractCadenceServicePeriods } from '@alga-psa/shared/billingClients/materializeContractCadenceServicePeriods';
import {
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';

const CLIENT_PREVIEW_AS_OF = '2025-04-01T00:00:00Z';
const CONTRACT_PREVIEW_AS_OF = '2025-04-08T00:00:00Z';
const PREVIEW_PERIOD_COUNT = 3;

export type RecurringAuthoringPreviewInput = {
  cadenceOwner?: 'client' | 'contract';
  billingTiming?: 'arrears' | 'advance';
  billingFrequency?: string;
  enableProration?: boolean;
  /**
   * `clients.billing_cycle` of the owning client. Under client cadence this IS
   * the cadence every line bills on, so the preview names it instead of
   * implying the line's own frequency applies.
   */
  clientBillingCycle?: string | null;
};

export type RecurringAuthoringPreviewPeriod = {
  servicePeriodLabel: string;
  invoiceWindowLabel: string;
};

export type RecurringAuthoringPreview = {
  cadenceOwnerLabel: string;
  cadenceOwnerSummary: string;
  billingTimingLabel: string;
  billingTimingSummary: string;
  firstInvoiceSummary: string;
  partialPeriodSummary: string;
  materializedPeriodsHeading: string;
  materializedPeriodsSummary: string;
  materializedPeriods: RecurringAuthoringPreviewPeriod[];
};

/** Every cycle a client can be on, and every one the client-cadence generator handles. */
const CLIENT_PREVIEW_CYCLES: readonly BillingCycleType[] = [
  'weekly',
  'bi-weekly',
  'monthly',
  'quarterly',
  'semi-annually',
  'annually',
];

/**
 * The cycle the sample periods are generated on.
 *
 * Collapsing anything unfamiliar to monthly made the panel contradict its own
 * sentence: it named the client's weekly or semi-annual cycle and then listed
 * monthly periods underneath. Both generators handle every cycle they are
 * reachable with, so the preview uses the real one; only a cycle the chosen
 * cadence genuinely cannot schedule falls back.
 */
function resolveClientPreviewCycle(value: string | null | undefined): BillingCycleType {
  const canonical = canonicalCadenceName(value);
  return canonical !== null && CLIENT_PREVIEW_CYCLES.includes(canonical as BillingCycleType)
    ? (canonical as BillingCycleType)
    : 'monthly';
}

/** Contract cadence schedules monthly, quarterly, semi-annually and annually only. */
function resolveContractPreviewCycle(value: string | null | undefined): ContractPreviewCycle {
  const canonical = canonicalCadenceName(value);
  return canonical !== null && isSupportedContractCadenceFrequency(canonical)
    ? (canonical as ContractPreviewCycle)
    : 'monthly';
}

type ContractPreviewCycle = Extract<
  BillingCycleType,
  'monthly' | 'quarterly' | 'semi-annually' | 'annually'
>;

function formatPreviewRange(start: string, end: string, t: TFunction) {
  return t('recurringPreview.rangeSeparator', {
    defaultValue: '{{start}} to {{end}}',
    start: start.slice(0, 10),
    end: end.slice(0, 10),
  });
}

function buildPreviewSourceObligation(cadenceOwner: 'client' | 'contract'): IPersistedRecurringObligationRef {
  return {
    tenant: 'preview-tenant',
    obligationId: `preview-${cadenceOwner}-line`,
    chargeFamily: 'fixed',
  };
}

function buildMaterializedPreviewPeriods(input: {
  cadenceOwner: 'client' | 'contract';
  billingTiming: 'arrears' | 'advance';
  billingFrequency: BillingCycleType;
  t: TFunction;
}): RecurringAuthoringPreviewPeriod[] {
  const duePosition = input.billingTiming === 'advance' ? 'advance' : 'arrears';
  const sourceObligation = buildPreviewSourceObligation(input.cadenceOwner);

  const records = input.cadenceOwner === 'contract'
    ? materializeContractCadenceServicePeriods({
        asOf: CONTRACT_PREVIEW_AS_OF,
        materializedAt: CONTRACT_PREVIEW_AS_OF,
        billingCycle: resolveContractPreviewCycle(input.billingFrequency),
        anchorDate: CONTRACT_PREVIEW_AS_OF,
        sourceObligation,
        duePosition,
        sourceRuleVersion: 'preview:v1',
        sourceRunKey: 'authoring-preview',
        targetHorizonDays: 400,
        replenishmentThresholdDays: 30,
      }).records
    : materializeClientCadenceServicePeriods({
        asOf: CLIENT_PREVIEW_AS_OF,
        materializedAt: CLIENT_PREVIEW_AS_OF,
        billingCycle: input.billingFrequency,
        sourceObligation,
        duePosition,
        sourceRuleVersion: 'preview:v1',
        sourceRunKey: 'authoring-preview',
        targetHorizonDays: 400,
        replenishmentThresholdDays: 30,
      }).records;

  return records.slice(0, PREVIEW_PERIOD_COUNT).map((record) => ({
    servicePeriodLabel: formatPreviewRange(
      record.servicePeriod.start,
      record.servicePeriod.end,
      input.t,
    ),
    invoiceWindowLabel: formatPreviewRange(
      record.invoiceWindow.start,
      record.invoiceWindow.end,
      input.t,
    ),
  }));
}

export function getRecurringAuthoringPreview(
  input: RecurringAuthoringPreviewInput,
  t: TFunction,
  /**
   * Renders a cadence token ('monthly', 'bi-weekly') for the middle of a
   * sentence in the reader's language. A client cycle interpolated raw left
   * "(monthly)" inside German copy, so the callers that know a client cycle
   * pass `useFormatClientBillingCycle()`; the identity default is for the
   * template preview, which has no client and never reaches that sentence.
   */
  formatCycle: (cycle: string) => string = (cycle) => cycle,
): RecurringAuthoringPreview {
  const cadenceOwner = input.cadenceOwner === 'contract' ? 'contract' : 'client';
  const billingTiming = input.billingTiming === 'advance' ? 'advance' : 'arrears';
  const enableProration = Boolean(input.enableProration);
  // Under client cadence the periods come from the client's cycle, never the
  // line's frequency: preview exactly what the engine will do.
  const billingFrequency = cadenceOwner === 'client'
    ? resolveClientPreviewCycle(input.clientBillingCycle ?? input.billingFrequency)
    : resolveContractPreviewCycle(input.billingFrequency);

  return {
    cadenceOwnerLabel:
      cadenceOwner === 'contract'
        ? t('recurringPreview.cadenceOwner.contract.label', { defaultValue: 'Contract anniversary' })
        : t('recurringPreview.cadenceOwner.client.label', { defaultValue: 'Client billing schedule' }),
    cadenceOwnerSummary:
      cadenceOwner === 'contract'
        ? t('recurringPreview.cadenceOwner.contract.summary', {
            defaultValue: 'Service periods and invoice windows follow the contract anniversary dates.',
          })
        : input.clientBillingCycle
          ? t('recurringPreview.cadenceOwner.client.summaryWithCycle', {
              defaultValue:
                "Service periods and invoice windows follow the client's billing schedule ({{cycle}}); the rate is charged once per {{cycle}} period.",
              cycle: formatCycle(input.clientBillingCycle),
            })
          : t('recurringPreview.cadenceOwner.client.summary', {
              defaultValue: 'Service periods and invoice windows stay aligned to the client billing calendar.',
            }),
    billingTimingLabel:
      billingTiming === 'advance'
        ? t('recurringPreview.billingTiming.advance.label', { defaultValue: 'Advance' })
        : t('recurringPreview.billingTiming.arrears.label', { defaultValue: 'Arrears' }),
    billingTimingSummary:
      billingTiming === 'advance'
        ? t('recurringPreview.billingTiming.advance.summary', {
            defaultValue: 'Invoices post at the opening of the due service period.',
          })
        : t('recurringPreview.billingTiming.arrears.summary', {
            defaultValue: 'Invoices post after the covered service period closes.',
          }),
    firstInvoiceSummary:
      cadenceOwner === 'contract'
        ? billingTiming === 'advance'
          ? t('recurringPreview.firstInvoice.contract.advance', {
              defaultValue: 'First invoice: bill on the contract anniversary window that opens the first covered service period.',
            })
          : t('recurringPreview.firstInvoice.contract.arrears', {
              defaultValue: 'First invoice: bill on the next contract anniversary window after the first covered service period closes.',
            })
        : billingTiming === 'advance'
          ? t('recurringPreview.firstInvoice.client.advance', {
              defaultValue: 'First invoice: bill on the first client billing schedule window covering the service period.',
            })
          : t('recurringPreview.firstInvoice.client.arrears', {
              defaultValue: 'First invoice: bill on the next client billing schedule window after the first covered service period closes.',
            }),
    partialPeriodSummary: enableProration
      ? t('recurringPreview.partialPeriod.prorated', {
          defaultValue: 'Partial periods adjust the recurring fee to the covered portion of the service period.',
        })
      : t('recurringPreview.partialPeriod.full', {
          defaultValue: 'Partial periods keep the full recurring fee even when contract dates land inside a service period.',
        }),
    materializedPeriodsHeading: t('recurringPreview.materializedPeriods.heading', {
      defaultValue: 'Illustrative future materialized periods',
    }),
    materializedPeriodsSummary:
      cadenceOwner === 'contract'
        ? t('recurringPreview.materializedPeriods.summary.contract', {
            defaultValue: 'If you save this recurring line, future periods would materialize on an anniversary-style preview anchored to the 8th before invoice generation.',
          })
        : t('recurringPreview.materializedPeriods.summary.client', {
            defaultValue: 'If you save this recurring line, future periods would materialize on the client billing schedule preview before invoice generation.',
          }),
    materializedPeriods: buildMaterializedPreviewPeriods({
      cadenceOwner,
      billingTiming,
      billingFrequency,
      t,
    }),
  };
}
