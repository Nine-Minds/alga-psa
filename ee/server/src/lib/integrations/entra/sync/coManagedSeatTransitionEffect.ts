import type { Knex } from 'knex';
import type {
  revokeCoManagedSeatAssignment as RevokeCoManagedSeatAssignmentFn,
  revokeCoManagedSeatInvitation as RevokeCoManagedSeatInvitationFn,
} from '@alga-psa/co-managed';
import {
  registerCoManagedSeatContactAuthorityGuard,
  type CoManagedSeatInvitationContactAuthorityContext,
} from '@alga-psa/co-managed/seatInvitationContactAuthority';
import { tenantDb } from '@alga-psa/db';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { normalizeEntraId } from '../ownership/criteria';
import type {
  EntraPersistedTransitionEffect,
  EntraPlannedTransitionEffect,
  EntraTransitionEffectExecuteContext,
  EntraTransitionEffectHandler,
  EntraTransitionEffectPlanContext,
} from './transitionEffectsLedger';

/**
 * Effect type identifier for reconciling co-managed invitations and active seats
 * when a contact's source-client authority ends via Entra lifecycle transitions
 * (Slice S11 — F036, F037, F039).
 */
export const ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE =
  'co_managed_seat_reconciliation' as const;

export const ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME =
  'entra_contact_authority' as const;

export type EntraCoManagedSeatConsequenceAction =
  | 'withdraw_invitation'
  | 'revoke_seat';

export interface LiveCoManagedSeatAssignmentForContact {
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly clientId: string;
  readonly contactId: string;
  readonly state: 'invited' | 'active';
  readonly userId: string | null;
  readonly invitationId: string | null;
}

export interface EntraCoManagedSeatConsequence {
  readonly action: EntraCoManagedSeatConsequenceAction;
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly clientId: string;
  readonly contactNameId: string;
  readonly currentState: 'invited' | 'active';
  readonly transitionKind: 'transfer' | 'departure' | 'exclusion';
  readonly reason:
    | 'transferred_out'
    | 'disabled_upstream'
    | 'deleted_upstream'
    | 'excluded_by_filter';
  readonly entraObjectId: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly userPrincipalName: string | null;
}

export interface EntraCoManagedSeatConsequenceSummary {
  readonly withdrawInvitationCount: number;
  readonly revokeSeatCount: number;
  readonly total: number;
  readonly items: EntraCoManagedSeatConsequence[];
}

export interface EntraCoManagedSeatReconciliationOutcome {
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly initialState: 'invited' | 'active';
  readonly action: 'withdraw_invitation' | 'revoke_seat';
  readonly revoked: boolean;
  readonly concurrentAcceptanceFallback: boolean;
  readonly sessionsRevoked: number;
}

export interface EntraCoManagedSeatReconciliationResult {
  readonly matchedCount: number;
  readonly invitationsWithdrawn: number;
  readonly seatsRevoked: number;
  readonly alreadyEnded: number;
  readonly outcomes: EntraCoManagedSeatReconciliationOutcome[];
}

export interface EntraCoManagedSeatTransitionEffectDeps {
  readonly findLiveAssignments?: typeof findLiveCoManagedSeatAssignmentsForSourceContact;
  readonly revokeInvitation?: typeof RevokeCoManagedSeatInvitationFn;
  readonly revokeAssignment?: typeof RevokeCoManagedSeatAssignmentFn;
}

export function createEmptyEntraCoManagedSeatConsequenceSummary(): EntraCoManagedSeatConsequenceSummary {
  return {
    withdrawInvitationCount: 0,
    revokeSeatCount: 0,
    total: 0,
    items: [],
  };
}

export function summarizeEntraCoManagedSeatConsequences(
  items: readonly EntraCoManagedSeatConsequence[]
): EntraCoManagedSeatConsequenceSummary {
  let withdrawInvitationCount = 0;
  let revokeSeatCount = 0;
  for (const item of items) {
    if (item.action === 'withdraw_invitation') {
      withdrawInvitationCount += 1;
    } else if (item.action === 'revoke_seat') {
      revokeSeatCount += 1;
    }
  }
  return {
    withdrawInvitationCount,
    revokeSeatCount,
    total: items.length,
    items: [...items],
  };
}

export function coManagedSeatConsequenceActionForState(
  state: 'invited' | 'active'
): EntraCoManagedSeatConsequenceAction {
  return state === 'invited' ? 'withdraw_invitation' : 'revoke_seat';
}

function isCoManagedSeatInvitationErrorWithCode(
  error: unknown,
  code: string,
  errorCtor?: abstract new (...args: never[]) => Error
): boolean {
  if (errorCtor && error instanceof errorCtor) {
    return (error as { code?: unknown }).code === code;
  }
  return (
    error instanceof Error &&
    error.name === 'CoManagedSeatInvitationError' &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Determines whether a planned Entra lifecycle transition ends source-client
 * co-managed authority.
 *
 * Triggering transitions (F036, F037):
 *   - Verified departure (`transitionKind === 'departure'` with `sourceDeactivated === true`)
 *   - Transfer away (`transitionKind === 'transfer'`, ALWAYS regardless of `sourceDeactivated`)
 *   - Policy-driven exclusion deactivation (`transitionKind === 'exclusion'` ONLY when `sourceDeactivated === true`)
 *
 * Non-triggering transitions (F039):
 *   - `join`, `same_owner`, `return`, retained exclusions (`sourceDeactivated !== true`),
 *     or any transition lacking a concrete `(sourceClientId, sourceContactNameId)` pair.
 */
export function doesEntraTransitionEndCoManagedAuthority(
  context: Pick<
    EntraTransitionEffectPlanContext,
    'transitionKind' | 'sourceClientId' | 'sourceContactNameId' | 'sourceDeactivated'
  >
): boolean {
  const sourceClientId =
    typeof context.sourceClientId === 'string' ? context.sourceClientId.trim() : '';
  const sourceContactNameId =
    typeof context.sourceContactNameId === 'string' ? context.sourceContactNameId.trim() : '';
  if (!sourceClientId || !sourceContactNameId) {
    return false;
  }

  switch (context.transitionKind) {
    case 'departure':
      return context.sourceDeactivated === true;
    case 'transfer':
      // Transfer away ALWAYS ends source-client authority even when
      // deactivateExcludedContacts is explicitly false and the source contact
      // row is retained locally.
      return true;
    case 'exclusion':
      return context.sourceDeactivated === true;
    case 'join':
    case 'same_owner':
    case 'return':
    default:
      return false;
  }
}

/**
 * Builds a deterministic dedupe key scoped to the transition so replays of the
 * same transition deduplicate via `ON CONFLICT (tenant, dedupe_key) DO NOTHING`,
 * while a genuinely new later transition for a re-invited contact still executes.
 *
 * For legacy `disableHandler` requests carrying a non-empty `syncRunId`
 * (`metadata.legacySyncRunReplay === true`), derives a deterministic key scoped
 * to `(syncRunId, transitionKind, entraTenant, entraObject, sourceClient,
 * sourceContact)` so delayed replays of the same legacy sync run deduplicate
 * even after a contact returns and receives a new seat.
 */
export function buildEntraCoManagedSeatEffectDedupeKey(
  context: Pick<
    EntraTransitionEffectPlanContext,
    | 'transitionId'
    | 'transitionKind'
    | 'entraTenantId'
    | 'entraObjectId'
    | 'sourceClientId'
    | 'sourceContactNameId'
    | 'syncRunId'
    | 'metadata'
  >
): string {
  const entraTenant =
    normalizeEntraId(context.entraTenantId) ?? context.entraTenantId.trim().toLowerCase();
  const entraObject =
    normalizeEntraId(context.entraObjectId) ?? context.entraObjectId.trim().toLowerCase();
  const sourceClient =
    typeof context.sourceClientId === 'string' ? context.sourceClientId.trim() : '';
  const sourceContact =
    typeof context.sourceContactNameId === 'string' ? context.sourceContactNameId.trim() : '';
  const syncRunId =
    typeof context.syncRunId === 'string' ? context.syncRunId.trim() : '';
  if (context.metadata?.legacySyncRunReplay === true && syncRunId) {
    return [
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
      'legacy_sync_run',
      syncRunId,
      context.transitionKind,
      entraTenant,
      entraObject,
      sourceClient,
      sourceContact,
    ].join(':');
  }
  const transitionId =
    typeof context.transitionId === 'string' ? context.transitionId.trim() : '';
  if (transitionId) {
    return `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:transition:${transitionId}`;
  }
  return [
    ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    context.transitionKind,
    entraTenant,
    entraObject,
    sourceClient,
    sourceContact,
  ].join(':');
}

/**
 * Read-only contact-authority admission guard for `inviteCoManagedSeatTechnician`.
 *
 * Lock-order invariant: executes strictly plain read-only `SELECT`s (`ACCESS SHARE`
 * only — NEVER `FOR UPDATE` or `FOR SHARE`) after `inviteCoManagedSeatTechnician`
 * acquires `contacts FOR SHARE`. Under PostgreSQL `READ COMMITTED`, if a concurrent
 * retained-source transfer held `contacts FOR NO KEY UPDATE` and committed first,
 * these plain `SELECT`s observe the committed reassigned `entra_contact_links` row
 * and `entra_contact_link_transitions` transfer row and refuse invitation admission
 * for the old client.
 *
 * Returns `true` for manual (never-Entra-linked) contacts, contacts with an active
 * canonical Entra link on `context.clientId`, retained-excluded contacts, and contacts
 * whose Entra authority returned to `(context.clientId, context.contactId)`.
 */
export async function hasEntraCoManagedContactAuthorityInTrx(
  trx: Knex.Transaction,
  context: CoManagedSeatInvitationContactAuthorityContext
): Promise<boolean> {
  const clientId = typeof context.clientId === 'string' ? context.clientId.trim() : '';
  const contactId = typeof context.contactId === 'string' ? context.contactId.trim() : '';
  if (!clientId || !contactId) {
    return true;
  }

  const db = tenantDb(trx, context.sponsorTenant);

  const activeLink = await db
    .table('entra_contact_links')
    .where({
      client_id: clientId,
      contact_name_id: contactId,
      is_active: true,
    })
    .first(['link_id']);
  if (activeLink?.link_id) {
    return true;
  }

  const latestTransition = (await db
    .table('entra_contact_link_transitions')
    .where((qb) => {
      qb.where({
        from_client_id: clientId,
        from_contact_name_id: contactId,
      }).orWhere({
        to_client_id: clientId,
        to_contact_name_id: contactId,
      });
    })
    .orderBy('applied_at', 'desc')
    .orderBy('created_at', 'desc')
    .first([
      'transition_kind',
      'from_client_id',
      'from_contact_name_id',
      'to_client_id',
      'to_contact_name_id',
    ])) as
    | {
        transition_kind?: string | null;
        from_client_id?: string | null;
        from_contact_name_id?: string | null;
        to_client_id?: string | null;
        to_contact_name_id?: string | null;
      }
    | undefined;

  if (!latestTransition) {
    return true;
  }

  const transferredAwayFromContact =
    latestTransition.transition_kind === 'transfer' &&
    String(latestTransition.from_client_id ?? '') === clientId &&
    String(latestTransition.from_contact_name_id ?? '') === contactId &&
    (String(latestTransition.to_client_id ?? '') !== clientId ||
      String(latestTransition.to_contact_name_id ?? '') !== contactId);

  return !transferredAwayFromContact;
}

/**
 * Idempotently registers the Entra contact-authority admission guard into
 * `@alga-psa/co-managed`'s CE-safe seat invitation guard registry.
 */
export function registerEntraCoManagedContactAuthorityGuard(): () => void {
  return registerCoManagedSeatContactAuthorityGuard(
    ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
    hasEntraCoManagedContactAuthorityInTrx
  );
}

function mapLiveAssignmentRows(
  rows: unknown
): LiveCoManagedSeatAssignmentForContact[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) &&
        typeof row === 'object' &&
        Boolean((row as Record<string, unknown>).assignment_id) &&
        Boolean((row as Record<string, unknown>).arrangement_id) &&
        Boolean((row as Record<string, unknown>).client_id) &&
        Boolean((row as Record<string, unknown>).contact_id) &&
        ((row as Record<string, unknown>).state === 'invited' ||
          (row as Record<string, unknown>).state === 'active')
    )
    .map((row) => ({
      assignmentId: String(row.assignment_id),
      arrangementId: String(row.arrangement_id),
      clientId: String(row.client_id),
      contactId: String(row.contact_id),
      state: row.state === 'active' ? 'active' : 'invited',
      userId: row.user_id ? String(row.user_id) : null,
      invitationId: row.invitation_id ? String(row.invitation_id) : null,
    }));
}

/**
 * Read-only Citus-safe lookup of live (`state <> 'revoked'`) co-managed seat
 * assignments strictly by `(tenant, sourceClientId, sourceContactNameId)`.
 *
 * - Plain `SELECT` (`ACCESS SHARE` only) — never takes row locks.
 * - Never matches by email.
 * - Never touches legacy rows where `contact_id IS NULL` (S12 scope).
 */
export async function findLiveCoManagedSeatAssignmentsForSourceContact(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    sourceClientId: string;
    sourceContactNameId: string;
  }
): Promise<LiveCoManagedSeatAssignmentForContact[]> {
  const sourceClientId =
    typeof params.sourceClientId === 'string' ? params.sourceClientId.trim() : '';
  const sourceContactNameId =
    typeof params.sourceContactNameId === 'string' ? params.sourceContactNameId.trim() : '';
  if (!sourceClientId || !sourceContactNameId) {
    return [];
  }

  const db = tenantDb(conn, params.tenantId);
  const query = db
    .table('co_managed_seat_assignments as a')
    .where({
      'a.contact_id': sourceContactNameId,
      'r.client_id': sourceClientId,
    })
    .whereNot('a.state', 'revoked')
    .whereNotNull('a.contact_id')
    .select({
      assignment_id: 'a.assignment_id',
      arrangement_id: 'a.arrangement_id',
      client_id: 'r.client_id',
      contact_id: 'a.contact_id',
      state: 'a.state',
      user_id: 'a.user_id',
      invitation_id: 'a.invitation_id',
    });
  db.tenantJoin(
    query,
    'co_managed_seat_arrangements as r',
    'r.arrangement_id',
    'a.arrangement_id',
    { rootTenantColumn: 'a.tenant' }
  );
  if (typeof query.orderBy === 'function') {
    query.orderBy('a.assignment_id', 'asc');
  }

  return mapLiveAssignmentRows(await query);
}

/**
 * Batch read-only Citus-safe lookup of live co-managed seat assignments for a
 * client's contacts, keyed by `contact_id`. Strictly zero writes.
 */
export async function findLiveCoManagedSeatAssignmentsForContacts(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    clientId: string;
    contactNameIds: readonly string[];
  }
): Promise<Map<string, LiveCoManagedSeatAssignmentForContact[]>> {
  const result = new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
  const clientId = typeof params.clientId === 'string' ? params.clientId.trim() : '';
  const uniqueContactIds = Array.from(
    new Set(
      params.contactNameIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  );
  if (!clientId || uniqueContactIds.length === 0) {
    return result;
  }

  const db = tenantDb(conn, params.tenantId);
  const query = db
    .table('co_managed_seat_assignments as a')
    .where({ 'r.client_id': clientId })
    .whereIn('a.contact_id', uniqueContactIds)
    .whereNot('a.state', 'revoked')
    .whereNotNull('a.contact_id')
    .select({
      assignment_id: 'a.assignment_id',
      arrangement_id: 'a.arrangement_id',
      client_id: 'r.client_id',
      contact_id: 'a.contact_id',
      state: 'a.state',
      user_id: 'a.user_id',
      invitation_id: 'a.invitation_id',
    });
  db.tenantJoin(
    query,
    'co_managed_seat_arrangements as r',
    'r.arrangement_id',
    'a.arrangement_id',
    { rootTenantColumn: 'a.tenant' }
  );
  if (typeof query.orderBy === 'function') {
    query.orderBy('a.assignment_id', 'asc');
  }

  const mapped = mapLiveAssignmentRows(await query);
  for (const assignment of mapped) {
    const existing = result.get(assignment.contactId);
    if (existing) {
      existing.push(assignment);
    } else {
      result.set(assignment.contactId, [assignment]);
    }
  }
  return result;
}

/**
 * Tenant-scoped dry-run helper that reads live co-managed seat assignments for
 * one client's contacts without opening a write path. Short-circuits before
 * opening a DB connection when `contactNameIds` is empty.
 */
export async function previewLiveCoManagedSeatAssignmentsForContacts(
  tenantId: string,
  clientId: string,
  contactNameIds: readonly string[]
): Promise<Map<string, LiveCoManagedSeatAssignmentForContact[]>> {
  const uniqueContactIds = Array.from(
    new Set(
      contactNameIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  );
  if (!clientId.trim() || uniqueContactIds.length === 0) {
    return new Map();
  }

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return findLiveCoManagedSeatAssignmentsForContacts(knex, {
      tenantId,
      clientId,
      contactNameIds: uniqueContactIds,
    });
  });
}

/**
 * Authoritatively reconciles any live co-managed invitation or active seat
 * bound to `(tenantId, sourceClientId, sourceContactNameId)` through the public
 * `@alga-psa/co-managed` commands.
 *
 * Must be executed OUTSIDE any open DB transaction so the owning co-managed
 * commands acquire their own locks cleanly without deadlocking against Entra
 * transition locks.
 */
export async function reconcileCoManagedSeatsForSourceContactWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    sourceClientId: string;
    sourceContactNameId: string;
  },
  deps?: EntraCoManagedSeatTransitionEffectDeps
): Promise<EntraCoManagedSeatReconciliationResult> {
  const sourceClientId =
    typeof params.sourceClientId === 'string' ? params.sourceClientId.trim() : '';
  const sourceContactNameId =
    typeof params.sourceContactNameId === 'string' ? params.sourceContactNameId.trim() : '';
  if (!sourceClientId || !sourceContactNameId) {
    throw new Error(
      'Co-managed seat reconciliation requires non-empty sourceClientId and sourceContactNameId.'
    );
  }

  const findLiveAssignments =
    deps?.findLiveAssignments ?? findLiveCoManagedSeatAssignmentsForSourceContact;

  const liveAssignments = await findLiveAssignments(knex, {
    tenantId: params.tenantId,
    sourceClientId,
    sourceContactNameId,
  });

  if (liveAssignments.length === 0) {
    return {
      matchedCount: 0,
      invitationsWithdrawn: 0,
      seatsRevoked: 0,
      alreadyEnded: 0,
      outcomes: [],
    };
  }

  let revokeInvitation = deps?.revokeInvitation;
  let revokeAssignment = deps?.revokeAssignment;
  let invitationErrorCtor: (abstract new (...args: never[]) => Error) | undefined;
  if (!revokeInvitation || !revokeAssignment) {
    const coManaged = await import('@alga-psa/co-managed');
    revokeInvitation = revokeInvitation ?? coManaged.revokeCoManagedSeatInvitation;
    revokeAssignment = revokeAssignment ?? coManaged.revokeCoManagedSeatAssignment;
    invitationErrorCtor = coManaged.CoManagedSeatInvitationError;
  }

  const outcomes: EntraCoManagedSeatReconciliationOutcome[] = [];
  let invitationsWithdrawn = 0;
  let seatsRevoked = 0;
  let alreadyEnded = 0;

  for (const assignment of liveAssignments) {
    if (assignment.state === 'invited') {
      try {
        const result = await revokeInvitation(knex, {
          sponsorTenant: params.tenantId,
          assignmentId: assignment.assignmentId,
        });
        if (result.revoked) {
          invitationsWithdrawn += 1;
        } else {
          alreadyEnded += 1;
        }
        outcomes.push({
          assignmentId: assignment.assignmentId,
          arrangementId: assignment.arrangementId,
          initialState: 'invited',
          action: 'withdraw_invitation',
          revoked: result.revoked,
          concurrentAcceptanceFallback: false,
          sessionsRevoked: 0,
        });
      } catch (error) {
        if (isCoManagedSeatInvitationErrorWithCode(error, 'ASSIGNMENT_NOT_PENDING', invitationErrorCtor)) {
          // Concurrent acceptance race: the invitee accepted between lookup and
          // revoke. Immediately fall through to active seat revocation so no
          // accepted technician survives an authority-ending transition.
          const fallback = await revokeAssignment(knex, {
            sponsorTenant: params.tenantId,
            assignmentId: assignment.assignmentId,
            arrangementId: assignment.arrangementId,
          });
          if (fallback.revoked) {
            seatsRevoked += 1;
          } else {
            alreadyEnded += 1;
          }
          outcomes.push({
            assignmentId: assignment.assignmentId,
            arrangementId: assignment.arrangementId,
            initialState: 'invited',
            action: 'revoke_seat',
            revoked: fallback.revoked,
            concurrentAcceptanceFallback: true,
            sessionsRevoked: fallback.sessions_revoked,
          });
        } else {
          throw error;
        }
      }
      continue;
    }

    const result = await revokeAssignment(knex, {
      sponsorTenant: params.tenantId,
      assignmentId: assignment.assignmentId,
      arrangementId: assignment.arrangementId,
    });
    if (result.revoked) {
      seatsRevoked += 1;
    } else {
      alreadyEnded += 1;
    }
    outcomes.push({
      assignmentId: assignment.assignmentId,
      arrangementId: assignment.arrangementId,
      initialState: 'active',
      action: 'revoke_seat',
      revoked: result.revoked,
      concurrentAcceptanceFallback: false,
      sessionsRevoked: result.sessions_revoked,
    });
  }

  return {
    matchedCount: liveAssignments.length,
    invitationsWithdrawn,
    seatsRevoked,
    alreadyEnded,
    outcomes,
  };
}

function buildPlannedCoManagedSeatEffect(
  context: EntraTransitionEffectPlanContext,
  liveAssignments?: readonly LiveCoManagedSeatAssignmentForContact[]
): EntraPlannedTransitionEffect {
  const sourceClientId = context.sourceClientId!.trim();
  const sourceContactNameId = context.sourceContactNameId!.trim();
  return {
    effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    phase: 'block',
    dedupeKey: buildEntraCoManagedSeatEffectDedupeKey(context),
    payload: {
      transitionKind: context.transitionKind,
      sourceClientId,
      sourceContactNameId,
      sourceDeactivated: Boolean(context.sourceDeactivated),
      ...(context.reason ? { reason: context.reason } : {}),
      ...(liveAssignments && liveAssignments.length > 0
        ? {
            plannedAssignments: liveAssignments.map((assignment) => ({
              assignmentId: assignment.assignmentId,
              arrangementId: assignment.arrangementId,
              state: assignment.state,
            })),
          }
        : {}),
    },
  };
}

/**
 * Creates the Entra transition effect handler for co-managed seat and
 * invitation reconciliation. Supports dependency injection for unit testing.
 */
export function createEntraCoManagedSeatTransitionEffectHandler(
  deps?: EntraCoManagedSeatTransitionEffectDeps
): EntraTransitionEffectHandler {
  const findLiveAssignments =
    deps?.findLiveAssignments ?? findLiveCoManagedSeatAssignmentsForSourceContact;

  return {
    effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,

    plan(context: EntraTransitionEffectPlanContext): readonly EntraPlannedTransitionEffect[] {
      if (!doesEntraTransitionEndCoManagedAuthority(context)) {
        return [];
      }
      return [buildPlannedCoManagedSeatEffect(context)];
    },

    async planInTrx(
      trx: Knex.Transaction,
      context: EntraTransitionEffectPlanContext
    ): Promise<readonly EntraPlannedTransitionEffect[]> {
      if (!doesEntraTransitionEndCoManagedAuthority(context)) {
        return [];
      }
      const liveAssignments = await findLiveAssignments(trx, {
        tenantId: context.tenantId,
        sourceClientId: context.sourceClientId!.trim(),
        sourceContactNameId: context.sourceContactNameId!.trim(),
      });
      if (liveAssignments.length === 0) {
        return [];
      }
      return [buildPlannedCoManagedSeatEffect(context, liveAssignments)];
    },

    async execute(
      effect: EntraPersistedTransitionEffect,
      context: EntraTransitionEffectExecuteContext
    ): Promise<void> {
      const payload = effect.payload ?? {};
      const sourceClientId =
        (typeof effect.sourceClientId === 'string' && effect.sourceClientId.trim()) ||
        (typeof payload.sourceClientId === 'string' && payload.sourceClientId.trim()) ||
        '';
      const sourceContactNameId =
        (typeof effect.sourceContactNameId === 'string' && effect.sourceContactNameId.trim()) ||
        (typeof payload.sourceContactNameId === 'string' && payload.sourceContactNameId.trim()) ||
        '';

      if (!sourceClientId || !sourceContactNameId) {
        throw new Error(
          `Entra co-managed seat effect "${effect.effectId}" is missing required sourceClientId or sourceContactNameId.`
        );
      }

      // Defensive guard: never revoke on non-authority-ending transition kinds
      // (F039) or retained exclusions.
      if (
        effect.transitionKind !== 'transfer' &&
        effect.transitionKind !== 'departure' &&
        effect.transitionKind !== 'exclusion'
      ) {
        return;
      }
      if (effect.transitionKind !== 'transfer' && payload.sourceDeactivated === false) {
        return;
      }

      await reconcileCoManagedSeatsForSourceContactWithDb(
        context.knex,
        {
          tenantId: context.tenantId,
          sourceClientId,
          sourceContactNameId,
        },
        deps
      );
    },
  };
}

export const entraCoManagedSeatTransitionEffectHandler: EntraTransitionEffectHandler =
  createEntraCoManagedSeatTransitionEffectHandler();
