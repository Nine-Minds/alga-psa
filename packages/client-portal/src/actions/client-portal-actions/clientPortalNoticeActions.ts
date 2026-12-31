'use server';

import { hasPermission, withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { permissionError, type ActionPermissionErrorShape } from '@alga-psa/ui/lib/errorHandling';
import { isUuidShaped } from '@alga-psa/validation';
import type { Knex } from 'knex';
import { canAccessClientPortal, getClientIdFromPortalSession } from '../../lib/clientAuth';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  NOTICE_AUDIENCE_TYPES,
  normalizeNoticeInput,
  validateNoticeInput,
  type ClientPortalNoticeInput,
  type NoticeValidationError,
} from '../../lib/clientPortalNotices';
import {
  deleteNotice,
  findMissingTargetIds,
  getNoticeDetail,
  insertNotice,
  listNoticesWithAudience,
  previewAudienceClientNames,
  targetIdsForInput,
  unreadableClientTargetIds,
  updateNotice,
  type ClientReadNarrowing,
  type NoticeAudienceSelection,
  type NoticeDetail,
  type NoticeListItem,
} from '../../lib/clientPortalNoticesDb';
import {
  dismissPortalNotice,
  listPortalNotices,
  type PortalNotice,
} from '../../lib/clientPortalNoticesPortalDb';

/** Structured, non-throwing outcomes. `code` is a stable key; the UI owns the text. */
export type NoticeActionFailure =
  | { success: false; code: 'validation'; errors: NoticeValidationError[] }
  | { success: false; code: 'invalid_targets'; missingTargetIds: string[] }
  | { success: false; code: 'not_found' }
  | { success: false; code: 'invalid_audience_type' };

/**
 * The refusal returned when guard() denies a call. `ActionPermissionError` is aliased to
 * `never` repo-wide, so it would vanish from a union; the structural shape stays visible.
 * Narrow with `isActionPermissionError` from '@alga-psa/ui/lib/errorHandling'.
 */
export type NoticeActionRefusal = ActionPermissionErrorShape;

export type ListClientPortalNoticesResult = NoticeListItem[] | NoticeActionRefusal;
export type GetClientPortalNoticeResult =
  | { success: true; notice: NoticeDetail }
  | Extract<NoticeActionFailure, { code: 'not_found' }>
  | NoticeActionRefusal;
export type CreateClientPortalNoticeResult =
  | { success: true; noticeId: string }
  | NoticeActionFailure
  | NoticeActionRefusal;
export type UpdateClientPortalNoticeResult = CreateClientPortalNoticeResult;
export type DeleteClientPortalNoticeResult =
  | { success: true }
  | Extract<NoticeActionFailure, { code: 'not_found' }>
  | NoticeActionRefusal;
export type PreviewClientPortalNoticeAudienceResult =
  | string[]
  | Extract<NoticeActionFailure, { code: 'invalid_audience_type' | 'invalid_targets' }>
  | NoticeActionRefusal;

const KEYS = {
  read: 'client-portal:errors.access.settingsRead',
  update: 'client-portal:errors.access.settingsUpdate',
  mspOnly: 'client-portal:errors.access.mspOnly',
} as const;

/**
 * MSP-only, then permission. Returns a permissionError to hand back, or null to proceed.
 * The user-type check runs first so client portal users never reach the permission check.
 */
async function guard(
  user: { user_type?: string },
  knex: Knex,
  action: 'read' | 'update',
): Promise<NoticeActionRefusal | null> {
  if (user.user_type === 'client') {
    return permissionError('Permission denied: client portal notices are managed by MSP users only', KEYS.mspOnly);
  }
  if (!(await hasPermission(user as any, 'settings', action, knex))) {
    return permissionError(`Permission denied: settings:${action} required`, action === 'read' ? KEYS.read : KEYS.update);
  }
  return null;
}

/**
 * The caller's client read scope for this request. Settings permission decides whether the
 * caller may manage notices; it does not widen which clients they may see. A client outside
 * the scope is never named in a list, detail or preview, and cannot be targeted.
 */
async function clientReadNarrowing(knex: Knex, tenant: string, user: IUserWithRoles): Promise<ClientReadNarrowing> {
  const scope = await createClientScopeContext(knex, tenant, user);
  return scope.narrowing('client', 'c');
}

async function validateAndCheckTargets(
  knex: Knex | Knex.Transaction,
  tenant: string,
  rawInput: unknown,
  clients: ClientReadNarrowing,
): Promise<{ input: ClientPortalNoticeInput } | NoticeActionFailure> {
  const result = validateNoticeInput(rawInput);
  if (!result.valid) return { success: false, code: 'validation', errors: result.errors };
  const input = normalizeNoticeInput(rawInput as ClientPortalNoticeInput);
  if (input.audience_type !== 'all') {
    const ids = targetIdsForInput(input);
    // Malformed ids never reach Postgres (would throw invalid input syntax for uuid).
    const malformed = ids.filter((id) => !isUuidShaped(id));
    if (malformed.length > 0) return { success: false, code: 'invalid_targets', missingTargetIds: malformed };
    const missing = await findMissingTargetIds(
      knex, tenant, input.audience_type === 'clients' ? 'client' : 'tag', ids, clients,
    );
    if (missing.length > 0) return { success: false, code: 'invalid_targets', missingTargetIds: missing };
  }
  return { input };
}

export const listClientPortalNotices = withAuth(async (user, { tenant }): Promise<ListClientPortalNoticesResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'read');
  if (denied) return denied;
  return listNoticesWithAudience(knex, tenant, new Date(), await clientReadNarrowing(knex, tenant, user));
});

export const getClientPortalNotice = withAuth(async (user, { tenant }, noticeId: string): Promise<GetClientPortalNoticeResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'read');
  if (denied) return denied;
  if (!isUuidShaped(noticeId)) return { success: false as const, code: 'not_found' as const };
  const notice = await getNoticeDetail(knex, tenant, noticeId, new Date(), await clientReadNarrowing(knex, tenant, user));
  if (!notice) return { success: false as const, code: 'not_found' as const };
  return { success: true as const, notice };
});

export const createClientPortalNotice = withAuth(async (user, { tenant }, rawInput: ClientPortalNoticeInput): Promise<CreateClientPortalNoticeResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'update');
  if (denied) return denied;
  const clients = await clientReadNarrowing(knex, tenant, user);

  return withTransaction(knex, async (trx) => {
    const checked = await validateAndCheckTargets(trx, tenant, rawInput, clients);
    if (!('input' in checked)) return checked;
    const noticeId = await insertNotice(trx, tenant, user.user_id, checked.input);
    return { success: true as const, noticeId };
  });
});

/**
 * Open question 2 (PRD proposed answer): editing content (messages, link label/URL),
 * the audience type or the target set clears every dismissal so users see the changed
 * notice again. Schedule-, severity- and dismissible-only edits keep dismissals.
 */
export const updateClientPortalNotice = withAuth(async (user, { tenant }, noticeId: string, rawInput: ClientPortalNoticeInput): Promise<UpdateClientPortalNoticeResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'update');
  if (denied) return denied;
  if (!isUuidShaped(noticeId)) return { success: false as const, code: 'not_found' as const };
  const clients = await clientReadNarrowing(knex, tenant, user);

  return withTransaction(knex, async (trx) => {
    const checked = await validateAndCheckTargets(trx, tenant, rawInput, clients);
    if (!('input' in checked)) return checked;
    let input = checked.input;
    if (input.audience_type === 'clients') {
      // Targets the caller cannot see were never in their form; keep them instead of dropping them.
      const hidden = await unreadableClientTargetIds(trx, tenant, noticeId, clients);
      if (hidden.length > 0) {
        input = { ...input, audience_client_ids: Array.from(new Set([...(input.audience_client_ids ?? []), ...hidden])) };
      }
    }
    const found = await updateNotice(trx, tenant, noticeId, input);
    if (!found) return { success: false as const, code: 'not_found' as const };
    return { success: true as const, noticeId };
  });
});

export const deleteClientPortalNotice = withAuth(async (user, { tenant }, noticeId: string): Promise<DeleteClientPortalNoticeResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'update');
  if (denied) return denied;
  if (!isUuidShaped(noticeId)) return { success: false as const, code: 'not_found' as const };

  return withTransaction(knex, async (trx) => {
    const found = await deleteNotice(trx, tenant, noticeId);
    return found ? { success: true as const } : { success: false as const, code: 'not_found' as const };
  });
});

export const previewClientPortalNoticeAudience = withAuth(async (user, { tenant }, audience: NoticeAudienceSelection): Promise<PreviewClientPortalNoticeAudienceResult> => {
  const { knex } = await createTenantKnex();
  const denied = await guard(user, knex, 'read');
  if (denied) return denied;
  if (!audience || !(NOTICE_AUDIENCE_TYPES as readonly string[]).includes(audience.audienceType)) {
    return { success: false as const, code: 'invalid_audience_type' as const };
  }
  // Non-UUID target ids are REFUSED (not silently dropped), matching create/update.
  const targetIds = Array.isArray(audience.targetIds) ? audience.targetIds : [];
  const malformed = targetIds.filter((id) => !isUuidShaped(id));
  if (malformed.length > 0) return { success: false as const, code: 'invalid_targets' as const, missingTargetIds: malformed };
  const clients = await clientReadNarrowing(knex, tenant, user);
  return previewAudienceClientNames(knex, tenant, { audienceType: audience.audienceType, targetIds }, clients);
});

// ---------------------------------------------------------------------------
// Portal delivery (S4). The client and user ids come only from the session: neither action
// accepts a client or user id. Nothing renders these yet (S5).
// ---------------------------------------------------------------------------

export type DismissClientPortalNoticeResult =
  | { success: true }
  | { success: false; code: 'not_found' | 'not_dismissible' };

/**
 * Notices for the session user's client: live, audience-matched, not dismissed by this user,
 * critical first then newest. `content` is the raw locale map; resolve it with
 * resolveNoticeContent(content, userLocale). Users with no client get [].
 */
export const getActiveClientPortalNotices = withAuth(async (user, { tenant }): Promise<PortalNotice[]> => {
  if (!canAccessClientPortal(user)) return [];
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromPortalSession(knex, user, tenant);
  if (!clientId) return [];
  return listPortalNotices(knex, tenant, user.user_id, clientId, new Date());
});

/**
 * Dismisses a notice for the calling user only. Idempotent. Refused (nothing written, nothing
 * thrown) when the notice is not visible to this user (missing, other tenant, not live, not in
 * their audience, or no client) or is not dismissible (critical is never dismissible).
 */
export const dismissClientPortalNotice = withAuth(async (user, { tenant }, noticeId: string): Promise<DismissClientPortalNoticeResult> => {
  if (!isUuidShaped(noticeId)) return { success: false, code: 'not_found' };
  if (!canAccessClientPortal(user)) return { success: false, code: 'not_found' };
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromPortalSession(knex, user, tenant);
  if (!clientId) return { success: false, code: 'not_found' };
  const outcome = await dismissPortalNotice(knex, tenant, user.user_id, clientId, noticeId, new Date());
  if (outcome === 'dismissed') return { success: true };
  return { success: false, code: outcome === 'not_dismissible' ? 'not_dismissible' : 'not_found' };
});
