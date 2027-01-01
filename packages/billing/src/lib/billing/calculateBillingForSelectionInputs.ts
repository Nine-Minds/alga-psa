import type { IRecurringDueSelectionInput } from '@alga-psa/types';
import { parseRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import type { BillingEngine } from './billingEngine';

type RecurringTimingSelections = Awaited<ReturnType<BillingEngine['selectDueRecurringServicePeriodsForBillingWindow']>>;

function parseClientContractLineIdFromScheduleKey(scheduleKey: string | null | undefined): string | null {
  const parsed = parseRecurringServicePeriodScheduleKey(scheduleKey);
  return parsed?.cadenceOwner === 'client' ? parsed.obligationId : null;
}

export function parseUnresolvedSelectionFromScheduleKey(scheduleKey: string | null | undefined): {
  chargeType: 'time' | 'usage';
  recordId: string;
} | null {
  if (!scheduleKey) {
    return null;
  }

  // Keep `non_contract` parse support only for historical schedule keys.
  const match = scheduleKey.match(/:(?:unresolved|non_contract):(time|usage):([^:]+)$/);
  if (!match?.[1] || !match?.[2]) {
    return null;
  }

  return {
    chargeType: match[1] as 'time' | 'usage',
    recordId: match[2],
  };
}

/**
 * `schedule:{tenant}:prepaid_block:{issuanceId}` identifies a scheduled Prepaid
 * Block issuance (contract_line_block_issuances), not a recurring obligation.
 * Like unresolved time/usage keys it rides in a client-cadence selector and has
 * no recurring_service_periods rows.
 */
function parsePrepaidBlockSelectionFromScheduleKey(
  scheduleKey: string | null | undefined,
): { issuanceId: string } | null {
  if (!scheduleKey) {
    return null;
  }
  const match = scheduleKey.match(/^schedule:[^:]+:prepaid_block:([^:]+)$/);
  return match?.[1] ? { issuanceId: match[1] } : null;
}

function isPrepaidBlockSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  return (
    selectorInput.executionWindow.kind === 'client_cadence_window'
    && Boolean(
      parsePrepaidBlockSelectionFromScheduleKey(selectorInput.executionWindow.scheduleKey ?? null),
    )
  );
}

/** Selectors that identify source records rather than persisted recurring obligations. */
export function isNonPeriodSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  return isUnresolvedSelectorInput(selectorInput) || isPrepaidBlockSelectorInput(selectorInput);
}

export function isUnresolvedSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  if (selectorInput.executionWindow.kind !== 'client_cadence_window') {
    return false;
  }

  return Boolean(
    parseUnresolvedSelectionFromScheduleKey(selectorInput.executionWindow.scheduleKey ?? null),
  );
}

function getSelectedRecurringObligationIdFromSelectorInput(
  selectorInput: IRecurringDueSelectionInput,
): string {
  const executionWindow = selectorInput.executionWindow;
  if (executionWindow.kind === 'client_cadence_window') {
    const nonContractSelection = parseUnresolvedSelectionFromScheduleKey(
      executionWindow.scheduleKey,
    );
    const prepaidBlockSelection = parsePrepaidBlockSelectionFromScheduleKey(
      executionWindow.scheduleKey,
    );
    if (prepaidBlockSelection) {
      return `__prepaid_block__:${prepaidBlockSelection.issuanceId}`;
    }
    if (nonContractSelection) {
      return `__unresolved__:${nonContractSelection.chargeType}:${nonContractSelection.recordId}`;
    }

    const selectedClientContractLineId = parseClientContractLineIdFromScheduleKey(
      executionWindow.scheduleKey,
    );
    if (!selectedClientContractLineId) {
      throw new Error(
        'Recurring selector input is missing client-cadence assignment identity (schedule key).',
      );
    }
    return selectedClientContractLineId;
  }

  if (executionWindow.kind === 'contract_cadence_window') {
    const selectedContractLineId = executionWindow.contractLineId;
    if (!selectedContractLineId) {
      throw new Error(
        'Recurring selector input is missing contract-cadence assignment identity (contract line).',
      );
    }
    return selectedContractLineId;
  }

  throw new Error('Recurring selector input execution window kind is not supported.');
}

/**
 * Scopes the engine's selections to the selected obligations. Selections are
 * keyed by line, then stream, so scoping by line keeps every stream of a
 * selected line (a line is due when any of its streams is).
 */
function scopeRecurringTimingSelectionsForSelectorInputs(
  recurringTimingSelections: RecurringTimingSelections,
  selectorInputs: IRecurringDueSelectionInput[],
): RecurringTimingSelections {
  const matchesObligationId = (obligationId: string, selectedId: string): boolean => {
    return (
      obligationId === selectedId
      || obligationId.endsWith(`:${selectedId}`)
      || obligationId.endsWith(`-${selectedId}`)
    );
  };

  const selectedObligationIds = Array.from(
    new Set(selectorInputs.map(getSelectedRecurringObligationIdFromSelectorInput)),
  );
  const selectedContractObligationIds = selectedObligationIds.filter(
    (obligationId) =>
      !obligationId.startsWith('__unresolved__:') && !obligationId.startsWith('__prepaid_block__:'),
  );
  const selectionEntries = Object.entries(recurringTimingSelections ?? {});
  if (selectionEntries.length === 0) {
    return recurringTimingSelections ?? {};
  }

  if (selectedContractObligationIds.length === 0) {
    return {};
  }

  const scoped = Object.fromEntries(
    selectionEntries.filter(([obligationId]) =>
      selectedContractObligationIds.some((selectedId) =>
        matchesObligationId(obligationId, selectedId),
      ),
    ),
  );
  if (Object.keys(scoped).length === 0) {
    throw new Error(
      'Recurring service periods were not materialized for this recurring execution window.',
    );
  }
  return scoped;
}

export function assertSameRecurringSelectionWindow(
  selectorInputs: IRecurringDueSelectionInput[],
): IRecurringDueSelectionInput {
  if (selectorInputs.length === 0) {
    throw new Error('No recurring execution windows selected');
  }

  const first = selectorInputs[0];
  const hasMismatchedWindow = selectorInputs.some((selectorInput) =>
    selectorInput.clientId !== first.clientId
    || selectorInput.windowStart !== first.windowStart
    || selectorInput.windowEnd !== first.windowEnd,
  );
  if (hasMismatchedWindow) {
    throw new Error(
      'Grouped recurring selection inputs must share the same client and invoice window.',
    );
  }
  return first;
}

export async function calculateBillingForSelectionInputs(input: {
  billingEngine: BillingEngine;
  selectorInputs: IRecurringDueSelectionInput[];
}) {
  const canonicalSelection = assertSameRecurringSelectionWindow(input.selectorInputs);
  const selectedNonContractSelections = input.selectorInputs
    .map((selectorInput) =>
      parseUnresolvedSelectionFromScheduleKey(
        selectorInput.executionWindow.kind === 'client_cadence_window'
          ? selectorInput.executionWindow.scheduleKey ?? null
          : null,
      ),
    )
    .filter((selection): selection is { chargeType: 'time' | 'usage'; recordId: string } =>
      Boolean(selection),
    );
  const nonContractTimeEntryIds = selectedNonContractSelections
    .filter((selection) => selection.chargeType === 'time')
    .map((selection) => selection.recordId);
  const nonContractUsageRecordIds = selectedNonContractSelections
    .filter((selection) => selection.chargeType === 'usage')
    .map((selection) => selection.recordId);

  const prepaidBlockIssuanceIds = Array.from(
    new Set(
      input.selectorInputs
        .map((selectorInput) =>
          parsePrepaidBlockSelectionFromScheduleKey(
            selectorInput.executionWindow.kind === 'client_cadence_window'
              ? selectorInput.executionWindow.scheduleKey ?? null
              : null,
          ),
        )
        .filter((selection): selection is { issuanceId: string } => Boolean(selection))
        .map((selection) => selection.issuanceId),
    ),
  );

  // A selection made only of source-record rows (unresolved time/usage, prepaid
  // block issuances) selects no persisted periods, and scoping below would
  // discard them anyway. Skipping the lookup also lets a client whose only live
  // line is an Hourly / Prepaid Block line (which has no materialized periods)
  // generate instead of failing the "not materialized" guard.
  const selectsPersistedPeriods = input.selectorInputs.some((selectorInput) => !isNonPeriodSelectorInput(selectorInput));
  const recurringTimingSelections = selectsPersistedPeriods
    ? await input.billingEngine.selectDueRecurringServicePeriodsForBillingWindow(
      canonicalSelection.clientId,
      canonicalSelection.windowStart,
      canonicalSelection.windowEnd,
    )
    : {};
  const scopedRecurringTimingSelections = scopeRecurringTimingSelectionsForSelectorInputs(
    recurringTimingSelections,
    input.selectorInputs,
  );

  return input.billingEngine.calculateBillingForExecutionWindow(
    canonicalSelection.clientId,
    canonicalSelection.windowStart,
    canonicalSelection.windowEnd,
    {
      recurringTimingSelections: scopedRecurringTimingSelections,
      recurringTimingSelectionSource: 'persisted',
      ...(prepaidBlockIssuanceIds.length > 0
        ? { prepaidBlockSelection: { issuanceIds: prepaidBlockIssuanceIds } }
        : {}),
      nonContractSelection: {
        include: selectedNonContractSelections.length > 0,
        timeEntryIds: nonContractTimeEntryIds,
        usageRecordIds: nonContractUsageRecordIds,
      },
    },
  );
}

export async function calculateBillingForSelectionInput(input: {
  billingEngine: BillingEngine;
  selectorInput: IRecurringDueSelectionInput;
}) {
  return calculateBillingForSelectionInputs({
    billingEngine: input.billingEngine,
    selectorInputs: [input.selectorInput],
  });
}
