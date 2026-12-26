import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveBundleNarrowingRulesForEvaluation, type AuthorizationRecord, type BundleNarrowingRule } from '@alga-psa/authorization';
import { lockCoManagedLocalAuthentication } from './localAuthentication';
import { hasCoManagedLocalPermission } from './localPermission';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import { authorizeCoManagedSnapshotRecord, isCoManagedSharedWorkError, isCoManagedUuid, snapshotCoManagedSessionActor,
  type CoManagedLocalPolicySnapshot, type CoManagedSessionActor } from './sharedWorkIdentity';

export type CoManagedSponsorAction = 'read' | 'manage';

/** The persisted relationship columns the sponsor-side projection is built from (read from the customer's row, never from a caller). */
export interface CoManagedSponsorRelationshipRow {
  relationship_id: string; sponsor_tenant: string; sponsor_client_id?: string | null; escalation_board_id?: string | null;
}

/** The rule sets sponsor management composes: client/read, ticket/read and co_management/<action>. The single
 * definition, shared by `withManagement` (list projections) and the relationship authorization below. */
export function coManagedSponsorRuleSets(allRules: readonly BundleNarrowingRule[], action: CoManagedSponsorAction) {
  const rules = (type: string, operation: string) => allRules.filter(rule => rule.resource === type && rule.action === operation);
  const clientRules = rules('client', 'read'), boardRules = rules('ticket', 'read'), managementRules = rules('co_management', action);
  return { clientRules, boardRules, managementRules,
    redactions: [...clientRules, ...boardRules, ...managementRules].flatMap(rule => rule.redactedFields ?? []) };
}

const COMPOSED = (action: CoManagedSponsorAction) => [['client', 'read'], ['ticket', 'read'], ['co_management', action]] as const;
const PERMISSIONS = [['client', 'read'], ['ticket', 'read'], ['co_management', 'read'], ['co_management', 'manage']] as const;
const ID_FIELDS = ['client_id', 'clients.client_id', 'board_id', 'boards.board_id', 'tickets.board_id'];

/** The actor's sponsor authority, locked once per transaction: verified session credential, locked subject, the
 * full assigned bundle rule set and current RBAC for the composed permissions. Evaluating it costs no further locks. */
export interface CoManagedSponsorAuthority {
  actor: CoManagedSessionActor;
  snapshot: CoManagedLocalPolicySnapshot;
  /** Re-verifies the session credential (expiry and revocation) after any lock waits. */
  assertCurrent: () => Promise<void>;
}

export async function lockCoManagedSponsorAuthority(trx: Knex.Transaction, input: CoManagedSessionActor): Promise<CoManagedSponsorAuthority> {
  const actor = snapshotCoManagedSessionActor(input);
  const credential = await lockCoManagedLocalAuthentication(trx, actor);
  const rules = await resolveBundleNarrowingRulesForEvaluation(trx,
    { subject: credential.subject, resource: { type: 'co_management', action: 'read' }, knex: trx }, { lock: true });
  const granted = new Set<string>();
  for (const [resource, action] of PERMISSIONS)
    if (await hasCoManagedLocalPermission(trx, actor, resource, action, true)) granted.add(`${resource}:${action}`);
  await credential.assertCurrent();
  return { actor, assertCurrent: credential.assertCurrent,
    snapshot: { trx, subject: credential.subject, rules, permits: (resource, action) => granted.has(`${resource}:${action}`) } };
}

/**
 * THE mapping from a persisted relationship to its sponsor-side authorization record: the home client and
 * escalation board it was set up for. Every identifier must be a UUID, the relationship must be held by this
 * sponsor, and the client and board must exist in the sponsor's own workspace (share-locked for the rest of the
 * transaction). Anything else is null, and callers refuse it exactly like an out-of-scope relationship.
 */
export async function projectCoManagedSponsorRelationship(trx: Knex.Transaction, sponsorTenant: string,
  row: CoManagedSponsorRelationshipRow | null | undefined): Promise<AuthorizationRecord | null> {
  if (!row || row.sponsor_tenant !== sponsorTenant ||
      ![sponsorTenant, row.relationship_id, row.sponsor_client_id, row.escalation_board_id].every(isCoManagedUuid)) return null;
  const home = tenantDb(trx, sponsorTenant);
  const client = await home.table('clients').where('client_id', row.sponsor_client_id).forShare().first('client_id');
  const board = client ? await home.table('boards').where('board_id', row.escalation_board_id).forShare().first('board_id') : null;
  if (!client || !board) return null;
  return { id: row.relationship_id, clientId: row.sponsor_client_id!, boardId: row.escalation_board_id! };
}

async function passes(authority: CoManagedSponsorAuthority, record: AuthorizationRecord, action: CoManagedSponsorAction): Promise<boolean> {
  const { snapshot } = authority;
  if (isCoManagedReadFieldHidden(coManagedSponsorRuleSets(snapshot.rules, action).redactions, ID_FIELDS)) return false;
  for (const [resource, operation] of COMPOSED(action)) {
    if (!snapshot.permits(resource, operation)) return false;
    try { await authorizeCoManagedSnapshotRecord(snapshot, resource, operation, record); }
    catch (error) { if (isCoManagedSharedWorkError(error)) return false; throw error; }
  }
  return true;
}

/**
 * THE sponsor-relationship authorization primitive. The sponsor user may use the relationship only when its
 * record (sponsor client + escalation board) passes the actor's current home authority for client/read,
 * ticket/read and co_management/<action>: RBAC, built-in rules, locked bundle rules and client portfolio (the
 * composition `withManagement` applies). A read is allowed by `co_management:read` or `:manage` on the record,
 * matching `requireCoManagedPolicyReader`; a change needs `:manage`. It never says why a relationship failed.
 */
export async function authorizeCoManagedSponsorRelationship(authority: CoManagedSponsorAuthority, record: AuthorizationRecord | null,
  action: CoManagedSponsorAction): Promise<boolean> {
  if (!record) return false;
  if (action === 'manage') return passes(authority, record, 'manage');
  return await passes(authority, record, 'read') || await passes(authority, record, 'manage');
}
