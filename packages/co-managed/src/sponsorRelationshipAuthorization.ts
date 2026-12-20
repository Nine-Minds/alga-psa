import type { Knex } from 'knex';
import { resolveBundleNarrowingRulesForEvaluation, type BundleNarrowingRule } from '@alga-psa/authorization';
import { lockCoManagedLocalAuthentication } from './localAuthentication';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import { authorizeCoManagedLocalRecord, CoManagedSharedWorkError, type CoManagedSessionActor } from './sharedWorkIdentity';

export type CoManagedSponsorAction = 'read' | 'manage';

/** The persisted sponsor-side projection of a relationship: the home client and escalation board it was set up for. */
export interface CoManagedSponsorRelationshipRow { relationship_id: string; sponsor_client_id?: string | null; escalation_board_id?: string | null }

/** The rule sets sponsor management composes: client/read, ticket/read and co_management/<action>. The single
 * definition, shared by `withManagement` (list projections) and the relationship authorization below. */
export function coManagedSponsorRuleSets(allRules: BundleNarrowingRule[], action: CoManagedSponsorAction) {
  const rules = (type: string, operation: string) => allRules.filter(rule => rule.resource === type && rule.action === operation);
  const clientRules = rules('client', 'read'), boardRules = rules('ticket', 'read'), managementRules = rules('co_management', action);
  return { clientRules, boardRules, managementRules,
    redactions: [...clientRules, ...boardRules, ...managementRules].flatMap(rule => rule.redactedFields ?? []) };
}

/**
 * THE sponsor-relationship authorization primitive. A sponsor user may use a relationship only when the home
 * client and escalation board it was set up for pass the actor's current home authority: RBAC, locked bundle
 * rules and client portfolio, for client/read, ticket/read and co_management/<action> (the composition
 * `withManagement` applies), under the actor's current session credential. Returns the relationships that
 * pass; a redacted client or board id hides the relationship. It never says why one was dropped.
 */
export async function filterCoManagedSponsorRelationships<T extends CoManagedSponsorRelationshipRow>(trx: Knex.Transaction,
  actor: CoManagedSessionActor, action: CoManagedSponsorAction, relationships: readonly T[]): Promise<T[]> {
  const credential = await lockCoManagedLocalAuthentication(trx, actor);
  const allRules = await resolveBundleNarrowingRulesForEvaluation(trx,
    { subject: credential.subject, resource: { type: 'co_management', action }, knex: trx }, { lock: true });
  const { redactions } = coManagedSponsorRuleSets(allRules, action);
  const hiddenIds = isCoManagedReadFieldHidden(redactions, ['client_id', 'clients.client_id', 'board_id', 'boards.board_id', 'tickets.board_id']);
  const allowed: T[] = [];
  for (const relationship of relationships) {
    if (hiddenIds || !relationship.sponsor_client_id || !relationship.escalation_board_id) continue;
    const record = { id: relationship.relationship_id, clientId: relationship.sponsor_client_id, boardId: relationship.escalation_board_id };
    try {
      for (const [resourceType, operation] of [['client', 'read'], ['ticket', 'read'], ['co_management', action]] as const)
        await authorizeCoManagedLocalRecord(trx, actor, credential.subject, resourceType, operation, record);
      allowed.push(relationship);
    } catch (error) { if (!(error instanceof CoManagedSharedWorkError)) throw error; }
  }
  await credential.assertCurrent();
  return allowed;
}

/** One relationship through the primitive; false when it is out of the actor's scope. */
export async function isCoManagedSponsorRelationshipAuthorized(trx: Knex.Transaction, actor: CoManagedSessionActor,
  action: CoManagedSponsorAction, relationship: CoManagedSponsorRelationshipRow): Promise<boolean> {
  return (await filterCoManagedSponsorRelationships(trx, actor, action, [relationship])).length === 1;
}
