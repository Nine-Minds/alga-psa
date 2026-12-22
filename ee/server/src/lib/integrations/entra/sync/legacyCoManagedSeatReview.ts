import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import { normalizeJsonbObject } from './transitionCommitGuards';

/**
 * Effect/review type identifier surfaced in `listIncompleteEntraTransitionReconciliations`
 * when a live legacy co-managed seat assignment (`contact_id IS NULL`) may belong to an
 * Entra-affected identity and requires manual operator reconciliation (Slice S12 — F038 / T016).
 */
export const ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE =
  'legacy_co_managed_seat_manual_review' as const;

export const ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_TRIGGERS = [
  'departure',
  'transfer',
  'exclusion',
  'overlap',
  'join',
  'return',
] as const;

export type EntraLegacyCoManagedSeatReviewTriggerKind =
  (typeof ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_TRIGGERS)[number];

export type EntraLegacyCoManagedSeatMatchedSignal =
  | 'user_email'
  | 'invitation_email'
  | 'user_and_invitation_email';

export type EntraLegacyCoManagedSeatReviewStatus = 'open' | 'resolved' | 'dismissed';

export interface SuspectLegacyCoManagedSeatAssignment {
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly clientId: string;
  readonly state: 'invited' | 'active';
  readonly userId: string | null;
  readonly invitationId: string | null;
  readonly matchedEmail: string;
  readonly matchedSignal: EntraLegacyCoManagedSeatMatchedSignal;
  readonly userEmail: string | null;
  readonly invitationEmail: string | null;
}

export interface EntraLegacyCoManagedSeatReviewRecord {
  readonly reviewId: string;
  readonly tenantId: string;
  readonly managedTenantId: string | null;
  readonly clientId: string;
  readonly clientName: string | null;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly assignmentState: 'invited' | 'active';
  readonly userId: string | null;
  readonly invitationId: string | null;
  readonly triggerKind: EntraLegacyCoManagedSeatReviewTriggerKind;
  readonly transitionId: string | null;
  readonly linkId: string | null;
  readonly sourceClientId: string | null;
  readonly sourceClientName: string | null;
  readonly sourceContactNameId: string | null;
  readonly destinationClientId: string | null;
  readonly destinationClientName: string | null;
  readonly destinationContactNameId: string | null;
  readonly matchedEmail: string;
  readonly matchedSignal: EntraLegacyCoManagedSeatMatchedSignal;
  readonly entraDisplayName: string | null;
  readonly entraEmail: string | null;
  readonly entraUserPrincipalName: string | null;
  readonly snapshotId: string | null;
  readonly snapshotRevision: string | null;
  readonly syncRunId: string | null;
  readonly status: EntraLegacyCoManagedSeatReviewStatus;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EntraLegacyCoManagedSeatReviewConsequence {
  readonly action: 'manual_review_legacy_seat';
  readonly assignmentId: string;
  readonly arrangementId: string;
  readonly clientId: string;
  readonly currentState: 'invited' | 'active';
  readonly triggerKind: EntraLegacyCoManagedSeatReviewTriggerKind;
  readonly matchedEmail: string;
  readonly matchedSignal: EntraLegacyCoManagedSeatMatchedSignal;
  readonly entraObjectId: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly userPrincipalName: string | null;
}

export interface EntraLegacyCoManagedSeatReviewSummary {
  readonly count: number;
  readonly items: EntraLegacyCoManagedSeatReviewConsequence[];
}

export interface RecordSuspectLegacyCoManagedSeatReviewsInput {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly triggerKind: EntraLegacyCoManagedSeatReviewTriggerKind;
  readonly clientIds: readonly string[];
  readonly candidateEmails: readonly string[];
  readonly transitionId?: string | null;
  readonly linkId?: string | null;
  readonly sourceClientId?: string | null;
  readonly sourceContactNameId?: string | null;
  readonly destinationClientId?: string | null;
  readonly destinationContactNameId?: string | null;
  readonly entraDisplayName?: string | null;
  readonly entraEmail?: string | null;
  readonly entraUserPrincipalName?: string | null;
  readonly snapshotId?: string | null;
  readonly snapshotRevision?: string | null;
  readonly syncRunId?: string | null;
  readonly reason?: string | null;
  readonly competingClientIds?: readonly string[];
  readonly dryRun?: boolean;
}

export interface RecordSuspectLegacyCoManagedSeatReviewsResult {
  readonly matchedAssignments: SuspectLegacyCoManagedSeatAssignment[];
  readonly recordedCount: number;
  readonly insertedCount: number;
  readonly updatedCount: number;
  readonly reviewIds: string[];
}

export interface LegacyCoManagedSeatPreviewCandidate {
  readonly triggerKind: EntraLegacyCoManagedSeatReviewTriggerKind;
  readonly entraObjectId: string;
  readonly displayName?: string | null;
  readonly email?: string | null;
  readonly userPrincipalName?: string | null;
  readonly clientIds: readonly string[];
  readonly contactNameIds?: readonly string[];
}

export interface ListLegacyCoManagedSeatReviewsInput {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly clientId?: string | null;
  readonly entraTenantId?: string | null;
  readonly entraObjectId?: string | null;
  readonly transitionId?: string | null;
  readonly statuses?: readonly EntraLegacyCoManagedSeatReviewStatus[];
  readonly limit?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeOptionalUuid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

/**
 * Normalizes an email or UPN value for read-only heuristic comparison against
 * legacy co-managed seat assignments (`contact_id IS NULL`).
 */
export function normalizeLegacySeatEmail(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Collects distinct, deterministically sorted normalized email signals from an
 * Entra identity (`email`, `userPrincipalName`) and any linked/source local
 * `contacts` email/UPN values. Used STRICTLY as a manual-review trigger — NEVER
 * as revocation, withdrawal, deactivation, or `contact_id` backfill authority.
 */
export function collectNormalizedIdentityEmails(params: {
  email?: string | null;
  userPrincipalName?: string | null;
  contactEmails?: readonly (string | null | undefined)[];
}): string[] {
  const unique = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const normalized = normalizeLegacySeatEmail(raw);
    if (normalized) {
      unique.add(normalized);
    }
  };
  add(params.email);
  add(params.userPrincipalName);
  for (const contactEmail of params.contactEmails ?? []) {
    add(contactEmail);
  }
  return Array.from(unique).sort(compareCanonical);
}

export function createEmptyEntraLegacyCoManagedSeatReviewSummary(): EntraLegacyCoManagedSeatReviewSummary {
  return {
    count: 0,
    items: [],
  };
}

export function summarizeEntraLegacyCoManagedSeatReviewConsequences(
  items: readonly EntraLegacyCoManagedSeatReviewConsequence[]
): EntraLegacyCoManagedSeatReviewSummary {
  return {
    count: items.length,
    items: [...items],
  };
}

function mapSuspectLegacyAssignmentRows(
  rows: unknown,
  allowedClientIds: ReadonlySet<string>,
  normalizedEmailSet: ReadonlySet<string>
): SuspectLegacyCoManagedSeatAssignment[] {
  if (!Array.isArray(rows) || allowedClientIds.size === 0 || normalizedEmailSet.size === 0) {
    return [];
  }

  const matched: SuspectLegacyCoManagedSeatAssignment[] = [];
  const seenAssignmentIds = new Set<string>();

  for (const rawRow of rows) {
    if (!rawRow || typeof rawRow !== 'object') {
      continue;
    }
    const row = rawRow as Record<string, unknown>;
    const assignmentId = row.assignment_id ? String(row.assignment_id).trim() : '';
    const arrangementId = row.arrangement_id ? String(row.arrangement_id).trim() : '';
    const clientId = row.client_id ? String(row.client_id).trim() : '';
    const state = row.state;

    if (!assignmentId || !arrangementId || !clientId) {
      continue;
    }
    if (seenAssignmentIds.has(assignmentId)) {
      continue;
    }
    if (!allowedClientIds.has(clientId)) {
      continue;
    }
    // Defensive guard: only live legacy assignments (`contact_id IS NULL`, `state <> 'revoked'`).
    if (row.contact_id !== undefined && row.contact_id !== null) {
      continue;
    }
    if (state !== 'invited' && state !== 'active') {
      continue;
    }

    const userId = row.user_id ? String(row.user_id).trim() || null : null;
    const invitationId = row.invitation_id ? String(row.invitation_id).trim() || null : null;

    const userEmail = userId ? normalizeLegacySeatEmail(row.user_email as string | null) : null;
    const rawInvEmail = invitationId
      ? normalizeLegacySeatEmail(row.invitation_email as string | null)
      : null;
    const rawInvEmailNorm = invitationId
      ? normalizeLegacySeatEmail(row.invitation_email_normalized as string | null)
      : null;

    const userMatched = userEmail !== null && normalizedEmailSet.has(userEmail);
    const invEmailMatched = rawInvEmail !== null && normalizedEmailSet.has(rawInvEmail);
    const invNormMatched = rawInvEmailNorm !== null && normalizedEmailSet.has(rawInvEmailNorm);
    const invitationMatched = invEmailMatched || invNormMatched;

    if (!userMatched && !invitationMatched) {
      continue;
    }

    const matchedSignal: EntraLegacyCoManagedSeatMatchedSignal =
      userMatched && invitationMatched
        ? 'user_and_invitation_email'
        : userMatched
          ? 'user_email'
          : 'invitation_email';

    const invitationEmail = rawInvEmail ?? rawInvEmailNorm;
    const matchedEmail = userMatched
      ? userEmail!
      : invEmailMatched
        ? rawInvEmail!
        : rawInvEmailNorm!;

    seenAssignmentIds.add(assignmentId);
    matched.push({
      assignmentId,
      arrangementId,
      clientId,
      state,
      userId,
      invitationId,
      matchedEmail,
      matchedSignal,
      userEmail,
      invitationEmail,
    });
  }

  matched.sort((a, b) => {
    const clientDiff = compareCanonical(a.clientId, b.clientId);
    return clientDiff !== 0 ? clientDiff : compareCanonical(a.assignmentId, b.assignmentId);
  });

  return matched;
}

/**
 * Strictly read-only, Citus-safe lookup of live (`state <> 'revoked'`) legacy
 * co-managed seat assignments (`contact_id IS NULL`) on live arrangements
 * (`co_managed_seat_arrangements.state <> 'ended'`) whose associated `users.email`
 * or `user_invitations.email` / `email_normalized` matches one of `candidateEmails`.
 *
 * Lock-order invariant: plain `SELECT` (`ACCESS SHARE` only) — NEVER acquires
 * `FOR UPDATE` or `FOR SHARE` row locks.
 *
 * Authority invariant (F038): heuristic email match is a manual-review trigger
 * ONLY. Callers MUST NEVER revoke, withdraw, deactivate, or backfill `contact_id`
 * from these results.
 */
export async function findSuspectLegacyCoManagedSeatAssignments(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    clientIds: readonly string[];
    candidateEmails: readonly string[];
  }
): Promise<SuspectLegacyCoManagedSeatAssignment[]> {
  const uniqueClientIds = Array.from(
    new Set(
      params.clientIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  ).sort(compareCanonical);

  const normalizedEmails = Array.from(
    new Set(
      params.candidateEmails
        .map((email) => normalizeLegacySeatEmail(email))
        .filter((email): email is string => email !== null)
    )
  ).sort(compareCanonical);

  if (uniqueClientIds.length === 0 || normalizedEmails.length === 0) {
    return [];
  }

  const db = tenantDb(conn, params.tenantId);
  const query = db
    .table('co_managed_seat_assignments as a')
    .whereNull('a.contact_id')
    .whereNot('a.state', 'revoked')
    .whereNot('r.state', 'ended')
    .whereIn('r.client_id', uniqueClientIds)
    .select({
      assignment_id: 'a.assignment_id',
      arrangement_id: 'a.arrangement_id',
      client_id: 'r.client_id',
      contact_id: 'a.contact_id',
      state: 'a.state',
      user_id: 'a.user_id',
      invitation_id: 'a.invitation_id',
      user_email: 'u.email',
      invitation_email: 'inv.email',
      invitation_email_normalized: 'inv.email_normalized',
    });

  db.tenantJoin(
    query,
    'co_managed_seat_arrangements as r',
    'r.arrangement_id',
    'a.arrangement_id',
    { rootTenantColumn: 'a.tenant' }
  );
  db.tenantJoin(query, 'users as u', 'u.user_id', 'a.user_id', {
    type: 'left',
    rootTenantColumn: 'a.tenant',
  });
  db.tenantJoin(query, 'user_invitations as inv', 'inv.invitation_id', 'a.invitation_id', {
    type: 'left',
    rootTenantColumn: 'a.tenant',
  });

  if (typeof query.andWhere === 'function') {
    const placeholders = normalizedEmails.map(() => '?').join(', ');
    query.andWhere((qb) => {
      if (typeof qb.whereRaw === 'function') {
        qb.whereRaw(`LOWER(BTRIM(u.email)) IN (${placeholders})`, normalizedEmails)
          .orWhereRaw(`LOWER(BTRIM(inv.email)) IN (${placeholders})`, normalizedEmails)
          .orWhereRaw(`LOWER(BTRIM(inv.email_normalized)) IN (${placeholders})`, normalizedEmails);
      }
    });
  }

  if (typeof query.orderBy === 'function') {
    query.orderBy('a.assignment_id', 'asc');
  }

  const rows = await query;
  return mapSuspectLegacyAssignmentRows(
    rows,
    new Set(uniqueClientIds),
    new Set(normalizedEmails)
  );
}

/**
 * Detects live legacy co-managed seat assignments (`contact_id IS NULL`) matching
 * the affected Entra identity's normalized emails and atomically persists /
 * deduplicates open manual-review records in `entra_legacy_co_managed_seat_reviews`.
 *
 * - Strictly ZERO writes when `dryRun: true` or when no suspect legacy seat exists.
 * - Never revokes seats, withdraws invitations, deactivates users, or backfills `contact_id`.
 * - Deduplicates per `(tenant, client_id, entra_tenant_id, entra_object_id, assignment_id)`
 *   while `status = 'open'` using a Citus-safe literal `new Date()` timestamp.
 */
export async function recordSuspectLegacyCoManagedSeatReviewsInTrx(
  conn: Knex | Knex.Transaction,
  input: RecordSuspectLegacyCoManagedSeatReviewsInput
): Promise<RecordSuspectLegacyCoManagedSeatReviewsResult> {
  const normalizedEntraTenantId = normalizeEntraId(input.entraTenantId);
  const normalizedEntraObjectId = normalizeEntraId(input.entraObjectId);
  if (!normalizedEntraTenantId || !normalizedEntraObjectId) {
    return {
      matchedAssignments: [],
      recordedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      reviewIds: [],
    };
  }

  const matchedAssignments = await findSuspectLegacyCoManagedSeatAssignments(conn, {
    tenantId: input.tenantId,
    clientIds: input.clientIds,
    candidateEmails: input.candidateEmails,
  });

  if (matchedAssignments.length === 0 || input.dryRun) {
    return {
      matchedAssignments,
      recordedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      reviewIds: [],
    };
  }

  // Validate tenant context through facade before executing parameterized Citus-safe upsert.
  tenantDb(conn, input.tenantId);

  // Bind a literal Date rather than NOW() for Citus compatibility in ON CONFLICT DO UPDATE.
  const now = new Date();
  const managedTenantId = normalizeOptionalUuid(input.managedTenantId);
  const transitionId = normalizeOptionalUuid(input.transitionId);
  const linkId = normalizeOptionalUuid(input.linkId);
  const sourceClientId = normalizeOptionalUuid(input.sourceClientId);
  const sourceContactNameId = normalizeOptionalUuid(input.sourceContactNameId);
  const destinationClientId = normalizeOptionalUuid(input.destinationClientId);
  const destinationContactNameId = normalizeOptionalUuid(input.destinationContactNameId);
  const persistedSyncRunId = normalizeOptionalUuid(input.syncRunId);
  const rawSyncRunId = normalizeOptionalText(input.syncRunId);
  const entraDisplayName = normalizeOptionalText(input.entraDisplayName);
  const entraEmail = normalizeOptionalText(input.entraEmail);
  const entraUserPrincipalName = normalizeOptionalText(input.entraUserPrincipalName);
  const snapshotId = normalizeOptionalText(input.snapshotId);
  const snapshotRevision = normalizeOptionalText(input.snapshotRevision);
  const competingClientIds = Array.from(
    new Set(
      (input.competingClientIds ?? [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  ).sort(compareCanonical);

  let insertedCount = 0;
  let updatedCount = 0;
  const reviewIds: string[] = [];

  for (const assignment of matchedAssignments) {
    const reviewId = randomUUID();
    const payload: Record<string, unknown> = {
      manualReviewRequired: true,
      reason: input.reason ?? `legacy_seat_unlinked_${input.triggerKind}`,
      triggerKind: input.triggerKind,
      clientId: assignment.clientId,
      assignmentId: assignment.assignmentId,
      arrangementId: assignment.arrangementId,
      assignmentState: assignment.state,
      userId: assignment.userId,
      invitationId: assignment.invitationId,
      matchedEmail: assignment.matchedEmail,
      matchedSignal: assignment.matchedSignal,
      ...(assignment.userEmail ? { legacyUserEmail: assignment.userEmail } : {}),
      ...(assignment.invitationEmail ? { legacyInvitationEmail: assignment.invitationEmail } : {}),
      ...(entraDisplayName ? { displayName: entraDisplayName } : {}),
      ...(entraEmail ? { email: entraEmail } : {}),
      ...(entraUserPrincipalName ? { userPrincipalName: entraUserPrincipalName } : {}),
      ...(competingClientIds.length > 0 ? { competingClientIds } : {}),
      ...(rawSyncRunId && !persistedSyncRunId ? { rawSyncRunId } : {}),
    };

    const upsertResult = await conn.raw(
      `
        INSERT INTO entra_legacy_co_managed_seat_reviews (
          tenant,
          review_id,
          managed_tenant_id,
          client_id,
          entra_tenant_id,
          entra_object_id,
          assignment_id,
          arrangement_id,
          assignment_state,
          user_id,
          invitation_id,
          trigger_kind,
          transition_id,
          link_id,
          source_client_id,
          source_contact_name_id,
          destination_client_id,
          destination_contact_name_id,
          matched_email,
          matched_signal,
          entra_display_name,
          entra_email,
          entra_user_principal_name,
          snapshot_id,
          snapshot_revision,
          sync_run_id,
          status,
          payload,
          created_at,
          updated_at
        )
        VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, 'open', ?::jsonb, ?, ?
        )
        ON CONFLICT (tenant, client_id, entra_tenant_id, entra_object_id, assignment_id)
        WHERE status = 'open'
        DO UPDATE SET
          managed_tenant_id = COALESCE(EXCLUDED.managed_tenant_id, entra_legacy_co_managed_seat_reviews.managed_tenant_id),
          arrangement_id = EXCLUDED.arrangement_id,
          assignment_state = EXCLUDED.assignment_state,
          user_id = EXCLUDED.user_id,
          invitation_id = EXCLUDED.invitation_id,
          trigger_kind = EXCLUDED.trigger_kind,
          transition_id = COALESCE(EXCLUDED.transition_id, entra_legacy_co_managed_seat_reviews.transition_id),
          link_id = COALESCE(EXCLUDED.link_id, entra_legacy_co_managed_seat_reviews.link_id),
          source_client_id = COALESCE(EXCLUDED.source_client_id, entra_legacy_co_managed_seat_reviews.source_client_id),
          source_contact_name_id = COALESCE(EXCLUDED.source_contact_name_id, entra_legacy_co_managed_seat_reviews.source_contact_name_id),
          destination_client_id = COALESCE(EXCLUDED.destination_client_id, entra_legacy_co_managed_seat_reviews.destination_client_id),
          destination_contact_name_id = COALESCE(EXCLUDED.destination_contact_name_id, entra_legacy_co_managed_seat_reviews.destination_contact_name_id),
          matched_email = EXCLUDED.matched_email,
          matched_signal = EXCLUDED.matched_signal,
          entra_display_name = COALESCE(EXCLUDED.entra_display_name, entra_legacy_co_managed_seat_reviews.entra_display_name),
          entra_email = COALESCE(EXCLUDED.entra_email, entra_legacy_co_managed_seat_reviews.entra_email),
          entra_user_principal_name = COALESCE(EXCLUDED.entra_user_principal_name, entra_legacy_co_managed_seat_reviews.entra_user_principal_name),
          snapshot_id = COALESCE(EXCLUDED.snapshot_id, entra_legacy_co_managed_seat_reviews.snapshot_id),
          snapshot_revision = COALESCE(EXCLUDED.snapshot_revision, entra_legacy_co_managed_seat_reviews.snapshot_revision),
          sync_run_id = COALESCE(EXCLUDED.sync_run_id, entra_legacy_co_managed_seat_reviews.sync_run_id),
          payload = EXCLUDED.payload,
          updated_at = EXCLUDED.updated_at
        RETURNING review_id, (xmax = 0) AS inserted
      `,
      [
        input.tenantId,
        reviewId,
        managedTenantId,
        assignment.clientId,
        normalizedEntraTenantId,
        normalizedEntraObjectId,
        assignment.assignmentId,
        assignment.arrangementId,
        assignment.state,
        assignment.userId,
        assignment.invitationId,
        input.triggerKind,
        transitionId,
        linkId,
        sourceClientId,
        sourceContactNameId,
        destinationClientId,
        destinationContactNameId,
        assignment.matchedEmail,
        assignment.matchedSignal,
        entraDisplayName,
        entraEmail,
        entraUserPrincipalName,
        snapshotId,
        snapshotRevision,
        persistedSyncRunId,
        JSON.stringify(payload),
        now,
        now,
      ]
    );

    const row = (
      upsertResult as { rows?: Array<{ review_id?: string; inserted?: boolean }> }
    )?.rows?.[0];
    const resolvedReviewId = row?.review_id ? String(row.review_id) : reviewId;
    const inserted =
      typeof row?.inserted === 'boolean' ? row.inserted : resolvedReviewId === reviewId;

    if (inserted) {
      insertedCount += 1;
    } else {
      updatedCount += 1;
    }
    reviewIds.push(resolvedReviewId);
  }

  return {
    matchedAssignments,
    recordedCount: reviewIds.length,
    insertedCount,
    updatedCount,
    reviewIds,
  };
}

export async function recordSuspectLegacyCoManagedSeatReviews(
  input: RecordSuspectLegacyCoManagedSeatReviewsInput
): Promise<RecordSuspectLegacyCoManagedSeatReviewsResult> {
  if (input.dryRun) {
    return {
      matchedAssignments: [],
      recordedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      reviewIds: [],
    };
  }
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return recordSuspectLegacyCoManagedSeatReviewsInTrx(knex, input);
  });
}

/**
 * Strictly read-only batch preview of legacy co-managed seat manual-review
 * consequences for `dryRun: true`. Never writes to any table.
 */
export async function previewSuspectLegacyCoManagedSeatReviewsWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    candidates: readonly LegacyCoManagedSeatPreviewCandidate[];
  }
): Promise<EntraLegacyCoManagedSeatReviewSummary> {
  if (params.candidates.length === 0) {
    return createEmptyEntraLegacyCoManagedSeatReviewSummary();
  }

  const allContactIds = Array.from(
    new Set(
      params.candidates
        .flatMap((c) => c.contactNameIds ?? [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  ).sort(compareCanonical);

  const contactEmailsById = new Map<string, string[]>();
  if (allContactIds.length > 0) {
    const db = tenantDb(knex, params.tenantId);
    const contactRows = (await db
      .table('contacts')
      .whereIn('contact_name_id', allContactIds)
      .select(['contact_name_id', 'email', 'entra_user_principal_name'])) as Array<{
      contact_name_id?: unknown;
      email?: unknown;
      entra_user_principal_name?: unknown;
    }>;

    for (const row of Array.isArray(contactRows) ? contactRows : []) {
      const contactId = row?.contact_name_id ? String(row.contact_name_id).trim() : '';
      if (!contactId) continue;
      const emails = collectNormalizedIdentityEmails({
        email: typeof row.email === 'string' ? row.email : null,
        userPrincipalName:
          typeof row.entra_user_principal_name === 'string'
            ? row.entra_user_principal_name
            : null,
      });
      if (emails.length > 0) {
        contactEmailsById.set(contactId, emails);
      }
    }
  }

  const allClientIds = new Set<string>();
  const allCandidateEmails = new Set<string>();
  const preparedCandidates: Array<{
    candidate: LegacyCoManagedSeatPreviewCandidate;
    clientIdSet: Set<string>;
    emailSet: Set<string>;
  }> = [];

  for (const candidate of params.candidates) {
    const clientIds = candidate.clientIds
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter((id) => id.length > 0);
    if (clientIds.length === 0) {
      continue;
    }
    const contactEmails = (candidate.contactNameIds ?? []).flatMap(
      (id) => contactEmailsById.get(id.trim()) ?? []
    );
    const emails = collectNormalizedIdentityEmails({
      email: candidate.email,
      userPrincipalName: candidate.userPrincipalName,
      contactEmails,
    });
    if (emails.length === 0) {
      continue;
    }
    for (const clientId of clientIds) allClientIds.add(clientId);
    for (const email of emails) allCandidateEmails.add(email);
    preparedCandidates.push({
      candidate,
      clientIdSet: new Set(clientIds),
      emailSet: new Set(emails),
    });
  }

  if (allClientIds.size === 0 || allCandidateEmails.size === 0) {
    return createEmptyEntraLegacyCoManagedSeatReviewSummary();
  }

  const suspectAssignments = await findSuspectLegacyCoManagedSeatAssignments(knex, {
    tenantId: params.tenantId,
    clientIds: Array.from(allClientIds),
    candidateEmails: Array.from(allCandidateEmails),
  });

  if (suspectAssignments.length === 0) {
    return createEmptyEntraLegacyCoManagedSeatReviewSummary();
  }

  const consequences: EntraLegacyCoManagedSeatReviewConsequence[] = [];
  const seenKeys = new Set<string>();

  for (const { candidate, clientIdSet, emailSet } of preparedCandidates) {
    const objectKey =
      normalizeEntraId(candidate.entraObjectId) ?? candidate.entraObjectId.trim().toLowerCase();
    for (const assignment of suspectAssignments) {
      if (!clientIdSet.has(assignment.clientId)) {
        continue;
      }
      const userMatched = assignment.userEmail !== null && emailSet.has(assignment.userEmail);
      const invMatched =
        assignment.invitationEmail !== null && emailSet.has(assignment.invitationEmail);
      if (!userMatched && !invMatched && !emailSet.has(assignment.matchedEmail)) {
        continue;
      }
      const dedupeKey = `${candidate.triggerKind}|${objectKey}|${assignment.clientId}|${assignment.assignmentId}`;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);

      const matchedSignal: EntraLegacyCoManagedSeatMatchedSignal =
        userMatched && invMatched
          ? 'user_and_invitation_email'
          : userMatched
            ? 'user_email'
            : invMatched
              ? 'invitation_email'
              : assignment.matchedSignal;
      const matchedEmail = userMatched
        ? assignment.userEmail!
        : invMatched
          ? assignment.invitationEmail!
          : assignment.matchedEmail;

      consequences.push({
        action: 'manual_review_legacy_seat',
        assignmentId: assignment.assignmentId,
        arrangementId: assignment.arrangementId,
        clientId: assignment.clientId,
        currentState: assignment.state,
        triggerKind: candidate.triggerKind,
        matchedEmail,
        matchedSignal,
        entraObjectId: candidate.entraObjectId,
        displayName: candidate.displayName ?? null,
        email: candidate.email ?? null,
        userPrincipalName: candidate.userPrincipalName ?? null,
      });
    }
  }

  return summarizeEntraLegacyCoManagedSeatReviewConsequences(consequences);
}

/**
 * Tenant-scoped dry-run preview helper for `executeEntraSync({ dryRun: true })`.
 * Short-circuits before opening a DB connection when `candidates` is empty.
 */
export async function previewSuspectLegacyCoManagedSeatReviewsForCandidates(
  tenantId: string,
  candidates: readonly LegacyCoManagedSeatPreviewCandidate[]
): Promise<EntraLegacyCoManagedSeatReviewSummary> {
  if (candidates.length === 0) {
    return createEmptyEntraLegacyCoManagedSeatReviewSummary();
  }
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return previewSuspectLegacyCoManagedSeatReviewsWithDb(knex, {
      tenantId,
      candidates,
    });
  });
}

const DEFAULT_LEGACY_REVIEW_STATUSES: readonly EntraLegacyCoManagedSeatReviewStatus[] = ['open'];

/**
 * Reads persisted legacy co-managed seat manual-review records scoped strictly
 * by `tenant`, joining readable client display names via `db.tenantJoin` so S15
 * never needs to display raw UUIDs.
 */
export async function listLegacyCoManagedSeatReviewsWithDb(
  knex: Knex,
  input: ListLegacyCoManagedSeatReviewsInput
): Promise<EntraLegacyCoManagedSeatReviewRecord[]> {
  const db = tenantDb(knex, input.tenantId);
  const statuses =
    input.statuses && input.statuses.length > 0
      ? [...input.statuses]
      : [...DEFAULT_LEGACY_REVIEW_STATUSES];
  const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));

  const managedTenantId = normalizeOptionalText(input.managedTenantId);
  const requestedEntraTenantId = normalizeEntraId(input.entraTenantId);
  const requestedEntraObjectId = normalizeEntraId(input.entraObjectId);
  const scopedTransitionId = normalizeOptionalText(input.transitionId);

  let effectiveEntraTenantId = requestedEntraTenantId;
  if (managedTenantId) {
    const managedRow = (await db
      .table('entra_managed_tenants')
      .where({ managed_tenant_id: managedTenantId })
      .first(['entra_tenant_id'])) as { entra_tenant_id?: unknown } | undefined;
    if (!managedRow?.entra_tenant_id) {
      return [];
    }
    const resolvedEntraTenantId = normalizeEntraId(String(managedRow.entra_tenant_id));
    if (
      requestedEntraTenantId &&
      resolvedEntraTenantId &&
      requestedEntraTenantId !== resolvedEntraTenantId
    ) {
      return [];
    }
    effectiveEntraTenantId = resolvedEntraTenantId;
  }

  const query = db
    .table('entra_legacy_co_managed_seat_reviews as r')
    .whereIn('r.status', statuses)
    .select({
      review_id: 'r.review_id',
      tenant: 'r.tenant',
      managed_tenant_id: 'r.managed_tenant_id',
      client_id: 'r.client_id',
      client_name: 'lc.client_name',
      entra_tenant_id: 'r.entra_tenant_id',
      entra_object_id: 'r.entra_object_id',
      assignment_id: 'r.assignment_id',
      arrangement_id: 'r.arrangement_id',
      assignment_state: 'r.assignment_state',
      user_id: 'r.user_id',
      invitation_id: 'r.invitation_id',
      trigger_kind: 'r.trigger_kind',
      transition_id: 'r.transition_id',
      link_id: 'r.link_id',
      source_client_id: 'r.source_client_id',
      source_client_name: 'sc.client_name',
      source_contact_name_id: 'r.source_contact_name_id',
      destination_client_id: 'r.destination_client_id',
      destination_client_name: 'dc.client_name',
      destination_contact_name_id: 'r.destination_contact_name_id',
      matched_email: 'r.matched_email',
      matched_signal: 'r.matched_signal',
      entra_display_name: 'r.entra_display_name',
      entra_email: 'r.entra_email',
      entra_user_principal_name: 'r.entra_user_principal_name',
      snapshot_id: 'r.snapshot_id',
      snapshot_revision: 'r.snapshot_revision',
      sync_run_id: 'r.sync_run_id',
      status: 'r.status',
      payload: 'r.payload',
      created_at: 'r.created_at',
      updated_at: 'r.updated_at',
    });

  db.tenantJoin(query, 'clients as lc', 'lc.client_id', 'r.client_id', {
    type: 'left',
    rootTenantColumn: 'r.tenant',
  });
  db.tenantJoin(query, 'clients as sc', 'sc.client_id', 'r.source_client_id', {
    type: 'left',
    rootTenantColumn: 'r.tenant',
  });
  db.tenantJoin(query, 'clients as dc', 'dc.client_id', 'r.destination_client_id', {
    type: 'left',
    rootTenantColumn: 'r.tenant',
  });

  if (managedTenantId) {
    query.andWhere('r.managed_tenant_id', managedTenantId);
  }
  if (input.clientId) {
    const clientId = input.clientId.trim();
    if (clientId) {
      query.andWhere((qb) => {
        qb.where('r.client_id', clientId)
          .orWhere('r.source_client_id', clientId)
          .orWhere('r.destination_client_id', clientId);
      });
    }
  }
  if (effectiveEntraTenantId) {
    query.andWhere('r.entra_tenant_id', effectiveEntraTenantId);
  }
  if (requestedEntraObjectId) {
    query.andWhere('r.entra_object_id', requestedEntraObjectId);
  }
  if (scopedTransitionId) {
    query.andWhere('r.transition_id', scopedTransitionId);
  }
  if (typeof query.orderBy === 'function') {
    query.orderBy('r.updated_at', 'desc').orderBy('r.review_id', 'asc');
  }
  if (typeof query.limit === 'function') {
    query.limit(limit);
  }

  const rawRows = (await query) as Array<Record<string, unknown>>;
  const rows = Array.isArray(rawRows) ? rawRows : [];

  return rows
    .filter((row) => Boolean(row?.review_id))
    .map((row) => ({
      reviewId: String(row.review_id),
      tenantId: row.tenant ? String(row.tenant) : input.tenantId,
      managedTenantId: row.managed_tenant_id ? String(row.managed_tenant_id) : null,
      clientId: String(row.client_id),
      clientName: row.client_name ? String(row.client_name) : null,
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
      assignmentId: String(row.assignment_id),
      arrangementId: String(row.arrangement_id),
      assignmentState: row.assignment_state === 'active' ? 'active' : 'invited',
      userId: row.user_id ? String(row.user_id) : null,
      invitationId: row.invitation_id ? String(row.invitation_id) : null,
      triggerKind: String(row.trigger_kind) as EntraLegacyCoManagedSeatReviewTriggerKind,
      transitionId: row.transition_id ? String(row.transition_id) : null,
      linkId: row.link_id ? String(row.link_id) : null,
      sourceClientId: row.source_client_id ? String(row.source_client_id) : null,
      sourceClientName: row.source_client_name ? String(row.source_client_name) : null,
      sourceContactNameId: row.source_contact_name_id ? String(row.source_contact_name_id) : null,
      destinationClientId: row.destination_client_id ? String(row.destination_client_id) : null,
      destinationClientName: row.destination_client_name
        ? String(row.destination_client_name)
        : null,
      destinationContactNameId: row.destination_contact_name_id
        ? String(row.destination_contact_name_id)
        : null,
      matchedEmail: String(row.matched_email),
      matchedSignal: String(row.matched_signal) as EntraLegacyCoManagedSeatMatchedSignal,
      entraDisplayName: row.entra_display_name ? String(row.entra_display_name) : null,
      entraEmail: row.entra_email ? String(row.entra_email) : null,
      entraUserPrincipalName: row.entra_user_principal_name
        ? String(row.entra_user_principal_name)
        : null,
      snapshotId: row.snapshot_id ? String(row.snapshot_id) : null,
      snapshotRevision: row.snapshot_revision ? String(row.snapshot_revision) : null,
      syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
      status: String(row.status) as EntraLegacyCoManagedSeatReviewStatus,
      payload: normalizeJsonbObject(row.payload),
      createdAt: toIsoOrNull(row.created_at) ?? new Date().toISOString(),
      updatedAt: toIsoOrNull(row.updated_at) ?? new Date().toISOString(),
    }));
}

export async function listLegacyCoManagedSeatReviews(
  input: ListLegacyCoManagedSeatReviewsInput
): Promise<EntraLegacyCoManagedSeatReviewRecord[]> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return listLegacyCoManagedSeatReviewsWithDb(knex, input);
  });
}
