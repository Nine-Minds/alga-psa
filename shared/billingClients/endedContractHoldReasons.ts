/**
 * Reason codes of the final arrears periods of contracts that had ended before
 * they could be invoiced. Migration
 * `20270101120000_hold_ended_contract_final_periods` holds them as `skipped`, as
 * does `holdPastEndedContractPeriods` for rows created later; only a person
 * releases one or writes it off. Provenance is always `repair`.
 */
import type { RepairRecurringServicePeriodReasonCode } from '@alga-psa/types';

export const ENDED_CONTRACT_PERIOD_HELD = 'ended_contract_period_held' satisfies RepairRecurringServicePeriodReasonCode;
export const ENDED_CONTRACT_PERIOD_RELEASED = 'ended_contract_period_released' satisfies RepairRecurringServicePeriodReasonCode;
export const ENDED_CONTRACT_PERIOD_LEFT_UNBILLED = 'ended_contract_period_left_unbilled' satisfies RepairRecurringServicePeriodReasonCode;

/**
 * Bindings: held, left unbilled. Retiring a schedule leaves these rows in place,
 * so that no replacement schedule can bill the period without a decision.
 */
export const NOT_AN_ENDED_CONTRACT_HOLD_SQL =
  "not (lifecycle_state = 'skipped' and coalesce(reason_code, '') in (?, ?))";
