/**
 * Contracts, strict validators, deterministic fingerprinting, pure lifecycle
 * state machine, and S14 transition payload types for marketplace reconciliation
 * issues (plan pl-1c2265e9, slice S9, feature F022).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: pure types, validators, and evaluators; zero UI, routes, workflow
 * emitters, or mutations to catalogue, contract, or billing tables.
 */
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import {
  MarketplaceMappingError,
  assertHalfOpenInterval,
  parseIsoTimestampMs,
} from './catalogMappingContracts';
import type {
  MarketplaceBillingHoldReason,
  MarketplaceContractItemReconciliationResult,
  MarketplaceLastGoodEvidence,
  MarketplaceReconciliationProvenance,
  MarketplaceReconciliationVariance,
} from './contractBindingContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

/**
 * Actionable variance codes permitted as durable reconciliation issues.
 * Expected-variance codes (`expected_pool_residual`,
 * `expected_contracted_commitment`, `expected_cost_only_attribution`) are
 * intentionally excluded and must NEVER be persisted as issues.
 */
export const MARKETPLACE_RECONCILIATION_ISSUE_CODES = [
  'over_allocated',
  'billed_quantity_variance',
  'conflicting_identity_claim',
  'unallocated_pool_assignment',
  'missing_evidence',
  'stale_evidence',
  'incomplete_coverage',
  'missing_price_evidence',
  'stale_price_evidence',
  'currency_mismatch',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'overlapping_authority',
] as const;
export type MarketplaceReconciliationIssueCode =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_CODES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES = [
  'warning',
  'blocking',
] as const;
export type MarketplaceReconciliationIssueSeverity =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_SCOPES = [
  'contract_item',
  'pool',
  'pricing',
] as const;
export type MarketplaceReconciliationIssueScope =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_SCOPES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_STATUSES = [
  'open',
  'acknowledged',
  'resolved',
] as const;
export type MarketplaceReconciliationIssueStatus =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_STATUSES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES = [
  'opened',
  'acknowledged',
  'resolved',
  'reopened',
] as const;
export type MarketplaceReconciliationIssueEventType =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES)[number];

export const MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS = [
  'reconciliation_cleared',
  'mapping_repaired',
  'operator_resolved',
] as const;
export type MarketplaceReconciliationResolutionKind =
  (typeof MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS)[number];

export type MarketplaceReconciliationAutoResolutionKind =
  | 'reconciliation_cleared'
  | 'mapping_repaired';

export type MarketplaceReconciliationIssueErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_status'
  | 'invalid_transition'
  | 'invalid_reason'
  | 'invalid_actor'
  | 'issue_not_found'
  | 'binding_not_found'
  | 'invalid_repair_target'
  | 'duplicate_conflict';

export class MarketplaceReconciliationIssueError extends Error {
  public readonly code: MarketplaceReconciliationIssueErrorCode;

  constructor(code: MarketplaceReconciliationIssueErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceReconciliationIssueError';
    this.code = code;
  }
}

const ACTIONABLE_ISSUE_CODE_SET = new Set<string>(
  MARKETPLACE_RECONCILIATION_ISSUE_CODES
);
const ISSUE_SEVERITY_SET = new Set<string>(
  MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES
);
const ISSUE_SCOPE_SET = new Set<string>(MARKETPLACE_RECONCILIATION_ISSUE_SCOPES);
const ISSUE_STATUS_SET = new Set<string>(MARKETPLACE_RECONCILIATION_ISSUE_STATUSES);
const ISSUE_EVENT_TYPE_SET = new Set<string>(
  MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES
);
const RESOLUTION_KIND_SET = new Set<string>(
  MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS
);

// ── Strict Validators ────────────────────────────────────────────────────────

export function assertIssueNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplaceReconciliationIssueErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceReconciliationIssueError(
      errorCode,
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function assertIssueActor(value: unknown, fieldName = 'actor'): string {
  return assertIssueNonEmptyString(value, fieldName, 'invalid_actor');
}

export function assertIssueReason(value: unknown, fieldName = 'reason'): string {
  return assertIssueNonEmptyString(value, fieldName, 'invalid_reason');
}

export function isActionableReconciliationIssueCode(
  value: unknown
): value is MarketplaceReconciliationIssueCode {
  return typeof value === 'string' && ACTIONABLE_ISSUE_CODE_SET.has(value);
}

export function assertReconciliationIssueCode(
  value: unknown
): MarketplaceReconciliationIssueCode {
  if (!isActionableReconciliationIssueCode(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid or non-actionable reconciliation issueCode "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_ISSUE_CODES.join(', ')}.`
    );
  }
  return value;
}

export function assertReconciliationIssueSeverity(
  value: unknown
): MarketplaceReconciliationIssueSeverity {
  if (typeof value !== 'string' || !ISSUE_SEVERITY_SET.has(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid reconciliation issue severity "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES.join(', ')}.`
    );
  }
  return value as MarketplaceReconciliationIssueSeverity;
}

export function assertReconciliationIssueScope(
  value: unknown
): MarketplaceReconciliationIssueScope {
  if (typeof value !== 'string' || !ISSUE_SCOPE_SET.has(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid reconciliation issue scope "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_ISSUE_SCOPES.join(', ')}.`
    );
  }
  return value as MarketplaceReconciliationIssueScope;
}

export function assertReconciliationIssueStatus(
  value: unknown
): MarketplaceReconciliationIssueStatus {
  if (typeof value !== 'string' || !ISSUE_STATUS_SET.has(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_status',
      `Invalid reconciliation issue status "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_ISSUE_STATUSES.join(', ')}.`
    );
  }
  return value as MarketplaceReconciliationIssueStatus;
}

export function assertReconciliationIssueEventType(
  value: unknown
): MarketplaceReconciliationIssueEventType {
  if (typeof value !== 'string' || !ISSUE_EVENT_TYPE_SET.has(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid reconciliation issue eventType "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES.join(', ')}.`
    );
  }
  return value as MarketplaceReconciliationIssueEventType;
}

export function assertReconciliationResolutionKind(
  value: unknown
): MarketplaceReconciliationResolutionKind {
  if (typeof value !== 'string' || !RESOLUTION_KIND_SET.has(value)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid resolutionKind "${String(value)}". Expected one of: ${MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS.join(', ')}.`
    );
  }
  return value as MarketplaceReconciliationResolutionKind;
}

export function assertReconciliationAutoResolutionKind(
  value: unknown
): MarketplaceReconciliationAutoResolutionKind {
  if (value !== 'reconciliation_cleared' && value !== 'mapping_repaired') {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Invalid auto resolutionKind "${String(value)}". Expected "reconciliation_cleared" or "mapping_repaired".`
    );
  }
  return value;
}

export function parseIssueTimestampMs(
  value: Date | string,
  fieldName: string
): { iso: string; ms: number } {
  try {
    return parseIsoTimestampMs(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceReconciliationIssueError('invalid_input', error.message);
    }
    throw error;
  }
}

export function assertReconciliationIssuePeriod(
  periodStart: Date | string,
  periodEnd: Date | string
): { startIso: string; endIso: string; startMs: number; endMs: number } {
  try {
    const parsed = assertHalfOpenInterval(
      periodStart,
      periodEnd,
      'periodStart',
      'periodEnd'
    );
    return {
      startIso: parsed.startIso,
      endIso: parsed.endIso!,
      startMs: parsed.startMs,
      endMs: parsed.endMs!,
    };
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceReconciliationIssueError('invalid_input', error.message);
    }
    throw error;
  }
}

// ── Pure Lifecycle State Machine ─────────────────────────────────────────────

export interface ValidatedIssueStatusTransition {
  readonly fromStatus: MarketplaceReconciliationIssueStatus | null;
  readonly toStatus: MarketplaceReconciliationIssueStatus;
  readonly eventType: MarketplaceReconciliationIssueEventType;
  readonly transitionedIntoOpen: boolean;
}

/**
 * Strict lifecycle transition table:
 *   - `(none) -> open`           (`opened`,       `transitionedIntoOpen: true`)
 *   - `open -> acknowledged`     (`acknowledged`, `transitionedIntoOpen: false`)
 *   - `open -> resolved`         (`resolved`,     `transitionedIntoOpen: false`)
 *   - `acknowledged -> resolved` (`resolved`,     `transitionedIntoOpen: false`)
 *   - `resolved -> open`         (`reopened`,     `transitionedIntoOpen: true`)
 *
 * Every other transition fails fast with `invalid_transition`.
 */
export function validateIssueStatusTransitionPure(
  fromStatus: MarketplaceReconciliationIssueStatus | null,
  eventType: MarketplaceReconciliationIssueEventType
): ValidatedIssueStatusTransition {
  assertReconciliationIssueEventType(eventType);
  if (fromStatus !== null) {
    assertReconciliationIssueStatus(fromStatus);
  }

  switch (eventType) {
    case 'opened':
      if (fromStatus !== null) {
        throw new MarketplaceReconciliationIssueError(
          'invalid_transition',
          `Cannot apply "opened" transition from existing status "${fromStatus}".`
        );
      }
      return {
        fromStatus: null,
        toStatus: 'open',
        eventType: 'opened',
        transitionedIntoOpen: true,
      };

    case 'acknowledged':
      if (fromStatus !== 'open') {
        throw new MarketplaceReconciliationIssueError(
          'invalid_transition',
          `Cannot acknowledge reconciliation issue from status "${String(fromStatus)}"; only "open" issues may be acknowledged.`
        );
      }
      return {
        fromStatus: 'open',
        toStatus: 'acknowledged',
        eventType: 'acknowledged',
        transitionedIntoOpen: false,
      };

    case 'resolved':
      if (fromStatus !== 'open' && fromStatus !== 'acknowledged') {
        throw new MarketplaceReconciliationIssueError(
          'invalid_transition',
          `Cannot resolve reconciliation issue from status "${String(fromStatus)}"; only "open" or "acknowledged" issues may be resolved.`
        );
      }
      return {
        fromStatus,
        toStatus: 'resolved',
        eventType: 'resolved',
        transitionedIntoOpen: false,
      };

    case 'reopened':
      if (fromStatus !== 'resolved') {
        throw new MarketplaceReconciliationIssueError(
          'invalid_transition',
          `Cannot reopen reconciliation issue from status "${String(fromStatus)}"; only "resolved" issues may be reopened.`
        );
      }
      return {
        fromStatus: 'resolved',
        toStatus: 'open',
        eventType: 'reopened',
        transitionedIntoOpen: true,
      };
  }
}

// ── Deterministic Fingerprinting & Variance Projection ───────────────────────

export interface ReconciliationIssueFingerprintInput {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly dimension?: string | null;
}

/**
 * Derive a stable fingerprint dimension from an S8 variance so distinct evidence
 * channels (e.g., `procurement` vs `assignment` `missing_evidence`, or `pricing`
 * vs quantity `unit_mismatch`) remain distinct issues while `conflicting_identity_claim`
 * retains stable identity even if its scope shifts between `pool` and `contract_item`.
 */
export function deriveReconciliationIssueDimension(
  variance: Pick<MarketplaceReconciliationVariance, 'code' | 'scope' | 'details'>
): string {
  if (variance.scope === 'pricing') {
    return 'pricing';
  }
  const rawEvidenceKind = variance.details?.evidenceKind;
  if (typeof rawEvidenceKind === 'string' && rawEvidenceKind.trim().length > 0) {
    return rawEvidenceKind.trim();
  }
  return 'default';
}

export function computeReconciliationIssueFingerprint(
  input: ReconciliationIssueFingerprintInput
): string {
  const tenant = assertIssueNonEmptyString(input.tenant, 'tenant');
  const bindingId = assertIssueNonEmptyString(input.bindingId, 'bindingId');
  const period = assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);
  const issueCode = assertReconciliationIssueCode(input.issueCode);
  const dimension =
    input.dimension != null && input.dimension.trim().length > 0
      ? input.dimension.trim()
      : 'default';

  const canonical = JSON.stringify({
    v: 1,
    tenant,
    bindingId,
    periodStart: period.startIso,
    periodEnd: period.endIso,
    issueCode,
    dimension,
  });

  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

// ── Issue Drafts, Sync Plans, and S14 Transition Contracts ───────────────────

export interface ReconciliationIssueDraft {
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly dimension: string;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly summary: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly evidenceRefs: readonly string[];
  readonly provenance: MarketplaceReconciliationProvenance;
  readonly lastGoodEvidence: MarketplaceLastGoodEvidence;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly blocksBilling: boolean;
}

export interface ExistingReconciliationIssueSnapshot {
  readonly issueId: string;
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly status: MarketplaceReconciliationIssueStatus;
  readonly firstOccurredAt: string;
  readonly openedAt: string;
  readonly lastOccurredAt: string;
  readonly occurrenceCount: number;
  readonly reopenCount: number;
  /**
   * True for explicit protected-period correction issues (slice S11). Ordinary
   * reconciliation sync never auto-resolves these; they require explicit
   * operator resolution after issuing a credit note or separate adjustment.
   */
  readonly isProtectedPeriodCorrection?: boolean;
}

export interface PlannedIssueOpen {
  readonly draft: ReconciliationIssueDraft;
  readonly transition: ValidatedIssueStatusTransition;
  readonly occurredAt: string;
  readonly reason: string;
}

export interface PlannedIssueReopen {
  readonly existingIssueId: string;
  readonly firstOccurredAt: string;
  readonly nextOccurrenceCount: number;
  readonly nextReopenCount: number;
  readonly draft: ReconciliationIssueDraft;
  readonly transition: ValidatedIssueStatusTransition;
  readonly occurredAt: string;
  readonly reason: string;
}

export interface PlannedIssueRefresh {
  readonly existingIssueId: string;
  readonly preservedStatus: 'open' | 'acknowledged';
  readonly nextOccurrenceCount: number;
  readonly draft: ReconciliationIssueDraft;
  readonly occurredAt: string;
}

export interface PlannedIssueAutoResolve {
  readonly existingIssueId: string;
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly transition: ValidatedIssueStatusTransition;
  readonly resolutionKind: MarketplaceReconciliationAutoResolutionKind;
  readonly actor: string | null;
  readonly reason: string;
  readonly occurredAt: string;
}

export interface ReconciliationIssueSyncPlan {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly occurredAt: string;
  readonly toOpen: readonly PlannedIssueOpen[];
  readonly toReopen: readonly PlannedIssueReopen[];
  readonly toRefresh: readonly PlannedIssueRefresh[];
  readonly toResolve: readonly PlannedIssueAutoResolve[];
  readonly unchangedResolvedIds: readonly string[];
}

function uniqueSortedStrings(values: readonly string[]): string[] {
  return Array.from(
    new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))
  ).sort();
}

function matchHoldReasonsForVariance(
  variance: MarketplaceReconciliationVariance,
  holdReasons: readonly MarketplaceBillingHoldReason[]
): readonly MarketplaceBillingHoldReason[] {
  if (variance.severity !== 'blocking') {
    return [];
  }
  return holdReasons.filter((reason) => {
    if (reason.code !== variance.code) return false;
    if (variance.code === 'unit_mismatch') {
      if (variance.scope === 'pricing') {
        return !reason.affectsQuantityMutation && reason.affectsDerivedCharge;
      }
      return reason.affectsQuantityMutation;
    }
    return true;
  });
}

/**
 * Project an S8 `MarketplaceContractItemReconciliationResult` into deterministic,
 * deduplicated actionable issue drafts. Expected variances (e.g.
 * `expected_pool_residual`, `expected_contracted_commitment`,
 * `expected_cost_only_attribution`) are strictly excluded and never produce drafts.
 */
export function extractActionableIssueDraftsPure(
  result: MarketplaceContractItemReconciliationResult
): readonly ReconciliationIssueDraft[] {
  const period = assertReconciliationIssuePeriod(result.periodStart, result.periodEnd);
  const byFingerprint = new Map<string, ReconciliationIssueDraft>();

  for (const variance of result.actionableVariances) {
    if (variance.category !== 'actionable_variance') {
      continue;
    }
    if (!isActionableReconciliationIssueCode(variance.code)) {
      continue;
    }

    const issueCode = assertReconciliationIssueCode(variance.code);
    const severity: MarketplaceReconciliationIssueSeverity =
      variance.severity === 'blocking' ? 'blocking' : 'warning';
    const scope = assertReconciliationIssueScope(variance.scope);
    const dimension = deriveReconciliationIssueDimension(variance);
    const issueFingerprint = computeReconciliationIssueFingerprint({
      tenant: result.tenant,
      bindingId: result.bindingId,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      issueCode,
      dimension,
    });

    const matchingHolds = matchHoldReasonsForVariance(
      variance,
      result.holdDecision.holdReasons
    );
    const affectsQuantityMutation = matchingHolds.some(
      (h) => h.affectsQuantityMutation
    );
    const affectsDerivedCharge = matchingHolds.some((h) => h.affectsDerivedCharge);
    const blocksBilling = affectsDerivedCharge;

    const evidenceRefs = uniqueSortedStrings([
      ...matchingHolds.flatMap((h) => h.evidenceRefs),
      ...result.provenance.evidenceRefs,
      ...(scope === 'pricing' && result.lastGoodEvidence.price?.evidenceRef
        ? [result.lastGoodEvidence.price.evidenceRef]
        : []),
    ]);

    const summary =
      typeof variance.message === 'string' && variance.message.trim().length > 0
        ? variance.message.trim()
        : `Reconciliation variance "${issueCode}" detected for binding "${result.bindingId}".`;

    const existing = byFingerprint.get(issueFingerprint);
    if (!existing) {
      byFingerprint.set(issueFingerprint, {
        issueFingerprint,
        issueCode,
        dimension,
        severity,
        scope,
        summary,
        details: {
          ...variance.details,
          dimension,
        },
        evidenceRefs,
        provenance: result.provenance,
        lastGoodEvidence: result.lastGoodEvidence,
        affectsQuantityMutation,
        affectsDerivedCharge,
        blocksBilling,
      });
    } else {
      const mergedSeverity: MarketplaceReconciliationIssueSeverity =
        existing.severity === 'blocking' || severity === 'blocking'
          ? 'blocking'
          : 'warning';
      const mergedDerived = existing.affectsDerivedCharge || affectsDerivedCharge;
      byFingerprint.set(issueFingerprint, {
        ...existing,
        severity: mergedSeverity,
        summary:
          mergedSeverity === 'blocking' && existing.severity !== 'blocking'
            ? summary
            : existing.summary,
        details: {
          ...existing.details,
          ...variance.details,
          dimension,
        },
        evidenceRefs: uniqueSortedStrings([...existing.evidenceRefs, ...evidenceRefs]),
        affectsQuantityMutation:
          existing.affectsQuantityMutation || affectsQuantityMutation,
        affectsDerivedCharge: mergedDerived,
        blocksBilling: existing.blocksBilling || mergedDerived,
      });
    }
  }

  return Array.from(byFingerprint.values()).sort((a, b) =>
    a.issueFingerprint.localeCompare(b.issueFingerprint)
  );
}

export interface EvaluateReconciliationIssueSyncInput {
  readonly result: MarketplaceContractItemReconciliationResult;
  readonly existingIssues: readonly ExistingReconciliationIssueSnapshot[];
  readonly occurredAt: Date | string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
}

/**
 * Pure transition evaluator: given an S8 reconciliation result and the existing
 * durable issues for `(bindingId, periodStart, periodEnd)`, computes the exact
 * opens, reopens, persistent refreshes (preserving `open` and `acknowledged`
 * without emitting `opened`/`reopened`), and automatic resolutions.
 */
export function evaluateReconciliationIssueSyncPure(
  input: EvaluateReconciliationIssueSyncInput
): ReconciliationIssueSyncPlan {
  const { result } = input;
  const period = assertReconciliationIssuePeriod(result.periodStart, result.periodEnd);
  const occurredAt = parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso;
  const resolutionKind = assertReconciliationAutoResolutionKind(
    input.resolutionKind ?? 'reconciliation_cleared'
  );
  const actor =
    input.actor != null && input.actor.trim().length > 0 ? input.actor.trim() : null;
  const resolutionReason =
    input.resolutionReason != null && input.resolutionReason.trim().length > 0
      ? input.resolutionReason.trim()
      : resolutionKind === 'mapping_repaired'
        ? 'Actionable variance cleared after targeted mapping repair re-evaluation.'
        : 'Actionable variance is no longer present in reconciliation replay.';

  const drafts = extractActionableIssueDraftsPure(result);
  const existingByFingerprint = new Map<string, ExistingReconciliationIssueSnapshot>();
  for (const issue of input.existingIssues) {
    assertReconciliationIssueStatus(issue.status);
    assertReconciliationIssueCode(issue.issueCode);
    existingByFingerprint.set(issue.issueFingerprint, issue);
  }

  const toOpen: PlannedIssueOpen[] = [];
  const toReopen: PlannedIssueReopen[] = [];
  const toRefresh: PlannedIssueRefresh[] = [];
  const toResolve: PlannedIssueAutoResolve[] = [];
  const unchangedResolvedIds: string[] = [];

  const matchedFingerprints = new Set<string>();

  for (const draft of drafts) {
    matchedFingerprints.add(draft.issueFingerprint);
    const existing = existingByFingerprint.get(draft.issueFingerprint);

    if (!existing) {
      toOpen.push({
        draft,
        transition: validateIssueStatusTransitionPure(null, 'opened'),
        occurredAt,
        reason: draft.summary,
      });
    } else if (existing.status === 'resolved') {
      toReopen.push({
        existingIssueId: existing.issueId,
        firstOccurredAt: existing.firstOccurredAt,
        nextOccurrenceCount: existing.occurrenceCount + 1,
        nextReopenCount: existing.reopenCount + 1,
        draft,
        transition: validateIssueStatusTransitionPure('resolved', 'reopened'),
        occurredAt,
        reason: draft.summary,
      });
    } else {
      // Persistent `open` or `acknowledged` issue: refresh evidence & count,
      // preserve status (acknowledged stays acknowledged and never reopens).
      toRefresh.push({
        existingIssueId: existing.issueId,
        preservedStatus: existing.status,
        nextOccurrenceCount: existing.occurrenceCount + 1,
        draft,
        occurredAt,
      });
    }
  }

  const sortedExisting = [...input.existingIssues].sort((a, b) =>
    a.issueFingerprint.localeCompare(b.issueFingerprint)
  );
  for (const existing of sortedExisting) {
    if (matchedFingerprints.has(existing.issueFingerprint)) {
      continue;
    }
    if (existing.isProtectedPeriodCorrection) {
      continue;
    }
    if (existing.status === 'open' || existing.status === 'acknowledged') {
      toResolve.push({
        existingIssueId: existing.issueId,
        issueFingerprint: existing.issueFingerprint,
        issueCode: existing.issueCode,
        transition: validateIssueStatusTransitionPure(existing.status, 'resolved'),
        resolutionKind,
        actor,
        reason: resolutionReason,
        occurredAt,
      });
    } else {
      unchangedResolvedIds.push(existing.issueId);
    }
  }

  return {
    tenant: result.tenant,
    bindingId: result.bindingId,
    periodStart: period.startIso,
    periodEnd: period.endIso,
    occurredAt,
    toOpen,
    toReopen,
    toRefresh,
    toResolve,
    unchangedResolvedIds,
  };
}

// ── S14 Transactional Issue-Opened Transition Contract (Dark Seam) ───────────

export interface MarketplaceIssueRecordReferences {
  readonly issueId: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly subjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly connectionId: string | null;
  readonly sourceId: string | null;
  readonly observationIds: readonly string[];
  readonly shareIds: readonly string[];
  readonly invoiceIds: readonly string[];
  readonly pricingAssignmentId: string | null;
  readonly pricingPolicyId: string | null;
  readonly pricingPolicyVersionId: string | null;
  readonly pricingDecisionId: string | null;
}

export interface MarketplaceIssueOpenedTransition {
  readonly tenant: string;
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
  readonly transitionKind: 'opened' | 'reopened';
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly issueFingerprint: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly subjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly providerKey: string | null;
  readonly connectionId: string | null;
  readonly sourceId: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly firstOccurredAt: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly reason: string;
  readonly blocksBilling: boolean;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly recordReferences: MarketplaceIssueRecordReferences;
}

export type MarketplaceIssueOpenedTransitionHook = (
  trx: Knex.Transaction,
  transition: MarketplaceIssueOpenedTransition
) => Promise<void>;

// ── Targeted Mapping-Repair Target Contract ──────────────────────────────────

export type MappingRepairTarget =
  | { readonly kind: 'subject_mapping'; readonly subjectMappingId: string }
  | {
      readonly kind: 'pool_allocation';
      readonly poolSubjectMappingId: string;
      readonly affectedClientIds?: readonly string[];
    }
  | { readonly kind: 'supplier_offer'; readonly supplierOfferId: string }
  | { readonly kind: 'mapping_review'; readonly reviewId: string }
  | { readonly kind: 'bindings'; readonly bindingIds: readonly string[] };

export function validateMappingRepairTarget(
  target: MappingRepairTarget
): MappingRepairTarget {
  if (!target || typeof target !== 'object' || !('kind' in target)) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_repair_target',
      'MappingRepairTarget must be an object with a valid "kind" discriminator.'
    );
  }

  switch (target.kind) {
    case 'subject_mapping':
      return {
        kind: 'subject_mapping',
        subjectMappingId: assertIssueNonEmptyString(
          target.subjectMappingId,
          'subjectMappingId',
          'invalid_repair_target'
        ),
      };

    case 'pool_allocation': {
      const poolSubjectMappingId = assertIssueNonEmptyString(
        target.poolSubjectMappingId,
        'poolSubjectMappingId',
        'invalid_repair_target'
      );
      let affectedClientIds: readonly string[] | undefined;
      if (target.affectedClientIds !== undefined) {
        if (!Array.isArray(target.affectedClientIds)) {
          throw new MarketplaceReconciliationIssueError(
            'invalid_repair_target',
            'affectedClientIds must be an array of non-empty strings when provided.'
          );
        }
        affectedClientIds = uniqueSortedStrings(
          target.affectedClientIds.map((id, idx) =>
            assertIssueNonEmptyString(
              id,
              `affectedClientIds[${idx}]`,
              'invalid_repair_target'
            )
          )
        );
      }
      return {
        kind: 'pool_allocation',
        poolSubjectMappingId,
        ...(affectedClientIds !== undefined ? { affectedClientIds } : {}),
      };
    }

    case 'supplier_offer':
      return {
        kind: 'supplier_offer',
        supplierOfferId: assertIssueNonEmptyString(
          target.supplierOfferId,
          'supplierOfferId',
          'invalid_repair_target'
        ),
      };

    case 'mapping_review':
      return {
        kind: 'mapping_review',
        reviewId: assertIssueNonEmptyString(
          target.reviewId,
          'reviewId',
          'invalid_repair_target'
        ),
      };

    case 'bindings': {
      if (!Array.isArray(target.bindingIds) || target.bindingIds.length === 0) {
        throw new MarketplaceReconciliationIssueError(
          'invalid_repair_target',
          'bindings repair target requires a non-empty bindingIds array.'
        );
      }
      const bindingIds = uniqueSortedStrings(
        target.bindingIds.map((id, idx) =>
          assertIssueNonEmptyString(
            id,
            `bindingIds[${idx}]`,
            'invalid_repair_target'
          )
        )
      );
      return { kind: 'bindings', bindingIds };
    }

    default:
      throw new MarketplaceReconciliationIssueError(
        'invalid_repair_target',
        `Unsupported MappingRepairTarget kind "${String((target as { kind?: unknown }).kind)}".`
      );
  }
}
