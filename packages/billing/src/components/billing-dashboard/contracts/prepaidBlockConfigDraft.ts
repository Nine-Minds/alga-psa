import { fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import {
  PREPAID_BLOCK_MAX_ROLLOVER_PERIODS,
  type CadenceOwner,
  type IPrepaidBlockConfigFields,
  type PrepaidBlockIssueMode,
  type PrepaidBlockReplenishmentTier,
} from '@alga-psa/types';
import { normalizeToMonthlyCents, type RecurringPeriodAmount } from '@alga-psa/shared/billingClients/recurringMemberRate';
import type { PrepaidBlockConfigInput } from '../../../services/prepaidBlockConfigService';

/**
 * UI draft for the Prepaid Block config editor. Hours are free text so
 * fractional blocks ("1.5") can be typed; the stored unit is integer minutes.
 * Money stays in minor units of the contract currency end to end. Until the
 * user types a price the block follows the catalog: it is submitted as a null
 * price (`inherited`), and each block is priced at hours x the sold-as
 * service's catalog price on the day it is issued. A typed price is stored as
 * a custom price that no catalog change touches.
 */
export interface PrepaidBlockConfigDraft {
  /** 'cadence' = one block per billing period, billed in advance; the consumption triggers and expiry do not apply. */
  issueMode: PrepaidBlockIssueMode;
  /** Cadence only: further periods unused hours carry over ('0'..'12'). */
  rolloverPeriods: string;
  hours: string;
  /** Minor units; only meaningful when priceManual. */
  priceMinor: number | undefined;
  /** False = follows the catalog price (submitted as null); true = custom price `priceMinor`. */
  priceManual: boolean;
  soldAsServiceId: string | null;
  /** '' = never expires. */
  expiryMonths: string;
  triggerOnExhaustion: boolean;
  /** '' = no threshold trigger. */
  thresholdPercent: string;
  triggerOnExpiry: boolean;
  triggerOnRenewal: boolean;
  replenishmentTier: PrepaidBlockReplenishmentTier;
}

export type PrepaidBlockDraftErrorCode =
  | 'hoursInvalid'
  | 'priceInvalid'
  | 'expiryInvalid'
  | 'thresholdInvalid'
  | 'rolloverInvalid'
  | 'serviceRequired';

export function emptyPrepaidBlockDraft(): PrepaidBlockConfigDraft {
  return {
    issueMode: 'consumption',
    rolloverPeriods: '0',
    hours: '',
    priceMinor: undefined,
    priceManual: false,
    soldAsServiceId: null,
    expiryMonths: '12',
    triggerOnExhaustion: true,
    thresholdPercent: '',
    triggerOnExpiry: true,
    triggerOnRenewal: false,
    replenishmentTier: 'draft',
  };
}

/** Minutes -> editable hours text without float noise (90 -> "1.5", 2400 -> "40"). */
export function minutesToHoursText(minutes: number): string {
  return String(Math.round((minutes / 60) * 1e6) / 1e6);
}

export function hoursTextToMinutes(text: string): number | null {
  const normalized = text.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
  const minutes = parseFloat(normalized) * 60;
  const rounded = Math.round(minutes);
  if (!Number.isFinite(minutes) || Math.abs(minutes - rounded) > 1e-6 || rounded <= 0) return null;
  return rounded;
}

export function draftFromConfig(config: IPrepaidBlockConfigFields & { sold_as_service_id?: string | null }): PrepaidBlockConfigDraft {
  return {
    issueMode: config.issue_mode === 'cadence' ? 'cadence' : 'consumption',
    rolloverPeriods: String(config.rollover_periods ?? 0),
    hours: minutesToHoursText(Number(config.block_minutes)),
    priceMinor: config.block_price == null ? undefined : Number(config.block_price),
    priceManual: config.block_price != null,
    soldAsServiceId: config.sold_as_service_id ?? null,
    expiryMonths: config.expiry_months == null ? '' : String(config.expiry_months),
    triggerOnExhaustion: Boolean(config.trigger_on_exhaustion),
    thresholdPercent: config.trigger_threshold_percent == null ? '' : String(config.trigger_threshold_percent),
    triggerOnExpiry: Boolean(config.trigger_on_expiry),
    triggerOnRenewal: Boolean(config.trigger_on_renewal),
    replenishmentTier: config.replenishment_tier,
  };
}

/** hours x hourly rate, in minor units. Undefined until both are known. */
export function defaultBlockPriceMinor(
  draftHours: string,
  hourlyRateMinor: number | undefined,
): number | undefined {
  const minutes = hoursTextToMinutes(draftHours);
  if (minutes === null || !hourlyRateMinor || hourlyRateMinor <= 0) return undefined;
  return Math.round((minutes * hourlyRateMinor) / 60);
}

/**
 * The block price the draft stands for: the custom price, or (when it follows
 * the catalog) an estimate of hours x `catalogRateMinor`. The server prices a
 * catalog block itself on each issue date, so the estimate is display only.
 */
export function effectiveBlockPriceMinor(
  draft: PrepaidBlockConfigDraft,
  catalogRateMinor: number | undefined,
): number | undefined {
  return draft.priceManual ? draft.priceMinor : defaultBlockPriceMinor(draft.hours, catalogRateMinor);
}

export function draftToInput(
  draft: PrepaidBlockConfigDraft,
): { input: PrepaidBlockConfigInput } | { errors: PrepaidBlockDraftErrorCode[] } {
  const errors: PrepaidBlockDraftErrorCode[] = [];
  const minutes = hoursTextToMinutes(draft.hours);
  if (minutes === null) errors.push('hoursInvalid');
  const price = draft.priceManual ? draft.priceMinor : null;
  if (price === undefined || (price !== null && (!Number.isSafeInteger(price) || price < 0))) errors.push('priceInvalid');

  if (draft.issueMode === 'cadence') {
    const rolloverText = draft.rolloverPeriods.trim();
    const rollover = rolloverText === '' ? 0 : Number(rolloverText);
    if (!Number.isInteger(rollover) || rollover < 0 || rollover > PREPAID_BLOCK_MAX_ROLLOVER_PERIODS) errors.push('rolloverInvalid');
    if (errors.length > 0) return { errors };
    // The consumption triggers and the expiry period do not apply to a block per period;
    // the server refuses explicit values, so they are never sent.
    return {
      input: {
        issue_mode: 'cadence',
        rollover_periods: rollover,
        block_minutes: minutes as number,
        block_price: price as number | null,
        sold_as_service_id: draft.soldAsServiceId,
        expiry_months: null,
        trigger_on_exhaustion: false,
        trigger_threshold_percent: null,
        trigger_on_expiry: false,
        trigger_on_renewal: false,
        replenishment_tier: draft.replenishmentTier,
      },
    };
  }

  const expiryText = draft.expiryMonths.trim();
  const expiry = expiryText === '' ? null : Number(expiryText);
  if (expiry !== null && (!Number.isInteger(expiry) || expiry < 1 || expiry > 120)) errors.push('expiryInvalid');

  const thresholdText = draft.thresholdPercent.trim();
  const threshold = thresholdText === '' ? null : Number(thresholdText);
  if (threshold !== null && (!Number.isInteger(threshold) || threshold < 1 || threshold > 99)) errors.push('thresholdInvalid');

  if (errors.length > 0) return { errors };
  return {
    input: {
      block_minutes: minutes as number,
      block_price: price as number | null,
      sold_as_service_id: draft.soldAsServiceId,
      expiry_months: expiry,
      trigger_on_exhaustion: draft.triggerOnExhaustion,
      trigger_threshold_percent: threshold,
      trigger_on_expiry: expiry === null ? false : draft.triggerOnExpiry,
      trigger_on_renewal: draft.triggerOnRenewal,
      replenishment_tier: draft.replenishmentTier,
    },
  };
}

/** Major-unit number for CurrencyInput from minor units in the contract currency. */
/**
 * Value per hour of a block (price / hours), minor units of the contract currency; undefined until
 * both the size and the price are valid. Rounded once, like the stored block rate.
 */
export function blockRatePerHourMinor(draftHours: string, priceMinor: number | undefined): number | undefined {
  const minutes = hoursTextToMinutes(draftHours);
  if (minutes === null || priceMinor === undefined || !Number.isFinite(priceMinor) || priceMinor < 0) return undefined;
  return Math.round((priceMinor * 60) / minutes);
}

/** Switching modes resets the fields the other mode owns so a stale value is never submitted. */
export function withIssueMode(draft: PrepaidBlockConfigDraft, issueMode: PrepaidBlockIssueMode): PrepaidBlockConfigDraft {
  if (draft.issueMode === issueMode) return draft;
  if (issueMode === 'cadence') {
    return {
      ...draft,
      issueMode,
      rolloverPeriods: '0',
      expiryMonths: '',
      triggerOnExhaustion: false,
      thresholdPercent: '',
      triggerOnExpiry: false,
      triggerOnRenewal: false,
    };
  }
  const defaults = emptyPrepaidBlockDraft();
  return {
    ...draft,
    issueMode,
    rolloverPeriods: '0',
    expiryMonths: defaults.expiryMonths,
    triggerOnExhaustion: defaults.triggerOnExhaustion,
    thresholdPercent: defaults.thresholdPercent,
    triggerOnExpiry: defaults.triggerOnExpiry,
    triggerOnRenewal: defaults.triggerOnRenewal,
  };
}

export function minorToMajor(minor: number | undefined, currencyCode: string, locale?: string): number | undefined {
  return minor === undefined ? undefined : fromMinorUnits(minor, locale, currencyCode);
}

export function majorToMinor(major: number | undefined, currencyCode: string, locale?: string): number | undefined {
  return major === undefined || Number.isNaN(major) ? undefined : toMinorUnits(major, locale, currencyCode);
}

/**
 * A Prepaid Block line as authored in a wizard: its own Hourly services plus the block
 * config draft. `hourly_rate` is minor units (contract currency in the client wizard;
 * template rates are optional and currency-neutral).
 */
export interface PrepaidBlockLineDraft {
  name?: string;
  /**
   * `catalog_rate` is the service's catalog price in the contract currency when it was
   * picked; it only feeds the follow-catalog block price estimate and is never submitted.
   */
  services: Array<{ service_id: string; service_name?: string; hourly_rate?: number; catalog_rate?: number }>;
  block: PrepaidBlockConfigDraft;
  /**
   * The block line's OWN schedule, carried through the editable draft so a resumed
   * mixed draft re-saves the stored values instead of the contract-wide answer (which
   * would move a contract-anniversary block onto the client's schedule at the same
   * frequency — an anchor change the monthly-total guard cannot see). Absent means
   * "whatever the contract-wide answer is", which is what a newly authored block gets.
   */
  cadence_owner?: CadenceOwner;
  billing_frequency?: string;
}

export function emptyPrepaidBlockLineDraft(): PrepaidBlockLineDraft {
  return { name: '', services: [{ service_id: '', service_name: '', hourly_rate: undefined }], block: emptyPrepaidBlockDraft() };
}

/** Rate used for the overage display and the sold-as default: the sold-as service's rate, else the first service's. */
export function prepaidLineSoldAsRate(line: PrepaidBlockLineDraft): number | undefined {
  const picked = line.services.filter((s) => s.service_id);
  const target = picked.find((s) => s.service_id === line.block.soldAsServiceId) ?? picked[0];
  return target?.hourly_rate || undefined;
}

/**
 * Per-hour rate behind the follow-catalog block price estimate: the sold-as service's
 * catalog price when it was picked in this session, else its hourly rate (a resumed
 * draft carries no catalog price; the wizard prefills the hourly rate from the catalog).
 */
export function prepaidLineCatalogRate(line: PrepaidBlockLineDraft): number | undefined {
  const picked = line.services.filter((s) => s.service_id);
  const target = picked.find((s) => s.service_id === line.block.soldAsServiceId) ?? picked[0];
  return target?.catalog_rate || target?.hourly_rate || undefined;
}

/**
 * Block price of a parsed line for display: its custom price, or the follow-catalog
 * estimate (hours x catalog rate). Undefined when the catalog rate is unknown.
 */
export function prepaidLineBlockPriceMinor(
  line: PrepaidBlockLineDraft,
  input: PrepaidBlockConfigInput,
): number | undefined {
  return input.block_price ?? defaultBlockPriceMinor(line.block.hours, prepaidLineCatalogRate(line));
}

/** The contract-wide answer a block line without its own schedule inherits. */
export type PrepaidBlockCadenceContext = {
  contractCadenceOwner?: CadenceOwner;
  /** The owning client's billing cycle; what a client-cadence block actually bills on. */
  clientBillingCycle?: string | null;
};

/**
 * The frequency a Prepaid Block line bills on: its own schedule when it has one, else the
 * contract-wide answer. Under client cadence that is the client's billing cycle, because the
 * engine derives the periods from the client's schedule (the same rule the fixed lines use).
 */
function effectivePrepaidBlockFrequency(
  line: PrepaidBlockLineDraft,
  billingFrequency: string | null | undefined,
  cadence?: PrepaidBlockCadenceContext,
): string | null | undefined {
  const owner = line.cadence_owner ?? cadence?.contractCadenceOwner ?? 'client';
  const authored = line.billing_frequency ?? billingFrequency;
  return owner === 'client' ? cadence?.clientBillingCycle ?? authored : authored;
}

/**
 * Per-period fee of each cadence-mode Prepaid Block line (one block per billing period, billed in
 * advance), tagged with the cadence it bills on, for the wizard's total. A block that follows the
 * catalog adds its estimate (hours x catalog rate). Consumption blocks bill when issued, not on a
 * cadence, so they add nothing; a draft that does not validate or price yet adds nothing.
 */
export function cadencePrepaidBlockPeriodAmounts(
  lines: ReadonlyArray<PrepaidBlockLineDraft>,
  billingFrequency: string | null | undefined,
  cadence?: PrepaidBlockCadenceContext,
): RecurringPeriodAmount[] {
  const out: RecurringPeriodAmount[] = [];
  for (const line of lines) {
    if (line.block.issueMode !== 'cadence' || !line.services.some((service) => service.service_id)) continue;
    const parsed = draftToInput(line.block);
    if (!('input' in parsed)) continue;
    const periodCents = prepaidLineBlockPriceMinor(line, parsed.input);
    if (periodCents === undefined) continue;
    out.push({
      periodCents,
      frequency: effectivePrepaidBlockFrequency(line, billingFrequency, cadence),
    });
  }
  return out;
}

/** Monthly-normalized fee of the cadence-mode Prepaid Block lines (see {@link cadencePrepaidBlockPeriodAmounts}). */
export function cadencePrepaidBlocksMonthlyCents(
  lines: ReadonlyArray<PrepaidBlockLineDraft>,
  billingFrequency: string | null | undefined,
  cadence?: PrepaidBlockCadenceContext,
): number {
  return cadencePrepaidBlockPeriodAmounts(lines, billingFrequency, cadence).reduce(
    (sum, amount) => sum + normalizeToMonthlyCents(amount.periodCents, amount.frequency),
    0,
  );
}

export type PrepaidBlockLineSubmission = {
  name?: string;
  services: Array<{ service_id: string; service_name?: string; hourly_rate?: number }>;
  block: PrepaidBlockConfigInput;
  /** See {@link PrepaidBlockLineDraft.cadence_owner}; mirrors `ClientPrepaidBlockLineInput`. */
  cadence_owner?: CadenceOwner;
  billing_frequency?: string;
};

/**
 * Convert wizard drafts to submission entries. Lines with no picked service are dropped
 * (the wizard treats them as not yet started); a line with services but an invalid block
 * config reports its draft error codes.
 */
export function prepaidLineDraftsToSubmission(
  lines: PrepaidBlockLineDraft[] | undefined,
): { lines: PrepaidBlockLineSubmission[] } | { errors: Array<{ lineIndex: number; codes: PrepaidBlockDraftErrorCode[] }> } {
  const out: PrepaidBlockLineSubmission[] = [];
  const errors: Array<{ lineIndex: number; codes: PrepaidBlockDraftErrorCode[] }> = [];
  (lines ?? []).forEach((line, lineIndex) => {
    const services = line.services.filter((s) => s.service_id);
    if (services.length === 0) return;
    const parsed = draftToInput(line.block);
    if ('errors' in parsed) {
      errors.push({ lineIndex, codes: parsed.errors });
      return;
    }
    out.push({
      name: line.name?.trim() || undefined,
      // The line's own schedule, when it has one, goes back out exactly as it came in:
      // the save resolves each block entry against its own values, not the contract-wide ones.
      ...(line.cadence_owner ? { cadence_owner: line.cadence_owner } : {}),
      ...(line.billing_frequency ? { billing_frequency: line.billing_frequency } : {}),
      services: services.map((s) => ({
        service_id: s.service_id,
        service_name: s.service_name,
        hourly_rate: s.hourly_rate,
      })),
      block: parsed.input,
    });
  });
  return errors.length > 0 ? { errors } : { lines: out };
}

/** Resumed/persisted submission entry -> editable draft. */
export function prepaidLineDraftFromSubmission(entry: PrepaidBlockLineSubmission): PrepaidBlockLineDraft {
  const { block } = entry;
  return {
    name: entry.name ?? '',
    cadence_owner: entry.cadence_owner,
    billing_frequency: entry.billing_frequency,
    services: entry.services.map((s) => ({ ...s })),
    block: {
      issueMode: block.issue_mode === 'cadence' ? 'cadence' : 'consumption',
      rolloverPeriods: String(block.rollover_periods ?? 0),
      hours: minutesToHoursText(block.block_minutes),
      priceMinor: block.block_price ?? undefined,
      priceManual: block.block_price != null,
      soldAsServiceId: block.sold_as_service_id ?? null,
      expiryMonths: block.expiry_months == null ? '' : String(block.expiry_months),
      triggerOnExhaustion: Boolean(block.trigger_on_exhaustion),
      thresholdPercent: block.trigger_threshold_percent == null ? '' : String(block.trigger_threshold_percent),
      triggerOnExpiry: Boolean(block.trigger_on_expiry),
      triggerOnRenewal: Boolean(block.trigger_on_renewal),
      replenishmentTier: block.replenishment_tier ?? 'draft',
    },
  };
}
