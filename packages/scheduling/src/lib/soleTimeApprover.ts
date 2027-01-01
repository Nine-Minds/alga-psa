import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import { assertCanApproveSubject } from './timeEntryDelegationCore';

export interface TimeApprovalPermission {
  resource: string;
  action: string;
}

/** The permission every approver of time-sheet time holds unless the calling surface names another. */
export const TIME_SHEET_APPROVE_PERMISSION: TimeApprovalPermission = { resource: 'time_sheet', action: 'approve' };

/** Audit text recorded in the sheet's approver history when a sole approver approves their own time. */
export const SOLE_APPROVER_SELF_APPROVAL_COMMENT =
  'Self-approved (sole approver): no other active approver can approve this time.';

/** Structured form of the same fact, for callers that record metadata (mirrors the quote precedent). */
export const SOLE_APPROVER_AUDIT_METADATA = { self_approved: true, reason: 'sole approver' } as const;

/**
 * The single decision for "may `subjectUserId` approve their own time?": true only when NO OTHER
 * active internal user in the tenant could approve that subject's time, i.e. holds `permission` AND
 * passes the same subject approval policy (`assertCanApproveSubject`: delegation scope plus bundle
 * rules) a real approval would face.
 *
 * Shared by every approval surface (UI sheet, UI bulk, UI entry, REST sheet, REST entry). The
 * lifecycle engine calls it inside the locked transition so the answer cannot go stale between
 * the check and the write. It does not check that the subject holds the permission themselves;
 * callers gate on that separately. Client-portal users and inactive users are never approvers.
 */
export async function isSoleTimeApprover(
  db: Knex | Knex.Transaction,
  tenant: string,
  subjectUserId: string,
  permission: TimeApprovalPermission = TIME_SHEET_APPROVE_PERMISSION,
): Promise<boolean> {
  const candidates = await tenantDb(db, tenant)
    .table('users')
    .where({ user_type: 'internal' })
    .andWhere((builder) => {
      builder.where('is_inactive', false).orWhereNull('is_inactive');
    })
    .whereNot('user_id', subjectUserId)
    .select<Array<IUser & { tenant: string }>>('*');

  for (const candidate of candidates) {
    const actor = { ...candidate, tenant } as IUser & { tenant: string };
    if (!await hasPermission(actor, permission.resource, permission.action, db)) continue;
    try {
      await assertCanApproveSubject(actor, tenant, subjectUserId, db);
      return false;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Permission denied:')) continue;
      throw error;
    }
  }
  return true;
}
