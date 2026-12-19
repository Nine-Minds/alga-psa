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
