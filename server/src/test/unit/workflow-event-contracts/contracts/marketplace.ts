import {
  buildMarketplaceIssueOpenedPayload,
  buildMarketplaceIssueOpenedPayloadFromSnapshot,
  buildMarketplaceIssueOpenedPayloadFromTransition,
  type MarketplaceIssueOpenedTransition,
} from '../../../../../../ee/server/src/lib/integrations/marketplace/workflowOccurrenceContracts';
import type { EmitterContracts } from '../registryTypes';
import { EARLIER, IDS, NOW } from '../fixtures';

const OCCURRENCE_SERVICE =
  'ee/server/src/lib/integrations/marketplace/workflowOccurrenceService.ts';

type MarketplaceEventType = 'MARKETPLACE_ISSUE_OPENED';

const OCCURRENCE_ID = 'f1f1f1f1-0000-5000-8000-000000000001';
const ISSUE_ID = 'f1f1f1f1-0000-4000-8000-000000000002';
const HISTORY_ID = 'f1f1f1f1-0000-4000-8000-000000000003';
const BINDING_ID = 'f1f1f1f1-0000-4000-8000-000000000004';
const CONTRACT_LINE_ID = 'f1f1f1f1-0000-4000-8000-000000000005';
const SUBJECT_MAPPING_ID = 'f1f1f1f1-0000-4000-8000-000000000006';
const SUPPLIER_OFFER_ID = 'f1f1f1f1-0000-4000-8000-000000000007';
const CONNECTION_ID = 'f1f1f1f1-0000-4000-8000-000000000008';
const SOURCE_ID = 'f1f1f1f1-0000-4000-8000-000000000009';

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
} satisfies Pick<EmitterContracts, MarketplaceEventType>;
