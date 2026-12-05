import type { CadenceOwner } from '@alga-psa/types';

import {
  resolveBillingCycleAlignmentForCompatibility,
  type BillingCycleAlignment,
} from './billingCycleAlignmentCompatibility';
import {
  canonicalCadenceName,
  ClientCadenceFrequencyNotAllowedError,
  isSupportedContractCadenceFrequency,
} from './clientCadenceFrequencyRule';
import {
  ContractLineTimingNotAllowedError,
  isAdvanceTimingAllowedForLineType,
} from './contractLineTimingRule';
import { resolveCadenceOwner } from './recurringTiming';

export type RecurringBillingTiming = 'arrears' | 'advance';

export const DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER: CadenceOwner = 'client';
export const DEFAULT_RECURRING_AUTHORING_BILLING_TIMING: RecurringBillingTiming = 'arrears';

type ResolveRecurringAuthoringPolicyInput = {
  /**
   * The contract line type the policy is resolved for (post-update type on
   * updates). Required on purpose: the timing rule depends on it, so every caller
   * has to state it. `null` means the type is genuinely unknown (no rule applies).
   */
  lineType: string | null;
  cadenceOwner?: CadenceOwner | null;
  fallbackCadenceOwner?: CadenceOwner | null;
  defaultCadenceOwner?: CadenceOwner | null;
  /** The timing the user explicitly asked for. Never coerced. */
  billingTiming?: RecurringBillingTiming | null;
  /** The stored or inherited timing, reused when no explicit value is given. */
  fallbackBillingTiming?: RecurringBillingTiming | null;
  /** A contract-wide timing (wizards) that applies only to lines where it is allowed. */
  contractWideBillingTiming?: RecurringBillingTiming | null;
  enableProration?: boolean | null;
  billingCycleAlignment?: BillingCycleAlignment | null;
  fallbackBillingCycleAlignment?: BillingCycleAlignment | null;
  /** The frequency the request itself asks for. Never coerced silently. */
  billingFrequency?: string | null;
  /** The stored or inherited frequency, reused when no explicit value is given. */
  fallbackBillingFrequency?: string | null;
  /** A contract-wide frequency (wizards) used when a line states none. */
  contractWideBillingFrequency?: string | null;
  /**
   * `clients.billing_cycle` of the client that owns the contract. Absent when
   * there is no client yet (templates, presets): then no frequency rule applies.
   */
  clientBillingCycle?: string | null;
};

export type RecurringAuthoringPolicy = {
  cadenceOwner: CadenceOwner;
  billingTiming: RecurringBillingTiming;
  enableProration: boolean;
  billingCycleAlignment: BillingCycleAlignment;
  /**
   * The frequency to persist. Under client cadence with a known client cycle
   * this is that cycle for anything the request actually authors; a stored
   * divergent value on an untouched legacy line passes through unchanged.
   * `null` when the caller supplied no frequency anywhere (the caller keeps its
   * own default).
   */
  billingFrequency: string | null;
};

function resolveAuthoringBillingTiming(
  input: ResolveRecurringAuthoringPolicyInput,
): RecurringBillingTiming {
  if (!isAdvanceTimingAllowedForLineType(input.lineType)) {
    // 1. An explicit advance choice on an arrears-only line is a mistake: reject it.
    if (input.billingTiming === 'advance') {
      throw new ContractLineTimingNotAllowedError();
    }
    // 2. Inherited, contract-wide and stale stored values normalize to arrears.
    return 'arrears';
  }
  // 3. Advance is allowed: explicit, then contract-wide, then stored, then the default.
  return (
    input.billingTiming
    ?? input.contractWideBillingTiming
    ?? input.fallbackBillingTiming
    ?? DEFAULT_RECURRING_AUTHORING_BILLING_TIMING
  );
}

/**
 * Under client cadence the engine derives service periods from the client's
 * billing cycle, so the line's own frequency is never read: the rate is per
 * client billing period. This resolves what to persist.
 *
 * An unchanged value is not a change — the refusal fires only when the REQUEST
 * authors a divergent frequency, or moves the line onto the client schedule
 * while a divergent frequency is stored. Everything else (a legacy mismatched
 * line being renamed, an API client echoing back the stored object) passes
 * through with its stored frequency byte-identical.
 */
function resolveAuthoringBillingFrequency(
  input: ResolveRecurringAuthoringPolicyInput,
  cadenceOwner: CadenceOwner,
): string | null {
  const explicit = input.billingFrequency ?? null;
  const contractWide = input.contractWideBillingFrequency ?? null;
  const fallback = input.fallbackBillingFrequency ?? null;
  const authored = explicit ?? contractWide ?? fallback;

  const clientCycle = canonicalCadenceName(input.clientBillingCycle);
  const storedFrequency = canonicalCadenceName(fallback);
  const requestedFrequency = canonicalCadenceName(explicit ?? contractWide);
  const requestsFrequencyChange =
    requestedFrequency !== null && (storedFrequency === null || requestedFrequency !== storedFrequency);
  const requestedCadenceOwner = input.cadenceOwner ?? null;
  const storedCadenceOwner = input.fallbackCadenceOwner ?? null;
  const requestsCadenceOwnerChange =
    requestedCadenceOwner !== null && requestedCadenceOwner !== storedCadenceOwner;

  // Contract cadence honours the authored frequency, but only the ones it can
  // actually materialize: anything else creates no service periods while the
  // line's client-cadence periods are retired, and the engine refuses the
  // charge. A request that authors the frequency, or moves the line onto the
  // contract's own schedule, must therefore state a supported one. An untouched
  // legacy row passes through, same as the client-cadence rule below. With no
  // known client cycle (templates, presets) the per-path supported-frequency
  // validation still applies and names the line type instead.
  if (cadenceOwner !== 'client') {
    const effectiveFrequency = canonicalCadenceName(authored);
    if (
      clientCycle !== null
      && (requestsFrequencyChange || requestsCadenceOwnerChange)
      && effectiveFrequency !== null
      && !isSupportedContractCadenceFrequency(effectiveFrequency)
    ) {
      throw new ClientCadenceFrequencyNotAllowedError({
        authoredFrequency: effectiveFrequency,
        clientBillingCycle: clientCycle,
      });
    }
    return authored;
  }
  // With no known client cycle there is nothing to normalize against.
  if (clientCycle === null) {
    return authored;
  }

  if (requestsFrequencyChange) {
    if (requestedFrequency !== clientCycle) {
      throw new ClientCadenceFrequencyNotAllowedError({
        authoredFrequency: requestedFrequency,
        clientBillingCycle: clientCycle,
      });
    }
    return clientCycle;
  }

  if (requestsCadenceOwnerChange && storedFrequency !== null && storedFrequency !== clientCycle) {
    // Moving a divergent line onto the client schedule would silently start
    // billing its rate every client period. Make the user choose.
    throw new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: storedFrequency,
      clientBillingCycle: clientCycle,
    });
  }

  // An untouched legacy mismatch keeps its stored frequency; a new line with no
  // authored frequency normalizes to the cycle the engine will actually bill.
  return fallback ?? clientCycle;
}

// Authoring defaults stay explicit here so wizard, inline edit, preset, repository,
// and API write paths can share one recurrence policy instead of inventing per-path fallbacks.
export function resolveRecurringAuthoringPolicy(
  input: ResolveRecurringAuthoringPolicyInput,
): RecurringAuthoringPolicy {
  const enableProration = Boolean(input.enableProration ?? false);
  const resolvedCadenceOwner =
    input.cadenceOwner
    ?? input.fallbackCadenceOwner
    ?? input.defaultCadenceOwner;

  if (!resolvedCadenceOwner) {
    throw new Error(
      'Recurring authoring requires an explicit cadence owner or a stored cadence owner to reuse.',
    );
  }

  const cadenceOwner = resolveCadenceOwner(resolvedCadenceOwner);

  return {
    cadenceOwner,
    billingTiming: resolveAuthoringBillingTiming(input),
    enableProration,
    billingCycleAlignment: resolveBillingCycleAlignmentForCompatibility({
      billingCycleAlignment: input.billingCycleAlignment,
      enableProration,
      fallbackAlignment: input.fallbackBillingCycleAlignment,
    }),
    billingFrequency: resolveAuthoringBillingFrequency(input, cadenceOwner),
  };
}
