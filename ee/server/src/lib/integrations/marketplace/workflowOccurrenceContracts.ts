/**
 * Pure contracts, deterministic occurrence/event identity generators, authorized
 * record-reference builders/validators, and typed workflow event payload builder
 * for marketplace workflow occurrences (plan pl-1c2265e9, slice S14, features
 * F029, F031).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import { createHash } from 'node:crypto';
import {
  builtWorkflowPayload,
  marketplaceIssueOpenedEventPayloadSchema,
  marketplaceIssueRecordReferenceSchema,
  type BuiltWorkflowPayload,
  type MarketplaceIssueOpenedEventPayload,
  type MarketplaceIssueRecordReference,
} from '@alga-psa/event-schemas';
import {
  assertReconciliationIssueCode,
  assertReconciliationIssueScope,
  assertReconciliationIssueSeverity,
  parseIssueTimestampMs,
  type MarketplaceIssueOpenedTransition,
  type MarketplaceReconciliationIssueCode,
  type MarketplaceReconciliationIssueScope,
  type MarketplaceReconciliationIssueSeverity,
} from './reconciliationIssueContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

export const MARKETPLACE_WORKFLOW_OCCURRENCE_KINDS = [
  'issue_opened',
  'renewal_window',
] as const;
export type MarketplaceWorkflowOccurrenceKind =
  (typeof MARKETPLACE_WORKFLOW_OCCURRENCE_KINDS)[number];

export const MARKETPLACE_WORKFLOW_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'invalidated',
] as const;
export type MarketplaceWorkflowDeliveryStatus =
  (typeof MARKETPLACE_WORKFLOW_DELIVERY_STATUSES)[number];

export const MARKETPLACE_ISSUE_OPENED_EVENT_TYPE = 'MARKETPLACE_ISSUE_OPENED' as const;
export const MARKETPLACE_ISSUE_OPENED_SCHEMA_REF =
  'payload.MarketplaceIssueOpened.v1' as const;

export type MarketplaceWorkflowOccurrenceErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'occurrence_not_found'
  | 'issue_not_found'
  | 'cross_tenant_forbidden'
  | 'invalid_record_reference'
  | 'delivery_failed'
  | 'duplicate_conflict';

export class MarketplaceWorkflowOccurrenceError extends Error {
  public readonly code: MarketplaceWorkflowOccurrenceErrorCode;

  constructor(code: MarketplaceWorkflowOccurrenceErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceWorkflowOccurrenceError';
    this.code = code;
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECORD_URI_PATTERN =
  /^alga:\/\/tenant\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/marketplace\/reconciliation-issues\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const SENSITIVE_ERROR_PATTERN =
  /(secret|token|password|api[_-]?key|authorization|bearer\s+\S+)/gi;

// ── Strict Validators & Deterministic UUID Derivation ────────────────────────

export function assertOccurrenceNonEmptyString(
  value: unknown,
  fieldName: string
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function assertOccurrenceUuid(value: unknown, fieldName: string): string {
  const str = assertOccurrenceNonEmptyString(value, fieldName);
  if (!UUID_PATTERN.test(str)) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      `${fieldName} must be a valid UUID.`
    );
  }
  return str.toLowerCase();
}

export function assertOptionalOccurrenceUuid(
  value: unknown,
  fieldName: string
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return assertOccurrenceUuid(value, fieldName);
}

function deterministicUuidFromCanonical(namespace: string, canonical: string): string {
  const digest = createHash('sha256')
    .update(`alga:marketplace:v1:${namespace}:${canonical}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  // RFC 4122 version 5 (name-based deterministic) and variant 10xx bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface IssueOpenedOccurrenceKeyInput {
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
}

/**
 * Deterministic occurrence key scoped to a single transition into `open`
 * (`opened` or `reopened`), keyed from `(issueId, historyId, sequenceNumber)`.
 *
 * A persistent `open`/`acknowledged` issue never appends a transition into
 * `open`, while resolving and reopening creates a new `historyId` and higher
 * `sequenceNumber`, yielding a distinct occurrence key.
 */
export function computeIssueOpenedOccurrenceKey(
  input: IssueOpenedOccurrenceKeyInput
): string {
  const issueId = assertOccurrenceUuid(input.issueId, 'issueId');
  const historyId = assertOccurrenceUuid(input.historyId, 'historyId');
  if (!Number.isInteger(input.sequenceNumber) || input.sequenceNumber < 1) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      'sequenceNumber must be a positive integer.'
    );
  }
  return `issue_opened:${issueId}:${historyId}:${input.sequenceNumber}`;
}

/**
 * Deterministic occurrence UUID for `(tenant, occurrenceKey)`.
 * Distinct namespace from `computeMarketplaceOccurrenceEventId`.
 */
export function computeMarketplaceOccurrenceId(
  tenant: string,
  occurrenceKey: string
): string {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const normalizedKey = assertOccurrenceNonEmptyString(
    occurrenceKey,
    'occurrenceKey'
  );
  return deterministicUuidFromCanonical(
    'occurrence_id',
    JSON.stringify({ v: 1, tenant: normalizedTenant, occurrenceKey: normalizedKey })
  );
}

/**
 * Deterministic workflow event UUID for `(tenant, occurrenceKey)`.
 * Passed to `publishBuiltWorkflowPayload(..., { eventId })` so event ingestion
 * and workflow run creation deduplicate retries safely.
 */
export function computeMarketplaceOccurrenceEventId(
  tenant: string,
  occurrenceKey: string
): string {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const normalizedKey = assertOccurrenceNonEmptyString(
    occurrenceKey,
    'occurrenceKey'
  );
  return deterministicUuidFromCanonical(
    'event_id',
    JSON.stringify({ v: 1, tenant: normalizedTenant, occurrenceKey: normalizedKey })
  );
}

// ── Authorized Record Reference Helpers ──────────────────────────────────────

export interface BuildMarketplaceIssueRecordReferenceInput {
  readonly tenantId: string;
  readonly issueId: string;
  readonly bindingId: string;
  readonly clientId?: string | null;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly connectionId?: string | null;
  readonly sourceId?: string | null;
}

export function buildMarketplaceIssueRecordUri(
  tenantId: string,
  issueId: string
): string {
  const normalizedTenant = assertOccurrenceUuid(tenantId, 'tenantId');
  const normalizedIssueId = assertOccurrenceUuid(issueId, 'issueId');
  return `alga://tenant/${normalizedTenant}/marketplace/reconciliation-issues/${normalizedIssueId}`;
}

export function buildMarketplaceIssueAppPath(issueId: string): string {
  const normalizedIssueId = assertOccurrenceUuid(issueId, 'issueId');
  return `/msp/billing/marketplace/issues/${normalizedIssueId}`;
}

export function parseMarketplaceIssueRecordUri(
  recordUri: string
): { readonly tenantId: string; readonly issueId: string } {
  if (typeof recordUri !== 'string') {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      'recordUri must be a string.'
    );
  }
  const match = RECORD_URI_PATTERN.exec(recordUri.trim());
  if (!match) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      `Malformed marketplace reconciliation issue record URI "${recordUri}".`
    );
  }
  return {
    tenantId: match[1]!.toLowerCase(),
    issueId: match[2]!.toLowerCase(),
  };
}

/**
 * Construct a tenant-scoped, secret-free authorized record reference for a
 * marketplace reconciliation issue.
 */
export function buildMarketplaceIssueRecordReference(
  input: BuildMarketplaceIssueRecordReferenceInput
): MarketplaceIssueRecordReference {
  const tenantId = assertOccurrenceUuid(input.tenantId, 'tenantId');
  const issueId = assertOccurrenceUuid(input.issueId, 'issueId');
  const bindingId = assertOccurrenceUuid(input.bindingId, 'bindingId');
  const clientId = assertOptionalOccurrenceUuid(input.clientId, 'clientId');
  const clientContractId = assertOccurrenceUuid(
    input.clientContractId,
    'clientContractId'
  );
  const contractLineId = assertOccurrenceUuid(
    input.contractLineId,
    'contractLineId'
  );
  const serviceId = assertOccurrenceUuid(input.serviceId, 'serviceId');
  const configId = assertOptionalOccurrenceUuid(input.configId, 'configId');
  const subjectMappingId = assertOptionalOccurrenceUuid(
    input.subjectMappingId,
    'subjectMappingId'
  );
  const supplierOfferId = assertOptionalOccurrenceUuid(
    input.supplierOfferId,
    'supplierOfferId'
  );
  const connectionId = assertOptionalOccurrenceUuid(
    input.connectionId,
    'connectionId'
  );
  const sourceId = assertOptionalOccurrenceUuid(input.sourceId, 'sourceId');

  if (sourceId !== null && connectionId === null) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      'sourceId requires connectionId in marketplace issue record reference.'
    );
  }

  return marketplaceIssueRecordReferenceSchema.parse({
    kind: 'marketplace_reconciliation_issue',
    tenantId,
    issueId,
    bindingId,
    clientId,
    clientContractId,
    contractLineId,
    serviceId,
    configId,
    subjectMappingId,
    supplierOfferId,
    connectionId,
    sourceId,
    appPath: buildMarketplaceIssueAppPath(issueId),
    recordUri: buildMarketplaceIssueRecordUri(tenantId, issueId),
  });
}

/**
 * Validate a record reference or URI against the caller's authorized tenant.
 * Rejects malformed references and cross-tenant lookups fail-fast.
 */
export function assertAuthorizedMarketplaceIssueReference(
  authorizedTenantId: string,
  referenceOrUri: MarketplaceIssueRecordReference | string
): { readonly tenantId: string; readonly issueId: string } {
  const normalizedCallerTenant = assertOccurrenceUuid(
    authorizedTenantId,
    'authorizedTenantId'
  );

  if (typeof referenceOrUri === 'string') {
    const parsed = parseMarketplaceIssueRecordUri(referenceOrUri);
    if (parsed.tenantId !== normalizedCallerTenant) {
      throw new MarketplaceWorkflowOccurrenceError(
        'cross_tenant_forbidden',
        `Marketplace issue record URI belongs to tenant "${parsed.tenantId}", not authorized tenant "${normalizedCallerTenant}".`
      );
    }
    return parsed;
  }

  const parsed = marketplaceIssueRecordReferenceSchema.safeParse(referenceOrUri);
  if (!parsed.success) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      `Invalid marketplace issue record reference: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
  }

  const ref = parsed.data;
  const uriParts = parseMarketplaceIssueRecordUri(ref.recordUri);
  if (
    uriParts.tenantId !== ref.tenantId.toLowerCase() ||
    uriParts.issueId !== ref.issueId.toLowerCase()
  ) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      'Marketplace issue record reference URI does not match its tenantId/issueId.'
    );
  }
  if (ref.appPath !== buildMarketplaceIssueAppPath(ref.issueId)) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_record_reference',
      'Marketplace issue record reference appPath does not match its issueId.'
    );
  }
  if (ref.tenantId.toLowerCase() !== normalizedCallerTenant) {
    throw new MarketplaceWorkflowOccurrenceError(
      'cross_tenant_forbidden',
      `Marketplace issue record reference belongs to tenant "${ref.tenantId}", not authorized tenant "${normalizedCallerTenant}".`
    );
  }

  return {
    tenantId: normalizedCallerTenant,
    issueId: ref.issueId.toLowerCase(),
  };
}

// ── Typed Workflow Event Payload Builder ─────────────────────────────────────

export interface BuildMarketplaceIssueOpenedPayloadInput {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
  readonly transitionKind: 'opened' | 'reopened';
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly issueFingerprint: string;
  readonly providerKey?: string | null;
  readonly connectionId?: string | null;
  readonly sourceId?: string | null;
  readonly clientId?: string | null;
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly firstOccurredAt: Date | string;
  readonly occurredAt: Date | string;
  readonly summary: string;
  readonly reason: string;
  readonly blocksBilling: boolean;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly actorType?: 'USER' | 'CONTACT' | 'SYSTEM' | 'COLLABORATOR';
  readonly actorUserId?: string;
}

/**
 * Registered typed payload builder for `MARKETPLACE_ISSUE_OPENED`
 * (`payload.MarketplaceIssueOpened.v1`).
 *
 * Returns a branded `BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'>` validated
 * against `marketplaceIssueOpenedEventPayloadSchema` with a tenant-scoped,
 * secret-free authorized `recordReference`.
 */
export function buildMarketplaceIssueOpenedPayload(
  input: BuildMarketplaceIssueOpenedPayloadInput
): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  const tenantId = assertOccurrenceUuid(input.tenantId, 'tenantId');
  const occurrenceId = assertOccurrenceUuid(input.occurrenceId, 'occurrenceId');
  const issueId = assertOccurrenceUuid(input.issueId, 'issueId');
  const historyId = assertOccurrenceUuid(input.historyId, 'historyId');
  if (!Number.isInteger(input.sequenceNumber) || input.sequenceNumber < 1) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      'sequenceNumber must be a positive integer.'
    );
  }
  if (input.transitionKind !== 'opened' && input.transitionKind !== 'reopened') {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      `Invalid transitionKind "${String(input.transitionKind)}".`
    );
  }

  const issueCode = assertReconciliationIssueCode(input.issueCode);
  const severity = assertReconciliationIssueSeverity(input.severity);
  const scope = assertReconciliationIssueScope(input.scope);
  const issueFingerprint = assertOccurrenceNonEmptyString(
    input.issueFingerprint,
    'issueFingerprint'
  );
  const providerKey =
    input.providerKey != null && input.providerKey.trim().length > 0
      ? input.providerKey.trim()
      : null;
  const connectionId = assertOptionalOccurrenceUuid(
    input.connectionId,
    'connectionId'
  );
  const sourceId = assertOptionalOccurrenceUuid(input.sourceId, 'sourceId');
  const clientId = assertOptionalOccurrenceUuid(input.clientId, 'clientId');
  const bindingId = assertOccurrenceUuid(input.bindingId, 'bindingId');
  const clientContractId = assertOccurrenceUuid(
    input.clientContractId,
    'clientContractId'
  );
  const contractLineId = assertOccurrenceUuid(
    input.contractLineId,
    'contractLineId'
  );
  const serviceId = assertOccurrenceUuid(input.serviceId, 'serviceId');
  const configId = assertOptionalOccurrenceUuid(input.configId, 'configId');
  const subjectMappingId = assertOptionalOccurrenceUuid(
    input.subjectMappingId,
    'subjectMappingId'
  );
  const supplierOfferId = assertOptionalOccurrenceUuid(
    input.supplierOfferId,
    'supplierOfferId'
  );

  const periodStart = parseIssueTimestampMs(input.periodStart, 'periodStart').iso;
  const periodEnd = parseIssueTimestampMs(input.periodEnd, 'periodEnd').iso;
  const firstOccurredAt = parseIssueTimestampMs(
    input.firstOccurredAt,
    'firstOccurredAt'
  ).iso;
  const occurredAt = parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso;
  const summary = assertOccurrenceNonEmptyString(input.summary, 'summary');
  const reason = assertOccurrenceNonEmptyString(input.reason, 'reason');

  const evidenceRefs = Array.from(
    new Set(
      (input.evidenceRefs ?? [])
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    )
  ).sort();

  const recordReference = buildMarketplaceIssueRecordReference({
    tenantId,
    issueId,
    bindingId,
    clientId,
    clientContractId,
    contractLineId,
    serviceId,
    configId,
    subjectMappingId,
    supplierOfferId,
    connectionId,
    sourceId,
  });

  const payload = marketplaceIssueOpenedEventPayloadSchema.parse({
    tenantId,
    occurredAt,
    actorType: input.actorType ?? 'SYSTEM',
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    occurrenceId,
    issueId,
    historyId,
    sequenceNumber: input.sequenceNumber,
    transitionKind: input.transitionKind,
    issueCode,
    severity,
    scope,
    issueFingerprint,
    providerKey,
    connectionId,
    sourceId,
    clientId,
    bindingId,
    clientContractId,
    contractLineId,
    serviceId,
    configId,
    subjectMappingId,
    supplierOfferId,
    periodStart,
    periodEnd,
    firstOccurredAt,
    summary,
    reason,
    blocksBilling: Boolean(input.blocksBilling),
    affectsQuantityMutation: Boolean(input.affectsQuantityMutation),
    affectsDerivedCharge: Boolean(input.affectsDerivedCharge),
    evidenceRefs,
    recordReference,
  });

  return builtWorkflowPayload(MARKETPLACE_ISSUE_OPENED_EVENT_TYPE, payload);
}

/**
 * Convenience builder projecting an S9 transactional
 * `MarketplaceIssueOpenedTransition` plus its durable `occurrenceId` into a
 * validated, branded `MARKETPLACE_ISSUE_OPENED` workflow event payload.
 */
export function buildMarketplaceIssueOpenedPayloadFromTransition(input: {
  readonly occurrenceId: string;
  readonly transition: MarketplaceIssueOpenedTransition;
  readonly actorType?: 'USER' | 'CONTACT' | 'SYSTEM' | 'COLLABORATOR';
  readonly actorUserId?: string;
}): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  const { transition } = input;
  return buildMarketplaceIssueOpenedPayload({
    tenantId: transition.tenant,
    occurrenceId: input.occurrenceId,
    issueId: transition.issueId,
    historyId: transition.historyId,
    sequenceNumber: transition.sequenceNumber,
    transitionKind: transition.transitionKind,
    issueCode: transition.issueCode,
    severity: transition.severity,
    scope: transition.scope,
    issueFingerprint: transition.issueFingerprint,
    providerKey: transition.providerKey,
    connectionId: transition.connectionId,
    sourceId: transition.sourceId,
    clientId: transition.clientId,
    bindingId: transition.bindingId,
    clientContractId: transition.clientContractId,
    contractLineId: transition.contractLineId,
    serviceId: transition.serviceId,
    configId: transition.configId,
    subjectMappingId: transition.subjectMappingId,
    supplierOfferId: transition.supplierOfferId,
    periodStart: transition.periodStart,
    periodEnd: transition.periodEnd,
    firstOccurredAt: transition.firstOccurredAt,
    occurredAt: transition.occurredAt,
    summary: transition.summary,
    reason: transition.reason,
    blocksBilling: transition.blocksBilling,
    affectsQuantityMutation: transition.affectsQuantityMutation,
    affectsDerivedCharge: transition.affectsDerivedCharge,
    evidenceRefs: transition.evidenceRefs,
    actorType: input.actorType,
    actorUserId: input.actorUserId,
  });
}

/**
 * Re-validate and rebuild a branded `MARKETPLACE_ISSUE_OPENED` payload from a
 * stored JSONB snapshot on `marketplace_workflow_occurrences`.
 */
export function buildMarketplaceIssueOpenedPayloadFromSnapshot(
  snapshot: unknown
): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  const parsed = marketplaceIssueOpenedEventPayloadSchema.safeParse(snapshot);
  if (!parsed.success) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      `Stored marketplace workflow occurrence payload snapshot failed validation: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
  }
  const data = parsed.data;
  return buildMarketplaceIssueOpenedPayload({
    tenantId: data.tenantId,
    occurrenceId: data.occurrenceId,
    issueId: data.issueId,
    historyId: data.historyId,
    sequenceNumber: data.sequenceNumber,
    transitionKind: data.transitionKind,
    issueCode: data.issueCode,
    severity: data.severity,
    scope: data.scope,
    issueFingerprint: data.issueFingerprint,
    providerKey: data.providerKey ?? null,
    connectionId: data.connectionId ?? null,
    sourceId: data.sourceId ?? null,
    clientId: data.clientId ?? null,
    bindingId: data.bindingId,
    clientContractId: data.clientContractId,
    contractLineId: data.contractLineId,
    serviceId: data.serviceId,
    configId: data.configId ?? null,
    subjectMappingId: data.subjectMappingId ?? null,
    supplierOfferId: data.supplierOfferId ?? null,
    periodStart: data.periodStart,
    periodEnd: data.periodEnd,
    firstOccurredAt: data.firstOccurredAt,
    occurredAt: data.occurredAt,
    summary: data.summary,
    reason: data.reason,
    blocksBilling: data.blocksBilling,
    affectsQuantityMutation: data.affectsQuantityMutation,
    affectsDerivedCharge: data.affectsDerivedCharge,
    evidenceRefs: data.evidenceRefs,
    actorType: data.actorType,
    actorUserId: data.actorUserId,
  });
}

export function scrubOccurrenceErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown workflow occurrence delivery error';
  const scrubbed = raw.replace(SENSITIVE_ERROR_PATTERN, '[REDACTED]').trim();
  return scrubbed.length > 1000 ? `${scrubbed.slice(0, 997)}...` : scrubbed;
}
