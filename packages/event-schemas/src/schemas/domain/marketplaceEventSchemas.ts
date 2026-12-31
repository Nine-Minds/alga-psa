import { z } from 'zod';
import {
  BaseDomainEventPayloadSchema,
  entityIdSchema,
  tenantIdSchema,
  uuidSchema,
} from './commonEventPayloadSchemas';

export const MARKETPLACE_ISSUE_EVENT_CODES = [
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

export const marketplaceIssueRecordReferenceSchema = z
  .object({
    kind: z.literal('marketplace_reconciliation_issue').describe('Authorized record kind'),
    tenantId: tenantIdSchema,
    issueId: uuidSchema('Reconciliation Issue ID'),
    bindingId: uuidSchema('Contract Item Binding ID'),
    clientId: entityIdSchema('Client ID', 'client').nullable().optional(),
    clientContractId: uuidSchema('Client Contract ID'),
    contractLineId: uuidSchema('Contract Line ID'),
    serviceId: uuidSchema('Service / Product ID'),
    configId: uuidSchema('Contract Line Configuration ID').nullable().optional(),
    subjectMappingId: uuidSchema('Marketplace Subject Mapping ID').nullable().optional(),
    supplierOfferId: uuidSchema('Marketplace Supplier Offer ID').nullable().optional(),
    connectionId: uuidSchema('Marketplace Connection ID').nullable().optional(),
    sourceId: uuidSchema('Marketplace Source ID').nullable().optional(),
    appPath: z.string().min(1).describe('Tenant-scoped application route reference'),
    recordUri: z.string().min(1).describe('Tenant-scoped canonical record URI'),
  })
  .describe('Authorized tenant-scoped record reference for the marketplace reconciliation issue');

export type MarketplaceIssueRecordReference = z.infer<
  typeof marketplaceIssueRecordReferenceSchema
>;

export const marketplaceIssueOpenedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  occurrenceId: uuidSchema('Marketplace Workflow Occurrence ID'),
  issueId: uuidSchema('Reconciliation Issue ID'),
  historyId: uuidSchema('Reconciliation Issue History ID'),
  sequenceNumber: z.number().int().positive().describe('Reconciliation issue history sequence number'),
  transitionKind: z.enum(['opened', 'reopened']).describe('Transition kind into open'),
  issueCode: z.enum(MARKETPLACE_ISSUE_EVENT_CODES).describe('Actionable reconciliation issue code'),
  severity: z.enum(['warning', 'blocking']).describe('Issue severity'),
  scope: z.enum(['contract_item', 'pool', 'pricing']).describe('Reconciliation issue scope'),
  issueFingerprint: z.string().min(1).describe('Deterministic reconciliation issue fingerprint'),
  providerKey: z.string().min(1).nullable().optional().describe('Marketplace provider key'),
  connectionId: uuidSchema('Marketplace Connection ID').nullable().optional(),
  sourceId: uuidSchema('Marketplace Source ID').nullable().optional(),
  clientId: entityIdSchema('Client ID', 'client').nullable().optional(),
  bindingId: uuidSchema('Contract Item Binding ID'),
  clientContractId: uuidSchema('Client Contract ID'),
  contractLineId: uuidSchema('Contract Line ID'),
  serviceId: uuidSchema('Service / Product ID'),
  configId: uuidSchema('Contract Line Configuration ID').nullable().optional(),
  subjectMappingId: uuidSchema('Marketplace Subject Mapping ID').nullable().optional(),
  supplierOfferId: uuidSchema('Marketplace Supplier Offer ID').nullable().optional(),
  periodStart: z.string().datetime().describe('Reconciliation period start (ISO 8601)'),
  periodEnd: z.string().datetime().describe('Reconciliation period end (ISO 8601)'),
  firstOccurredAt: z.string().datetime().describe('First occurrence timestamp of this issue (ISO 8601)'),
  summary: z.string().min(1).describe('Human-readable issue summary'),
  reason: z.string().min(1).describe('Reason for opening or reopening the issue'),
  blocksBilling: z.boolean().describe('Whether the issue currently blocks derived billing'),
  affectsQuantityMutation: z.boolean().describe('Whether the issue holds automated quantity mutations'),
  affectsDerivedCharge: z.boolean().describe('Whether the issue holds derived charges'),
  evidenceRefs: z.array(z.string()).describe('Source evidence references supporting this issue'),
  recordReference: marketplaceIssueRecordReferenceSchema,
}).describe('Payload for MARKETPLACE_ISSUE_OPENED');

export type MarketplaceIssueOpenedEventPayload = z.infer<
  typeof marketplaceIssueOpenedEventPayloadSchema
>;

export const MARKETPLACE_RENEWAL_DEADLINE_BASES = [
  'cancellation_deadline',
  'renewal_date_fallback',
] as const;

export const MARKETPLACE_RENEWAL_ATTRIBUTION_SCOPES = [
  'client',
  'shared_pool',
  'unattributed',
] as const;

const ISO_LOCAL_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const marketplaceRenewalRecordReferenceSchema = z
  .object({
    kind: z.literal('marketplace_subscription_term').describe('Authorized record kind'),
    tenantId: tenantIdSchema,
    connectionId: uuidSchema('Marketplace Connection ID'),
    sourceId: uuidSchema('Marketplace Source ID').nullable().optional(),
    externalIdentityId: uuidSchema('External Subscription Identity ID'),
    externalSubscriptionId: z.string().min(1).describe('Provider-scoped external subscription identifier'),
    subjectMappingId: uuidSchema('Marketplace Subject Mapping ID').nullable().optional(),
    supplierOfferId: uuidSchema('Marketplace Supplier Offer ID').nullable().optional(),
    serviceId: uuidSchema('Service / Product ID').nullable().optional(),
    clientId: entityIdSchema('Client ID', 'client').nullable().optional(),
    clientContractId: uuidSchema('Client Contract ID').nullable().optional(),
    contractLineId: uuidSchema('Contract Line ID').nullable().optional(),
    bindingId: uuidSchema('Contract Item Binding ID').nullable().optional(),
    appPath: z.string().min(1).describe('Tenant-scoped application route reference'),
    recordUri: z.string().min(1).describe('Tenant-scoped canonical record URI'),
  })
  .describe('Authorized tenant-scoped record reference for the marketplace subscription term');

export type MarketplaceRenewalRecordReference = z.infer<
  typeof marketplaceRenewalRecordReferenceSchema
>;

export const marketplaceRenewalWindowDueEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  occurrenceId: uuidSchema('Marketplace Workflow Occurrence ID'),
  ruleId: uuidSchema('Renewal Window Rule ID'),
  leadWindowDays: z.number().int().min(0).describe('Configured lead window in days ahead of deadline'),
  businessTimezone: z.string().min(1).describe('IANA business timezone used for schedule evaluation'),
  scheduledFor: z.string().datetime().describe('Scheduled window open timestamp (ISO 8601)'),
  windowDate: z
    .string()
    .regex(ISO_LOCAL_DATE_REGEX, 'Expected YYYY-MM-DD local date')
    .describe('Local calendar date in business timezone when the lead window opened (YYYY-MM-DD)'),
  isCatchUp: z.boolean().describe('Whether this occurrence was emitted during catch-up after a missed run'),
  externalIdentityId: uuidSchema('External Subscription Identity ID'),
  externalSubscriptionId: z.string().min(1).describe('Provider-scoped external subscription identifier'),
  subscriptionDisplayName: z.string().min(1).nullable().optional().describe('Human-readable subscription name'),
  accountScope: z.string().min(1).describe('Supplier account scope'),
  providerNamespace: z.string().min(1).describe('Provider namespace'),
  providerKey: z.string().min(1).describe('Marketplace provider key'),
  connectionId: uuidSchema('Marketplace Connection ID'),
  sourceId: uuidSchema('Marketplace Source ID').nullable().optional(),
  termFingerprint: z.string().min(1).describe('Deterministic fingerprint of the active subscription term'),
  billingTerm: z.string().min(1).nullable().optional().describe('Billing term (e.g. monthly, annual)'),
  commitmentTerm: z.string().min(1).nullable().optional().describe('Commitment term (e.g. P1Y, P1M)'),
  observationId: uuidSchema('Source Observation ID'),
  sourceEvidenceRef: z.string().min(1).describe('Source evidence reference supporting the term dates'),
  clientId: entityIdSchema('Client ID', 'client').nullable().optional(),
  subjectMappingId: uuidSchema('Marketplace Subject Mapping ID').nullable().optional(),
  supplierOfferId: uuidSchema('Marketplace Supplier Offer ID').nullable().optional(),
  serviceId: uuidSchema('Service / Product ID').nullable().optional(),
  bindingId: uuidSchema('Contract Item Binding ID').nullable().optional(),
  clientContractId: uuidSchema('Client Contract ID').nullable().optional(),
  contractLineId: uuidSchema('Contract Line ID').nullable().optional(),
  attributionScope: z
    .enum(MARKETPLACE_RENEWAL_ATTRIBUTION_SCOPES)
    .describe('Client attribution scope (client, shared_pool, or unattributed)'),
  deadlineBasis: z
    .enum(MARKETPLACE_RENEWAL_DEADLINE_BASES)
    .describe('Whether the window was scheduled from cancellation_deadline or renewal_date_fallback'),
  effectiveDeadlineAt: z.string().datetime().describe('Effective deadline timestamp used for window evaluation (ISO 8601)'),
  effectiveDeadlineLocalDate: z
    .string()
    .regex(ISO_LOCAL_DATE_REGEX, 'Expected YYYY-MM-DD local date')
    .describe('Effective deadline calendar date in business timezone (YYYY-MM-DD)'),
  cancellationDeadlineAt: z.string().datetime().nullable().describe('Cancellation deadline timestamp if provided (ISO 8601)'),
  renewalAt: z.string().datetime().nullable().describe('Renewal timestamp if provided (ISO 8601)'),
  summary: z.string().min(1).describe('Human-readable renewal window summary'),
  reason: z.string().min(1).describe('Explicit explanation of deadline precedence and fallback basis'),
  recordReference: marketplaceRenewalRecordReferenceSchema,
}).describe('Payload for MARKETPLACE_RENEWAL_WINDOW_DUE');

export type MarketplaceRenewalWindowDueEventPayload = z.infer<
  typeof marketplaceRenewalWindowDueEventPayloadSchema
>;
