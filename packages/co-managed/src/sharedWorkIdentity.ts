import { AsyncLocalStorage } from 'node:async_hooks';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createAuthorizationKernel, BuiltinAuthorizationKernelProvider, BundleAuthorizationKernelProvider, assembleAuthorizationSubject,
  loadSubjectResolverFacts, resolveBundleNarrowingRulesForEvaluation, type AuthorizationRecord, type AuthorizationSubject,
  type BundleNarrowingRule, type ScopeConstraint } from '@alga-psa/authorization';
import { hasCoManagedLocalPermission } from './localPermission';

/** The only identity shape policy code accepts: always the authenticated home tenant. */
export interface CoManagedHomeActor { tenant: string; userId: string }

/** Authentication adapters construct this from a verified home session. */
export interface CoManagedSessionActor extends CoManagedHomeActor { kind: 'session'; sessionId: string }
/**
 * Verified inbound-mail credential. An email sender has no session, so L5's inbound admission (verified
 * `cm2:` token + sender address that is a participant) runs the writer inside this scope. Within it, and only
 * for the exact (tenant, user, sessionId) named, the sessions-table check is replaced by the active-identity
 * check. The sessionId is the message-derived operation id, never a real session. Outside the scope nothing changes.
 */
// Shared through globalThis: a bundler may load this module more than once (see isCoManagedSharedWorkError).
type MailScope = { tenant: string; userId: string; sessionId: string };
const mailScopeKey = Symbol.for('alga.coManaged.mailCredentialScope');
const mailCredential: AsyncLocalStorage<MailScope> = ((globalThis as any)[mailScopeKey] ??= new AsyncLocalStorage<MailScope>());
export function withCoManagedMailCredential<T>(credential: { tenant: string; userId: string; sessionId: string }, run: () => Promise<T>): Promise<T> {
  if (![credential?.tenant, credential?.userId, credential?.sessionId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  return mailCredential.run({ ...credential }, run);
}
function isMailCredential(actor: { tenant: string; userId: string }, sessionId?: string): boolean {
  const scope = mailCredential.getStore();
  return Boolean(scope && sessionId && scope.tenant === actor.tenant && scope.userId === actor.userId && scope.sessionId === sessionId);
}

export class CoManagedSharedWorkError extends Error {
  readonly code = 'CO_MANAGED_SHARED_WORK_FORBIDDEN';
  constructor() { super('This shared resource is not available for the requested operation.'); this.name = 'CoManagedSharedWorkError'; }
}

/**
 * Worker adapters can load a separately compiled copy of this package, so two
 * distinct `CoManagedSharedWorkError` constructors can be live in one process:
 * this package's export map resolves the root and a few pure modules to source
 * while every worker-facing subpath resolves to the tsup bundle, and
 * `sharedWorkIdentity` is not itself an export-map entry.
 *
 * `instanceof` across that boundary silently reports false, and an authorization
 * rejection that should have been terminal is rethrown as an unclassified
 * failure instead. `@alga-psa/licensing`'s `isCoManagedLifecycleError` already
 * matches on the explicit contract for the same reason; this is its counterpart.
 */
export function isCoManagedSharedWorkError(error: unknown): error is CoManagedSharedWorkError {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as Partial<CoManagedSharedWorkError>;
  return candidate.name === 'CoManagedSharedWorkError' && candidate.code === 'CO_MANAGED_SHARED_WORK_FORBIDDEN';
}
export function isCoManagedUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
export function snapshotCoManagedSessionActor(input: CoManagedSessionActor): CoManagedSessionActor {
  if (!input || input.kind !== 'session' || ![input.tenant, input.userId, input.sessionId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  return { kind: 'session', tenant: input.tenant, userId: input.userId, sessionId: input.sessionId };
}
async function lockCoManagedHomeIdentity(trx: Knex.Transaction, actor: CoManagedHomeActor, sessionId?: string): Promise<AuthorizationSubject> {
  const home = tenantDb(trx, actor.tenant);
  const user = await home.table('users').where({ user_id: actor.userId, user_type: 'internal', is_inactive: false }).forShare().first('user_id');
  if (!user) throw new CoManagedSharedWorkError();
  if (sessionId && !isMailCredential(actor, sessionId) && !await home.table('sessions').where({ session_id: sessionId, user_id: actor.userId })
    .whereNull('revoked_at').forShare().first('session_id')) throw new CoManagedSharedWorkError();
  const memberships = await home.table('team_members').where('user_id', actor.userId).forShare().select('team_id');
  const roles = await home.table('user_roles').where('user_id', actor.userId).forShare().select('role_id');
  const managed = await home.table('users').where({ reports_to: actor.userId, user_type: 'internal', is_inactive: false }).forShare().select('user_id');
  const portfolio = await home.table('user_client_portfolios').where('user_id', actor.userId).forShare().orderBy('client_id').select('client_id');
  // The same facts the shared subject resolver loads (roles, teams, managed users, client portfolio and built-in
  // resolver facts), read here under share locks, and assembled by the shared definition of what a subject is.
  const resolverFacts = await loadSubjectResolverFacts(trx, { tenant: actor.tenant, userId: actor.userId });
  return assembleAuthorizationSubject({ tenant: actor.tenant, user: { user_id: actor.userId, user_type: 'internal' }, facts: {
    roleIds: roles.map(row => row.role_id), teamIds: memberships.map(row => row.team_id), managedUserIds: managed.map(row => row.user_id),
    storedPortfolioClientIds: portfolio.map(row => row.client_id), ...(resolverFacts ? { resolverFacts } : {}) } });
}
export async function lockCoManagedSessionIdentity(trx: Knex.Transaction, actor: CoManagedSessionActor): Promise<AuthorizationSubject> {
  const verified = snapshotCoManagedSessionActor(actor);
  return lockCoManagedHomeIdentity(trx, verified, verified.sessionId);
}
/** Background recipients have their own active home identity, never an author's session. */
export async function lockCoManagedRecipientIdentity(trx: Knex.Transaction, actor: CoManagedHomeActor): Promise<AuthorizationSubject> {
  return lockCoManagedActiveHomeIdentity(trx, actor);
}
/** Active home identity for non-session policy evaluation (recipients and
 * proposed assignees). Callers must separately retain resource authority. */
export async function lockCoManagedActiveHomeIdentity(trx: Knex.Transaction, actor: CoManagedHomeActor): Promise<AuthorizationSubject> {
  if (!actor || ![actor.tenant, actor.userId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  return lockCoManagedHomeIdentity(trx, actor);
}
export async function assertCoManagedSessionUnexpired(trx: Knex.Transaction, actor: CoManagedSessionActor): Promise<void> {
  if (isMailCredential(actor, actor.sessionId)) {
    if (!await tenantDb(trx, actor.tenant).table('users').where({ user_id: actor.userId, user_type: 'internal', is_inactive: false }).first('user_id')) throw new CoManagedSharedWorkError();
    return;
  }
  if (!await tenantDb(trx, actor.tenant).table('sessions').where({ session_id: actor.sessionId, user_id: actor.userId })
    .whereNull('revoked_at').where('expires_at', '>', trx.raw('clock_timestamp()')).first('session_id')) throw new CoManagedSharedWorkError();
}

/** Evaluate only fields for which the caller supplied a meaningful home-tenant
 * projection. Unknown fields cannot accidentally compare against customer IDs. */
export function matchesCoManagedScopeConstraints(constraints: ScopeConstraint[], record: AuthorizationRecord): boolean {
  const fields: Record<string, unknown> = { client_id: record.clientId, board_id: record.boardId,
    owner_user_id: record.ownerUserId, assigned_to: record.assignedUserIds?.[0] };
  return constraints.every(constraint => {
    if (!(constraint.field in fields) || fields[constraint.field] === undefined) return false;
    if (constraint.operator === 'eq') return fields[constraint.field] === constraint.value;
    if (constraint.operator === 'in' && Array.isArray(constraint.value)) return constraint.value.includes(fields[constraint.field]);
    return false;
  });
}


/** The same locked home authority applies to customer-local handoffs and MSP
 * shared commands; only their qualified record projection differs. */
export async function authorizeCoManagedWorkRecord(trx: Knex.Transaction, actor: CoManagedHomeActor,
  subject: AuthorizationSubject, resourceType: 'ticket' | 'project', action: 'read' | 'update' | 'create', record: AuthorizationRecord) {
  return authorizeCoManagedLocalRecord(trx, actor, subject, resourceType, action, record);
}

const coManagedRecordInput = (trx: Knex.Transaction, subject: AuthorizationSubject, resourceType: string, action: string, record: AuthorizationRecord) =>
  ({ knex: trx, subject, resource: { type: resourceType, action, id: record.id }, record });
const coManagedKernel = (resolveRules: (input: any) => Promise<BundleNarrowingRule[]>, rbacEvaluator: () => Promise<boolean>) => createAuthorizationKernel({
  builtinProvider: new BuiltinAuthorizationKernelProvider(),
  bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules }),
  rbacEvaluator,
});

/** Current local RBAC and bundle policy for a concrete tenant-owned record. */
export async function authorizeCoManagedLocalRecord(trx: Knex.Transaction, actor: CoManagedHomeActor,
  subject: AuthorizationSubject, resourceType: string, action: string, record: AuthorizationRecord, mutationKind?: 'approve') {
  const kernel = coManagedKernel(input => resolveBundleNarrowingRulesForEvaluation(trx, input, { lock: true }),
    () => hasCoManagedLocalPermission(trx, actor, resourceType, action, true));
  const input = coManagedRecordInput(trx, subject, resourceType, action, record);
  const decision = await kernel.authorizeResource(input);
  if (!decision.allowed || !matchesCoManagedScopeConstraints(decision.scope.constraints, record)) throw new CoManagedSharedWorkError();
  if (mutationKind && !(await kernel.authorizeMutation({ ...input, mutation: { kind: mutationKind, record } })).allowed) throw new CoManagedSharedWorkError();
  return decision;
}

/**
 * One locked authority, loaded once and evaluated for any number of records: the actor's locked subject, the
 * subject's full assigned bundle rule set (loaded under lock; it does not depend on the resource asked about) and
 * the actor's current RBAC answers. The caller keeps the transaction that took those locks open while it uses it.
 */
export interface CoManagedLocalPolicySnapshot {
  trx: Knex.Transaction;
  subject: AuthorizationSubject;
  rules: readonly BundleNarrowingRule[];
  permits: (resourceType: string, action: string) => boolean;
}

/** `authorizeCoManagedLocalRecord` against a loaded snapshot: the same kernel, RBAC, built-in rules, bundle
 * narrowing and scope constraints, without reloading or relocking the rule set per record. */
export async function authorizeCoManagedSnapshotRecord(snapshot: CoManagedLocalPolicySnapshot, resourceType: string, action: string,
  record: AuthorizationRecord) {
  const rules = [...snapshot.rules];
  const kernel = coManagedKernel(async () => rules, async () => snapshot.permits(resourceType, action));
  const decision = await kernel.authorizeResource(coManagedRecordInput(snapshot.trx, snapshot.subject, resourceType, action, record));
  if (!decision.allowed || !matchesCoManagedScopeConstraints(decision.scope.constraints, record)) throw new CoManagedSharedWorkError();
  return decision;
}
