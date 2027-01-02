import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildProjectCreatedPayload } from '@alga-psa/workflow-streams';
import type { IOpportunity } from '@alga-psa/types';
import { OpportunityModel } from '../models/opportunityModel';
import { promoteProspectClientAfterWin } from './clientLifecyclePromotion';
import { ensureEnterpriseOpportunityCloseGatesRegistered, runOpportunityCloseGates } from './closeGates';
import { buildOpportunityStageChangedPayload, buildOpportunityStatusChangedPayload } from './opportunityEventBuilders';
import { publishOpportunityEventAfterCommit } from './opportunityEvents';
import { removeOpportunityStepScheduleEntries } from './opportunitySteps';
import { prepareOpportunityWinConversions, type OpportunityWinActor, type WinOpportunityOptions } from './opportunityWin';
import { recordEvidence } from './stageEngine';

export interface WinOpportunityCoreOptions extends WinOpportunityOptions {
  /** A contract the winning quote was already converted to; recorded on the deal without converting again. */
  converted_contract_id?: string;
}

/** Close an open deal as won or lost in the caller's transaction, with its events. */
export async function closeOpportunity(trx: Knex.Transaction, tenant: string, opportunityId: string, status: 'won' | 'lost', patch: Partial<IOpportunity>, actorUserId: string): Promise<IOpportunity> {
  const current = await tenantDb(trx, tenant).table('opportunities').where({ opportunity_id: opportunityId }).forUpdate().first<IOpportunity>();
  if (!current) throw new Error('Opportunity not found');
  if (current.status !== 'open') throw new Error('Only open opportunities can be closed');
  // The steps stay as plan history, but a closed deal holds no calendar time.
  await removeOpportunityStepScheduleEntries(trx, tenant, opportunityId, actorUserId);
  const changedAt = new Date().toISOString();
  const updated = await OpportunityModel.update(trx, tenant, opportunityId, { ...patch, status, stage: status, next_action: null, next_action_due: null });
  if (current.stage !== status) {
    publishOpportunityEventAfterCommit(trx, tenant, 'OPPORTUNITY_STAGE_CHANGED', buildOpportunityStageChangedPayload({
      opportunityId, clientId: current.client_id, previousStage: current.stage, newStage: status, changedAt,
    }), `opportunity_stage_changed:${opportunityId}:${status}:${changedAt}`);
  }
  const payload = buildOpportunityStatusChangedPayload({ opportunityId, clientId: current.client_id, previousStatus: current.status, newStatus: status, changedAt });
  publishOpportunityEventAfterCommit(trx, tenant, 'OPPORTUNITY_STATUS_CHANGED', payload, `opportunity_status_changed:${opportunityId}:${status}:${changedAt}`);
  return updated;
}

/**
 * Win a deal in the caller's transaction: close gates, conversions, status change, evidence and
 * client promotion. Shared by the MSP action and the ordered-quote import; permission checks stay
 * with the caller. A gate refusal throws `OpportunityCloseRefusedError`.
 */
export async function winOpportunityInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  opportunityId: string,
  actorUserId: string,
  options: WinOpportunityCoreOptions = {},
  /** Required when the win creates a project; importers that pass no template need none. */
  actor?: OpportunityWinActor,
): Promise<IOpportunity> {
  const { converted_contract_id: convertedContractId, ...conversionOptions } = options;
  await ensureEnterpriseOpportunityCloseGatesRegistered();
  await runOpportunityCloseGates(trx, tenant, opportunityId);
  const conversions = {
    ...(convertedContractId ? { converted_contract_id: convertedContractId } : {}),
    ...await prepareOpportunityWinConversions(trx, tenant, opportunityId, actorUserId, conversionOptions, undefined, actor),
  };
  const now = new Date().toISOString();
  const updated = await closeOpportunity(trx, tenant, opportunityId, 'won', {
    won_at: now,
    ...conversions,
  }, actorUserId);
  const projectId = conversions.converted_project_id;
  if (projectId) {
    const createdAt = new Date();
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'PROJECT_CREATED',
      ctx: {
        tenantId: tenant,
        occurredAt: createdAt,
        actor: { actorType: 'USER', actorUserId },
      },
      payload: buildProjectCreatedPayload({
        projectId,
        createdByUserId: actorUserId,
        createdAt,
      }),
    }), `project_created_from_opportunity:${opportunityId}:${projectId}`);
  }
  await recordEvidence(trx, tenant, {
    opportunityId,
    checkpoint: 'won',
    source: 'user_declared',
    detail: projectId
      ? `Opportunity marked won; project ${projectId} created from template`
      : 'Opportunity marked won',
    recordedBy: actorUserId,
  });
  await promoteProspectClientAfterWin(trx, tenant, updated.client_id, now);
  return updated;
}
