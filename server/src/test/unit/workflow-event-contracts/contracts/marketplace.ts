import {
  buildMarketplaceIssueOpenedPayload,
  buildMarketplaceIssueOpenedPayloadFromSnapshot,
  buildMarketplaceIssueOpenedPayloadFromTransition,
  type MarketplaceIssueOpenedTransition,
} from '../../../../../../ee/server/src/lib/integrations/marketplace/workflowOccurrenceContracts';
import {
  buildMarketplaceRenewalWindowDuePayload,
  buildMarketplaceRenewalWindowDuePayloadFromSnapshot,
} from '../../../../../../ee/server/src/lib/integrations/marketplace/renewalWindowContracts';
import type { EmitterContracts } from '../registryTypes';
import { EARLIER, IDS, NOW } from '../fixtures';

const OCCURRENCE_SERVICE =
  'ee/server/src/lib/integrations/marketplace/workflowOccurrenceService.ts';
const RENEWAL_WINDOW_SERVICE =
  'ee/server/src/lib/integrations/marketplace/renewalWindowService.ts';

type MarketplaceEventType =
  | 'MARKETPLACE_ISSUE_OPENED'
  | 'MARKETPLACE_RENEWAL_WINDOW_DUE';

const OCCURRENCE_ID = 'f1f1f1f1-0000-5000-8000-000000000001';
const ISSUE_ID = 'f1f1f1f1-0000-4000-8000-000000000002';
const HISTORY_ID = 'f1f1f1f1-0000-4000-8000-000000000003';
const BINDING_ID = 'f1f1f1f1-0000-4000-8000-000000000004';
const CONTRACT_LINE_ID = 'f1f1f1f1-0000-4000-8000-000000000005';
const SUBJECT_MAPPING_ID = 'f1f1f1f1-0000-4000-8000-000000000006';
const SUPPLIER_OFFER_ID = 'f1f1f1f1-0000-4000-8000-000000000007';
const CONNECTION_ID = 'f1f1f1f1-0000-4000-8000-000000000008';
const SOURCE_ID = 'f1f1f1f1-0000-4000-8000-000000000009';
const EXTERNAL_IDENTITY_ID = 'f1f1f1f1-0000-4000-8000-000000000010';
const RENEWAL_RULE_ID = 'f1f1f1f1-0000-4000-8000-000000000011';
const OBSERVATION_ID = 'f1f1f1f1-0000-4000-8000-000000000012';
const RENEWAL_OCCURRENCE_ID = 'f1f1f1f1-0000-5000-8000-000000000013';

const openedTransition: MarketplaceIssueOpenedTransition = {
  tenant: IDS.tenant,
  issueId: ISSUE_ID,
  historyId: HISTORY_ID,
  sequenceNumber: 1,
  transitionKind: 'opened',
  issueCode: 'conflicting_identity_claim',
  severity: 'blocking',
  scope: 'pool',
  issueFingerprint: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  bindingId: BINDING_ID,
  clientId: IDS.client,
  clientContractId: IDS.contract,
  contractLineId: CONTRACT_LINE_ID,
  serviceId: IDS.service,
  configId: null,
  subjectMappingId: SUBJECT_MAPPING_ID,
  supplierOfferId: SUPPLIER_OFFER_ID,
  providerKey: 'synthetic-directory',
  connectionId: CONNECTION_ID,
  sourceId: SOURCE_ID,
  periodStart: '2026-07-01T00:00:00.000Z',
  periodEnd: '2026-08-01T00:00:00.000Z',
  firstOccurredAt: EARLIER,
  occurredAt: NOW,
  summary: 'Ambiguous pool assignment requires operator review before billing.',
  reason: 'Ambiguous pool assignment requires operator review before billing.',
  blocksBilling: true,
  affectsQuantityMutation: true,
  affectsDerivedCharge: true,
  evidenceRefs: ['directory:page-1:row-4'],
  recordReferences: {
    issueId: ISSUE_ID,
    bindingId: BINDING_ID,
    clientId: IDS.client,
    clientContractId: IDS.contract,
    contractLineId: CONTRACT_LINE_ID,
    serviceId: IDS.service,
    configId: null,
    subjectMappingId: SUBJECT_MAPPING_ID,
    supplierOfferId: SUPPLIER_OFFER_ID,
    connectionId: CONNECTION_ID,
    sourceId: SOURCE_ID,
    observationIds: [],
    shareIds: [],
    invoiceIds: [],
    pricingAssignmentId: null,
    pricingPolicyId: null,
    pricingPolicyVersionId: null,
    pricingDecisionId: null,
  },
};

export const marketplaceContracts = {
  MARKETPLACE_ISSUE_OPENED: {
    status: 'covered',
    cases: [
      {
        site: `${OCCURRENCE_SERVICE}#recordIssueOpenedOccurrenceInTransaction`,
        publishPath: 'rawPublishEvent',
        expectFields: [
          'tenantId',
          'occurrenceId',
          'issueId',
          'historyId',
          'sequenceNumber',
          'transitionKind',
          'issueCode',
          'severity',
          'scope',
          'clientId',
          'bindingId',
          'recordReference',
        ],
        build: () =>
          buildMarketplaceIssueOpenedPayloadFromTransition({
            occurrenceId: OCCURRENCE_ID,
            transition: openedTransition,
          }),
      },
      {
        site: `${OCCURRENCE_SERVICE}#deliverMarketplaceWorkflowOccurrence`,
        publishPath: 'rawPublishEvent',
        expectFields: ['occurrenceId', 'issueId', 'transitionKind', 'recordReference'],
        build: () =>
          buildMarketplaceIssueOpenedPayloadFromSnapshot(
            buildMarketplaceIssueOpenedPayload({
              tenantId: IDS.tenant,
              occurrenceId: OCCURRENCE_ID,
              issueId: ISSUE_ID,
              historyId: HISTORY_ID,
              sequenceNumber: 3,
              transitionKind: 'reopened',
              issueCode: 'missing_price_evidence',
              severity: 'blocking',
              scope: 'pricing',
              issueFingerprint:
                'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
              providerKey: 'synthetic-distributor',
              connectionId: CONNECTION_ID,
              sourceId: SOURCE_ID,
              clientId: IDS.client,
              bindingId: BINDING_ID,
              clientContractId: IDS.contract,
              contractLineId: CONTRACT_LINE_ID,
              serviceId: IDS.service,
              configId: null,
              subjectMappingId: SUBJECT_MAPPING_ID,
              supplierOfferId: SUPPLIER_OFFER_ID,
              periodStart: '2026-07-01T00:00:00.000Z',
              periodEnd: '2026-08-01T00:00:00.000Z',
              firstOccurredAt: EARLIER,
              occurredAt: NOW,
              summary: 'Wholesale unit cost is missing for active pricing period.',
              reason: 'Issue recurred after earlier resolution.',
              blocksBilling: true,
              affectsQuantityMutation: false,
              affectsDerivedCharge: true,
              evidenceRefs: ['distributor:offer-1'],
            })
          ),
      },
    ],
  },
  MARKETPLACE_RENEWAL_WINDOW_DUE: {
    status: 'covered',
    cases: [
      {
        site: `${RENEWAL_WINDOW_SERVICE}#syncSubscriptionRenewalWindowsForTenant`,
        publishPath: 'rawPublishEvent',
        expectFields: [
          'tenantId',
          'occurrenceId',
          'ruleId',
          'leadWindowDays',
          'businessTimezone',
          'scheduledFor',
          'windowDate',
          'isCatchUp',
          'externalIdentityId',
          'externalSubscriptionId',
          'providerKey',
          'termFingerprint',
          'deadlineBasis',
          'effectiveDeadlineAt',
          'effectiveDeadlineLocalDate',
          'cancellationDeadlineAt',
          'renewalAt',
          'attributionScope',
          'recordReference',
        ],
        build: () =>
          buildMarketplaceRenewalWindowDuePayload({
            tenantId: IDS.tenant,
            occurredAt: NOW,
            occurrenceId: RENEWAL_OCCURRENCE_ID,
            ruleId: RENEWAL_RULE_ID,
            leadWindowDays: 30,
            businessTimezone: 'America/New_York',
            scheduledFor: '2026-07-01T04:00:00.000Z',
            windowDate: '2026-07-01',
            isCatchUp: false,
            externalIdentityId: EXTERNAL_IDENTITY_ID,
            externalSubscriptionId: 'sub-m365-e3-001',
            subscriptionDisplayName: 'M365 E3 Annual Subscription',
            accountScope: 'acct-acme-001',
            providerNamespace: 'dist-sim',
            providerKey: 'synthetic-distributor',
            connectionId: CONNECTION_ID,
            sourceId: SOURCE_ID,
            termFingerprint:
              'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            billingTerm: 'monthly',
            commitmentTerm: 'P1Y',
            observationId: OBSERVATION_ID,
            sourceEvidenceRef: 'dist:sub-001:rev-1',
            clientId: IDS.client,
            subjectMappingId: SUBJECT_MAPPING_ID,
            supplierOfferId: SUPPLIER_OFFER_ID,
            serviceId: IDS.service,
            bindingId: BINDING_ID,
            clientContractId: IDS.contract,
            contractLineId: CONTRACT_LINE_ID,
            attributionScope: 'client',
            deadlineBasis: 'cancellation_deadline',
            effectiveDeadlineAt: '2026-07-31T23:59:59.000Z',
            effectiveDeadlineLocalDate: '2026-07-31',
            cancellationDeadlineAt: '2026-07-31T23:59:59.000Z',
            renewalAt: '2026-08-07T00:00:00.000Z',
            summary:
              'M365 E3 Annual Subscription entered its 30-day lead window ahead of cancellation deadline (2026-07-31 America/New_York).',
            reason:
              'Renewal window scheduled from the subscription cancellation deadline (preferred over renewal date).',
          }),
      },
      {
        site: `${OCCURRENCE_SERVICE}#deliverMarketplaceWorkflowOccurrence`,
        publishPath: 'rawPublishEvent',
        expectFields: [
          'occurrenceId',
          'deadlineBasis',
          'effectiveDeadlineAt',
          'isCatchUp',
          'recordReference',
        ],
        build: () =>
          buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
            buildMarketplaceRenewalWindowDuePayload({
              tenantId: IDS.tenant,
              occurredAt: NOW,
              occurrenceId: RENEWAL_OCCURRENCE_ID,
              ruleId: RENEWAL_RULE_ID,
              leadWindowDays: 14,
              businessTimezone: 'UTC',
              scheduledFor: '2026-07-18T00:00:00.000Z',
              windowDate: '2026-07-18',
              isCatchUp: true,
              externalIdentityId: EXTERNAL_IDENTITY_ID,
              externalSubscriptionId: 'sub-m365-e3-002',
              subscriptionDisplayName: 'M365 E3 Renewal Fallback',
              accountScope: 'acct-shared-pool',
              providerNamespace: 'dist-sim',
              providerKey: 'synthetic-distributor',
              connectionId: CONNECTION_ID,
              sourceId: SOURCE_ID,
              termFingerprint:
                'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
              billingTerm: 'annual',
              commitmentTerm: 'P1Y',
              observationId: OBSERVATION_ID,
              sourceEvidenceRef: 'dist:sub-002:rev-1',
              clientId: null,
              subjectMappingId: SUBJECT_MAPPING_ID,
              supplierOfferId: SUPPLIER_OFFER_ID,
              serviceId: IDS.service,
              bindingId: null,
              clientContractId: null,
              contractLineId: null,
              attributionScope: 'shared_pool',
              deadlineBasis: 'renewal_date_fallback',
              effectiveDeadlineAt: '2026-08-01T00:00:00.000Z',
              effectiveDeadlineLocalDate: '2026-08-01',
              cancellationDeadlineAt: null,
              renewalAt: '2026-08-01T00:00:00.000Z',
              summary:
                'M365 E3 Renewal Fallback entered its 14-day lead window ahead of renewal date (fallback) (2026-08-01 UTC).',
              reason:
                'Renewal window scheduled using the renewal date as a labelled fallback because no cancellation deadline was provided.',
            })
          ),
      },
    ],
  },
} satisfies Pick<EmitterContracts, MarketplaceEventType>;
