import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AssetAssignment, AssetAssignmentSource, CheckoutHolderKind } from '@alga-psa/types';
import {
  checkIn,
  checkOut,
  getOpenAssetCheckout,
  isAssetCheckoutError,
} from './assetCheckoutModel';

/**
 * Compatibility wrapper over the checkout engine (`shared/models/assetCheckoutModel.ts`)
 * for legacy contact-assignment writers (plan 2026-11-09-asset-checkout-parity, F011).
 *
 * Every legacy assignment writer — the edit form, bulk update, the REST service,
 * RMM sync, bundle propagation, the migration importer, RMM org move — goes through
 * here so `checkouts` is the source of truth, `assets.{holder_kind,holder_id,contact_name_id}`
 * stay consistent, and `asset_assignments` remains in step until a follow-up drops it.
 */

export const ASSET_ASSIGNEE_CONTACT_UNAVAILABLE = 'Selected contact is not available for this client';
/** FR-E4: a shared-workspace member has users, not one assignee. */
export const ASSET_ASSIGNEE_WORKSPACE_MEMBER = 'This asset belongs to a shared workspace and cannot have a single assignee';

export class AssetAssigneeError extends Error {
  readonly code: 'contact_unavailable' | 'workspace_member';

  constructor(code: 'contact_unavailable' | 'workspace_member', message: string) {
    super(message);
    this.name = 'AssetAssigneeError';
    this.code = code;
  }
}

export function isAssetAssigneeError(error: unknown): error is AssetAssigneeError {
  return error instanceof AssetAssigneeError
    || (error instanceof Error && error.name === 'AssetAssigneeError');
}

export interface SetAssetAssigneeOptions {
  /** Restore a historical assignment without publishing live checkout events. */
  workspaceRestore?: boolean;
  actorUserId?: string | null;
  source: AssetAssignmentSource;
  note?: string | null;
  /** The RMM provider behind a `rmm` assignment, so the timeline can name it. */
  provider?: string | null;
  /**
   * Skip the shared-workspace guard. Only the group model itself passes this,
   * when it is the one doing the unassigning.
   */
  allowWorkspaceMember?: boolean;
}

export interface SetAssetAssigneeResult {
  changed: boolean;
  previousContactId: string | null;
  contactId: string | null;
}

type AssetRow = {
  asset_id: string;
  client_id: string;
  ownership?: 'client' | 'msp' | null;
  status?: string | null;
  contact_name_id: string | null;
  holder_kind?: CheckoutHolderKind | null;
  holder_id?: string | null;
};

function table(trx: Knex | Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder<any, any> {
  return tenantDb(trx, tenant).table(name) as Knex.QueryBuilder<any, any>;
}

/**
 * The group tables arrive in a later migration than this helper, so a lookup
 * against them can legitimately fail with `undefined_table`. Anything else is
 * a real failure — swallowing it inside a transaction only hides an abort.
 */
export function isMissingAssetGroupTable(error: unknown): boolean {
  const dbError = error as { code?: string; table?: string; message?: string } | null;
  if (dbError?.code !== '42P01') return false;
  const named = dbError.table ?? dbError.message ?? '';
  return named === '' || /asset_group/.test(named);
}

/**
 * Whether the asset is a member of a shared workspace. Tolerates the group
 * tables not existing yet so this helper lands before the groups migration.
 */
async function sharedWorkspaceGroupId(
  trx: Knex | Knex.Transaction,
  tenant: string,
  assetId: string
): Promise<string | null> {
  try {
    const row = await table(trx, tenant, 'asset_group_members as m')
      .join('asset_groups as g', function joinGroups(this: Knex.JoinClause) {
        this.on('g.tenant', '=', 'm.tenant').andOn('g.group_id', '=', 'm.group_id');
      })
      .where({ 'm.asset_id': assetId, 'g.kind': 'shared_workspace' })
      .first<{ group_id: string }>('g.group_id');
    return row?.group_id ?? null;
  } catch (error) {
    // Before the groups migration nothing is a workspace member; any other
    // error belongs to the caller.
    if (isMissingAssetGroupTable(error)) return null;
    throw error;
  }
}

/**
 * Assigns (or clears, with `null`) the asset's contact through the checkout engine.
 *
 * - No-op when unchanged (including preserving non-contact open checkouts such
 *   as backfilled `client` loaners when `contactId` is unchanged `null`).
 * - Enforces the shared-workspace guard (FR-E4) for non-null contact assignments.
 * - Delegates assign/reassign to `checkOut(..., { transfer: true })` and unassign
 *   to `checkIn(..., { status: asset.status })` so legacy unassign never alters
 *   `assets.status`.
 * - Keeps `asset_assignments` mirrored in the same transaction with the same timestamp, and records the
 *   mirror's `assignment_id` in `checkouts.legacy_assignment_id`.
 */
export async function setAssetAssignee(
  trx: Knex | Knex.Transaction,
  tenant: string,
  assetId: string,
  contactId: string | null,
  options: SetAssetAssigneeOptions
): Promise<SetAssetAssigneeResult> {
  return withTransaction(trx, async (tx) => {
    const asset = await table(tx, tenant, 'assets')
      .where({ asset_id: assetId })
      .first<AssetRow>(
        'asset_id',
        'client_id',
        'ownership',
        'status',
        'contact_name_id',
        'holder_kind',
        'holder_id'
      );

    if (!asset) {
      throw new Error('Asset not found');
    }

    const openCheckout = await getOpenAssetCheckout(tx, tenant, assetId);
    const normalizedContactId = contactId ?? null;

    if (normalizedContactId !== null) {
      if (
        openCheckout?.holder_kind === 'contact'
        && openCheckout.holder_id === normalizedContactId
        && asset.contact_name_id === normalizedContactId
      ) {
        return {
          changed: false,
          previousContactId: normalizedContactId,
          contactId: normalizedContactId,
        };
      }
    } else if (asset.contact_name_id == null && openCheckout?.holder_kind !== 'contact') {
      return { changed: false, previousContactId: null, contactId: null };
    }

    const previousContactId = asset.contact_name_id
      ?? (openCheckout?.holder_kind === 'contact' ? openCheckout.holder_id : null);

    if (normalizedContactId !== null) {
      if (!options.allowWorkspaceMember && await sharedWorkspaceGroupId(tx, tenant, assetId)) {
        throw new AssetAssigneeError('workspace_member', ASSET_ASSIGNEE_WORKSPACE_MEMBER);
      }
    }

    const now = new Date().toISOString();

    let newCheckoutId: string | null = null;
    if (normalizedContactId !== null) {
      try {
        const checkedOut = await checkOut(
          tx,
          tenant,
          { kind: 'asset', id: assetId },
          { kind: 'contact', id: normalizedContactId },
          {
            actorUserId: options.actorUserId ?? null,
            source: options.source,
            note: options.note ?? null,
            provider: options.provider ?? null,
            transfer: true,
            workspaceRestore: options.workspaceRestore,
            checkedOutAt: now,
          }
        );
        newCheckoutId = (checkedOut as { checkout: { checkout_id: string } }).checkout.checkout_id;
      } catch (error) {
        if (
          isAssetCheckoutError(error)
          && (
            error.code === 'holder_not_found'
            || error.code === 'holder_client_mismatch'
            || error.code === 'shared_mailbox_contact'
          )
        ) {
          throw new AssetAssigneeError('contact_unavailable', ASSET_ASSIGNEE_CONTACT_UNAVAILABLE);
        }
        throw error;
      }
    } else if (openCheckout) {
      await checkIn(tx, tenant, openCheckout.checkout_id, {
        actorUserId: options.actorUserId ?? null,
        note: options.note ?? null,
        ...(asset.status ? { status: asset.status } : {}),
        checkedInAt: now,
      });
    } else {
      await table(tx, tenant, 'assets')
        .where({ asset_id: assetId })
        .update({
          contact_name_id: null,
          holder_kind: null,
          holder_id: null,
          updated_at: now,
        });
    }

    await table(tx, tenant, 'asset_assignments')
      .where({ asset_id: assetId })
      .whereNull('unassigned_at')
      .update({
        unassigned_at: now,
        unassigned_by_user_id: options.actorUserId ?? null,
      });

    if (normalizedContactId !== null) {
      const [assignment] = await table(tx, tenant, 'asset_assignments')
        .insert({
          tenant,
          asset_id: assetId,
          contact_name_id: normalizedContactId,
          assigned_at: now,
          assigned_by_user_id: options.actorUserId ?? null,
          source: options.source,
          note: options.note ?? null,
        })
        .returning('assignment_id');
      // Durable legacy key: the v1 assignments endpoint keeps returning this assignment_id.
      if (newCheckoutId && assignment?.assignment_id) {
        await table(tx, tenant, 'checkouts')
          .where({ checkout_id: newCheckoutId })
          .update({ legacy_assignment_id: assignment.assignment_id });
      }
    }

    return { changed: true, previousContactId, contactId: normalizedContactId };
  });
}

/** The asset's current assignment, if it has one. */
export async function getOpenAssetAssignment(
  trx: Knex | Knex.Transaction,
  tenant: string,
  assetId: string
): Promise<AssetAssignment | null> {
  const row = await table(trx, tenant, 'asset_assignments')
    .where({ asset_id: assetId })
    .whereNull('unassigned_at')
    .orderBy('assigned_at', 'desc')
    .first();
  return (row ?? null) as AssetAssignment | null;
}

/**
 * FR-C5 / F011: closes every open checkout and compatibility assignment held by
 * a contact that is about to be deleted, preserving asset status and clearing
 * descendant effective contacts through the checkout engine.
 */
export async function closeOpenAssignmentsForContact(
  trx: Knex | Knex.Transaction,
  tenant: string,
  contactId: string,
  options?: { actorUserId?: string | null }
): Promise<number> {
  return withTransaction(trx, async (tx) => {
    const now = new Date().toISOString();
    const openCheckouts = await table(tx, tenant, 'checkouts')
      .where({
        item_kind: 'asset',
        holder_kind: 'contact',
        holder_id: contactId,
        state: 'open',
      })
      .whereNull('checked_in_at')
      .select<Array<{ checkout_id: string; item_id: string }>>('checkout_id', 'item_id');

    let closedCheckouts = 0;
    for (const row of openCheckouts) {
      const asset = await table(tx, tenant, 'assets')
        .where({ asset_id: row.item_id })
        .first<{ status?: string | null }>('status');
      if (!asset) continue;
      await checkIn(tx, tenant, row.checkout_id, {
        actorUserId: options?.actorUserId ?? null,
        ...(asset.status ? { status: asset.status } : {}),
        checkedInAt: now,
      });
      closedCheckouts += 1;
    }

    const closedAssignments = await table(tx, tenant, 'asset_assignments')
      .where({ contact_name_id: contactId })
      .whereNull('unassigned_at')
      .update({
        unassigned_at: now,
        unassigned_by_user_id: options?.actorUserId ?? null,
      });

    return Math.max(closedCheckouts, Number(closedAssignments ?? 0));
  });
}
