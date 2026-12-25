/**
 * Prepaid hour-block rollforward — pure computation over block ledger facts.
 *
 * Sources: `hour_blocks` rows (issuance, expiration, void),
 * `hour_block_time_allocations` rows (burn attributed to the time entry's
 * `work_date`, so the nightly reconcile's delete/re-create churn cannot move
 * burn between months), and `hour_block_audit` rows (settled-expiry dates for
 * manual/contract-end expirations, and `adjustment` events).
 *
 * Valuation: a block's liability is the cash it was purchased for
 * (`purchase_amount`), recognised proportionally as minutes burn —
 * per-minute value = purchase_amount ÷ total_minutes. Grants and comped
 * blocks (purchase_amount 0) carry no liability regardless of hourly_rate.
 *
 * Movement model (signed like the bucket/credit columns):
 *  - issued      = purchase amount in the month the block was finalized
 *  - applied     = −burn recognised in M × per-minute value (capped at the
 *                  minutes the block actually holds)
 *  - adjustments = in-month remaining-minute adjustments × per-minute value,
 *                  plus invoice-void reversals (liability stays in [0, purchase])
 *  - expired     = −unburned value written off by expiration inside M
 *  - opening     = outstanding value at the start of M
 *  - closing     = outstanding value at the end of M (0 once extinguished)
 *  Invariant: opening + issued + applied + adjustments + expired = closing.
 *
 * Burn recorded before a pending block's invoice is finalized carries no
 * earlier liability: its recognition date is clamped up to the issuance date,
 * so pre-finalization draws land in the issuance month's `applied` and the
 * movement identity stays balanced. Expiry is projected from the block's own
 * dates rather than gated on the nightly job's status flip: a report viewed
 * at a future month shows what the liability would be if nothing changed
 * between now and then. A block whose expiry was settled by a manual or
 * contract-end expiration (audit-dated, since those paths may not set
 * `expiration_date`) is written off on that settled date when it is earlier
 * than `expiration_date`, and a block the expiry job has since processed
 * composes to the same figure — settled months never restate.
 */

import { monthRange } from './month';
import type { HourBlockDetailRow } from './types';

export interface HourBlockAllocationInput {
  /** ISO timestamp or YYYY-MM-DD prefix; attribution uses the calendar date. */
  date: string;
  minutes: number;
}

export interface HourBlockAdjustmentInput {
  /** ISO timestamp or YYYY-MM-DD prefix; recognition date for the delta. */
  date: string;
  /** Signed minutes added to (+) or removed (−) from the block's remaining. */
  minutes: number;
  /** Locked balance recorded by adjustHourBlockRemaining, before the delta. */
  previousRemainingMinutes?: number | null;
}

export interface HourBlockInput {
  blockId: string;
  clientId: string;
  serviceName: string;
  /** Owning contract's name for contract-issued blocks; null for ad-hoc. */
  contractName: string | null;
  currencyCode: string;
  /** Cents per hour (display only; liability is valued at purchase_amount). */
  hourlyRate: number;
  totalMinutes: number;
  /** Cash billed for the block, minor units — the valuation basis. */
  purchaseAmount: number;
  status: string;
  purchasedAt: string | null;
  expirationDate: string | null;
  voidedAt: string | null;
  /**
   * Earliest settled-expiry audit date (manual or contract-end expiration)
   * including blocks subsequently voided. When set it participates in the
   * earliest write-off date alongside expirationDate and voidedAt,
   * so early manual expiry lands in the month the block actually stopped
   * being usable. When null, `expirationDate` itself is projected.
   */
  expiredAt: string | null;
  /** Remaining-minute adjustments from `hour_block_audit` (type 'adjustment'). */
  adjustments: HourBlockAdjustmentInput[];
  allocations: HourBlockAllocationInput[];
}

export interface HourBlockMovement {
  opening: number;
  issued: number;
  applied: number;
  adjustments: number;
  expired: number;
  closing: number;
  detail: HourBlockDetailRow;
}

function numberOrZero(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function signedZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Calendar date ('YYYY-MM-DD') of an ISO timestamp or date value. */
function datePart(value: string): string {
  return value.slice(0, 10);
}

/**
 * Liability per burned minute: the purchase amount spread over the block's
 * full allowance. Comped/granted blocks (no cash) value at zero — an hourly
 * rate on a grant is a discount reference, not deferred revenue.
 */
export function blockValuePerMinute(purchaseAmount: number, totalMinutes: number): number {
  const cash = Math.max(0, numberOrZero(purchaseAmount));
  const minutes = Math.max(0, numberOrZero(totalMinutes));
  if (cash === 0 || minutes === 0) return 0;
  return cash / minutes;
}

/** Burn attribution up to and including `day` (allocations are dated events). */
function burnThrough(allocations: HourBlockAllocationInput[], day: string): number {
  return allocations.reduce((sum, a) => (datePart(a.date) <= day ? sum + Math.max(0, numberOrZero(a.minutes)) : sum), 0);
}

/**
 * The date the block's remaining liability is extinguished (expiration or
 * void), or null when it stays outstanding until burned. Expiration is
 * projected from the block's own dates rather than waiting for the nightly
 * expiry job to flip the status: once `expiration_date` passes, the block is
 * unusable, so a report viewed at or after that date writes the residual
 * off. An expiry that was actually processed (manual, contract-end, or the
 * job's auto_expiration audit) is authoritative when earlier, and a block
 * the job flips later composes to the same projected figure, so settled
 * months never restate.
 */
function extinguishEvent(input: HourBlockInput): { date: string; kind: 'expiration' | 'void' } | null {
  if (input.status === 'pending') return null;
  const expirationDates = [
    input.expirationDate,
    input.status === 'expired' || input.status === 'voided' ? input.expiredAt : null,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0).map(datePart).sort();
  const expiration = expirationDates[0];
  const voidDate = input.status === 'voided' && input.voidedAt ? datePart(input.voidedAt) : null;
  if (voidDate && (!expiration || voidDate < expiration)) {
    return { date: voidDate, kind: 'void' };
  }
  // Voiding an unused invoice after expiration must preserve that earlier
  // write-off, including its classification, in already-closed months.
  return expiration ? { date: expiration, kind: 'expiration' } : null;
}

interface LedgerDay {
  burnMinutes: number;
  adjustments: HourBlockAdjustmentInput[];
}

/**
 * Movement of one block in one calendar month, plus its detail row. Pending
 * blocks and never-issued blocks contribute nothing.
 */
export function computeHourBlockMovement(month: string, input: HourBlockInput): HourBlockMovement {
  const { start, endExclusive } = monthRange(month);
  const total = Math.max(0, numberOrZero(input.totalMinutes));
  const purchaseAmount = Math.max(0, numberOrZero(input.purchaseAmount));
  const perMinute = blockValuePerMinute(purchaseAmount, total);
  const settlement = extinguishEvent(input);
  const extinguish = settlement?.date ?? null;

  const zeroDetail = (minutesBurned: number): HourBlockDetailRow => ({
    blockId: input.blockId,
    clientId: input.clientId,
    serviceName: input.serviceName,
    contractName: input.contractName,
    currencyCode: input.currencyCode,
    totalMinutes: total,
    minutesBurned,
    remainingMinutes: Math.max(0, total - minutesBurned),
    hourlyRate: Math.max(0, numberOrZero(input.hourlyRate)),
    valueRemaining: Math.max(0, total - minutesBurned) * perMinute,
    status: input.status,
    purchasedAt: input.purchasedAt ? datePart(input.purchasedAt) : null,
    expirationDate: input.expirationDate ? datePart(input.expirationDate) : null,
    purchaseAmount,
    movement: { opening: 0, issued: 0, applied: 0, adjustments: 0, expired: 0, closing: 0 },
  });

  const eligible =
    input.status !== 'pending' &&
    input.purchasedAt !== null &&
    datePart(input.purchasedAt) < endExclusive;

  if (!eligible) {
    return { opening: 0, issued: 0, applied: 0, adjustments: 0, expired: 0, closing: 0, detail: zeroDetail(0) };
  }

  const purchasedDate = datePart(input.purchasedAt as string);

  // A block extinguished before the month began carries no liability into it
  // (its write-off landed in an earlier month). Detail shows burn frozen at
  // extinction: the block could not burn after it.
  if (extinguish !== null && extinguish < start) {
    const frozenBurn = Math.min(total, burnThrough(input.allocations, extinguish));
    return {
      opening: 0,
      issued: 0,
      applied: 0,
      adjustments: 0,
      expired: 0,
      closing: 0,
      detail: zeroDetail(frozenBurn),
    };
  }

  // Burn recognition date is clamped up to the issuance date: pre-issuance
  // draws (recorded while the block was still pending) are recognised in the
  // issuance month, so they appear in `applied` rather than vanishing.
  const days = new Map<string, LedgerDay>();
  const ledgerDay = (rawDate: string): LedgerDay => {
    const raw = datePart(rawDate);
    const date = raw < purchasedDate ? purchasedDate : raw;
    let day = days.get(date);
    if (!day) {
      day = { burnMinutes: 0, adjustments: [] };
      days.set(date, day);
    }
    return day;
  };
  for (const allocation of input.allocations) {
    const minutes = Math.max(0, numberOrZero(allocation.minutes));
    if (minutes === 0) continue;
    ledgerDay(allocation.date).burnMinutes += minutes;
  }
  for (const adjustment of input.adjustments ?? []) {
    const minutes = Number(adjustment.minutes);
    if (!Number.isFinite(minutes) || minutes === 0) continue;
    ledgerDay(adjustment.date).adjustments.push({ ...adjustment, minutes });
  }

  // Replay the block's whole life in day order. Value (cents) and outstanding
  // minutes move together; the balance identity holds by construction because
  // the write-off zeroes the residual value exactly.
  let opening = 0;
  let issued = 0;
  let applied = 0;
  let adjustments = 0;
  let expired = 0;

  let liveMinutes = 0; // outstanding recognised allowance minutes
  let liveValue = 0; // cents
  let recognisedBurn = 0;
  let openingCaptured = false;
  // Round the outstanding balance, not each allocation's independent share.
  // This makes splitting an entry immaterial and clears the last cent when
  // the final minute is consumed (including negative adjustments).
  const valueOf = (minutes: number): number => Math.min(purchaseAmount, Math.max(0, Math.round(minutes * perMinute)));

  const captureOpening = (date: string): void => {
    if (!openingCaptured && date >= start) {
      opening = liveValue;
      openingCaptured = true;
    }
  };

  const applyBurn = (minutes: number, record: boolean): void => {
    const recognised = Math.min(minutes, Math.max(0, liveMinutes));
    if (recognised <= 0) return;
    liveMinutes -= recognised;
    recognisedBurn += recognised;
    const nextValue = valueOf(liveMinutes);
    const cents = liveValue - nextValue;
    liveValue = nextValue;
    if (record) applied -= cents;
  };

  const applyAdjustment = (event: HourBlockAdjustmentInput, record: boolean): void => {
    // Liability stays within [0, purchase]: clamp the outstanding minutes to
    // [0, total] (adjustHourBlockRemaining floors at 0; the ceiling keeps the
    // rollforward consistent with the single issuance amount).
    const target = Math.min(Math.max(0, liveMinutes + event.minutes), total);
    const delta = target - liveMinutes;
    if (delta === 0) return;
    const nextValue = valueOf(target);
    const cents = nextValue - liveValue;
    liveMinutes = target;
    liveValue = nextValue;
    if (record) adjustments += cents;
  };

  // 1. Issuance. The balance always carries the purchase through the replay
  // (the block existed before M when purchased before M); only the `issued`
  // column is month-scoped.
  captureOpening(purchasedDate);
  if (purchasedDate >= start) issued = purchaseAmount;
  liveMinutes = total;
  liveValue = purchaseAmount;

  // 2. Replay each work day. An adjustment's locked pre-change balance tells
  // us how much of that day's burn preceded it. Allocation created_at cannot
  // provide this order: reconciliation deletes/recreates those rows. Retain
  // audit timestamp order, and keep the legacy burn-first fallback for old
  // adjustments without a balance snapshot.
  for (const [date, day] of [...days].sort(([left], [right]) => left.localeCompare(right))) {
    if (date >= endExclusive) break;
    if (extinguish !== null && date > extinguish) break;
    const inMonth = date >= start;
    captureOpening(date);
    let burnRemaining = day.burnMinutes;
    day.adjustments.sort((left, right) => left.date.localeCompare(right.date));
    for (const adjustment of day.adjustments) {
      const previous = adjustment.previousRemainingMinutes;
      const beforeAdjustment = typeof previous === 'number' && Number.isFinite(previous) && previous >= 0
        ? Math.min(burnRemaining, Math.max(0, liveMinutes - previous))
        : burnRemaining;
      applyBurn(beforeAdjustment, inMonth);
      burnRemaining -= beforeAdjustment;
      applyAdjustment(adjustment, inMonth);
    }
    applyBurn(burnRemaining, inMonth);
  }

  // Keep the unused allowance visible on an expired block, but value it at
  // its closing liability below. Adjustments are already included here.
  const remaining = liveMinutes;

  // 3. Write-off. Capture the pre-write-off balance as the month's opening
  // when no in-month event did (expired block with no activity in M).
  if (extinguish !== null && extinguish >= start && extinguish < endExclusive) {
    captureOpening(extinguish);
    if (settlement?.kind === 'void') adjustments -= Math.max(0, liveValue);
    else expired = -Math.max(0, liveValue);
    liveMinutes = 0;
    liveValue = 0;
  }

  const closing = extinguish === null || extinguish >= endExclusive ? liveValue : 0;
  if (!openingCaptured) {
    // No event at/after the month start and no in-month write-off (a block
    // whose activity all predates M and stays outstanding): the replay's
    // residual is both the carried-in opening and the closing.
    opening = liveValue;
  }

  const signed = {
    opening: signedZero(opening),
    issued: signedZero(issued),
    applied: signedZero(applied),
    adjustments: signedZero(adjustments),
    expired: signedZero(expired),
    closing: signedZero(closing),
  };

  return {
    ...signed,
    detail: {
      blockId: input.blockId,
      clientId: input.clientId,
      serviceName: input.serviceName,
      contractName: input.contractName,
      currencyCode: input.currencyCode,
      totalMinutes: total,
      minutesBurned: recognisedBurn,
      remainingMinutes: remaining,
      hourlyRate: Math.max(0, numberOrZero(input.hourlyRate)),
      valueRemaining: signed.closing,
      status: input.status,
      purchasedAt: purchasedDate,
      expirationDate: input.expirationDate ? datePart(input.expirationDate) : null,
      purchaseAmount,
      movement: { ...signed },
    },
  };
}

/** Whether a block contributes any nonzero figure to the selected month. */
export function blockContributesToMonth(movement: HourBlockMovement): boolean {
  return (
    movement.opening !== 0 ||
    movement.issued !== 0 ||
    movement.applied !== 0 ||
    movement.adjustments !== 0 ||
    movement.expired !== 0 ||
    movement.closing !== 0
  );
}

export interface HourBlocksRollforward {
  opening: number;
  issued: number;
  applied: number;
  adjustments: number;
  expired: number;
  closing: number;
  details: HourBlockDetailRow[];
}

/** Aggregate per client×currency rollforward across every block. */
export function computeHourBlocksRollforward(
  month: string,
  blocks: HourBlockInput[],
): Map<string, HourBlocksRollforward> {
  const byClientCurrency = new Map<string, HourBlocksRollforward>();
  for (const block of blocks) {
    const movement = computeHourBlockMovement(month, block);
    if (!blockContributesToMonth(movement)) continue;
    const key = `${block.clientId}\u0000${block.currencyCode || 'USD'}`;
    const aggregate = byClientCurrency.get(key) ?? {
      opening: 0,
      issued: 0,
      applied: 0,
      adjustments: 0,
      expired: 0,
      closing: 0,
      details: [],
    };
    aggregate.opening += movement.opening;
    aggregate.issued += movement.issued;
    aggregate.applied += movement.applied;
    aggregate.adjustments += movement.adjustments;
    aggregate.expired += movement.expired;
    aggregate.closing += movement.closing;
    aggregate.details.push(movement.detail);
    byClientCurrency.set(key, aggregate);
  }
  return byClientCurrency;
}
