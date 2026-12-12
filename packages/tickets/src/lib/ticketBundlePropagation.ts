/**
 * Client-safe types and error for sync-mode bundle status propagation.
 *
 * Split into its own module so web/mobile/API surfaces can share the preview
 * shape and the confirmation error without importing the server-only
 * propagation engine (which reaches the database and Node async hooks).
 */

export type TicketBundleBoundary = 'close' | 'reopen';

export interface BundlePropagationChild {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  is_closed: boolean;
}

export type BundlePropagationUnaffectedReason =
  | 'already_closed'
  | 'independently_closed'
  | 'already_open';

export interface BundlePropagationUnaffectedChild extends BundlePropagationChild {
  reason: BundlePropagationUnaffectedReason;
}

export interface BundleStatusPropagationPreview {
  mode: 'sync_updates' | 'link_only';
  masterTicketId: string;
  newStatusId: string;
  crossesBoundary: TicketBundleBoundary | null;
  affectedChildren: BundlePropagationChild[];
  unaffectedChildren: BundlePropagationUnaffectedChild[];
}

/**
 * The acting user for a propagation, including the name fields the audit row
 * stores. These are required (nullable when the record genuinely has none) so a
 * caller cannot omit them and silently persist `Unknown User` instead of the
 * real display name; pass explicit nulls only when the user really has no name.
 */
export interface BundlePropagationUser {
  user_id: string;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
}

export interface BundleStatusPropagationContext {
  tenant: string;
  user: BundlePropagationUser;
  /** Attribution: system-triggered writes leave closed_by null and source=system. */
  isSystemActor?: boolean;
  /** Activity source for the propagated row; defaults to the UI. */
  source?: string;
  /** The master ticket's status before this update was applied. */
  previousMasterStatusId: string | null;
  /** A co-managed collaborator edit: admitted to the master ticket, never to its bundle. */
  collaborator?: boolean;
  /**
   * Authorizes `ticket:update` on every child in the planned write set before
   * any write occurs. Bypassed when `isSystemActor === true`.
   */
  authorizeChildren?: (writeSet: ReadonlyArray<{ ticket_id: string }>) => Promise<void>;
  /**
   * Optional read-scope filter for child rows surfaced in `BundlePropagationConfirmationRequiredError`.
   */
  filterReadableChildIds?: (childIds: readonly string[]) => Promise<ReadonlySet<string>>;
  /**
   * Optional read-filter + field-redaction projector for child rows surfaced in
   * `BundlePropagationConfirmationRequiredError`. Takes precedence over `filterReadableChildIds`.
   */
  projectPreviewChildren?: (preview: {
    affectedChildren: BundlePropagationChild[];
    unaffectedChildren: BundlePropagationUnaffectedChild[];
  }) => Promise<{
    affectedChildren: BundlePropagationChild[];
    unaffectedChildren: BundlePropagationUnaffectedChild[];
  }>;
}

export interface PropagateBundleMasterStatusOptions {
  propagateToChildren?: boolean;
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
  /** Mode observed during preflight in the same transaction; lets non-sync tickets skip re-querying `ticket_bundle_settings`. */
  preflightMode?: 'link_only' | 'sync_updates';
}

export interface PropagateBundleMasterStatusResult {
  propagated: boolean;
  action: TicketBundleBoundary | null;
  affectedChildIds: string[];
}

/**
 * Thrown by the server write path when a status change on a sync-mode bundle
 * master would close or reopen children and the caller has not chosen whether
 * to propagate. Nothing is written when this is thrown; the caller retries with
 * `propagateToChildren: true | false`.
 */
export class BundlePropagationConfirmationRequiredError extends Error {
  readonly preview: BundleStatusPropagationPreview;
  /** Alias so generic error serializers can read `.details`. */
  readonly details: BundleStatusPropagationPreview;

  constructor(preview: BundleStatusPropagationPreview) {
    super(
      'This bundle master is in sync mode and the status change would close or reopen child tickets. Pass propagateToChildren to choose.',
    );
    this.name = 'BundlePropagationConfirmationRequiredError';
    this.preview = preview;
    this.details = preview;
  }
}

export const BUNDLE_PROPAGATION_AUTHORITY_MESSAGE =
  'Shared bundle workflow edits require authority for every child ticket';

export class BundlePropagationAuthorityError extends Error {
  readonly code = 'PERMISSION_DENIED';

  constructor(message = BUNDLE_PROPAGATION_AUTHORITY_MESSAGE) {
    super(message);
    this.name = 'BundlePropagationAuthorityError';
  }
}

/**
 * A co-managed collaborator is admitted to the master ticket, not to the
 * bundle. Propagating its status would write rows on children the collaborator
 * may never have been admitted to, so the whole edit is refused rather than
 * silently narrowed to the visible children. Called before any child write on
 * either propagation path. Native callers (including master closes and the
 * auto-close engine) never set `collaborator`, so they are never refused.
 */
export function assertBundlePropagationAuthority(ctx: Pick<BundleStatusPropagationContext, 'collaborator'>): void {
  if (ctx.collaborator) {
    throw new BundlePropagationAuthorityError();
  }
}

/**
 * Authorizes the planned propagation write set for human principals.
 * System actors (`isSystemActor: true`, e.g. auto-close) stay exempt.
 * Collaborator edits are always refused; other non-system callers delegate to
 * `ctx.authorizeChildren(writeSet)` when the write set is non-empty.
 */
export async function assertBundlePropagationChildrenAllowed(
  ctx: Pick<BundleStatusPropagationContext, 'isSystemActor' | 'collaborator' | 'authorizeChildren'>,
  writeSet: ReadonlyArray<{ ticket_id: string }>,
): Promise<void> {
  if (ctx.isSystemActor === true) {
    return;
  }
  assertBundlePropagationAuthority(ctx);
  if (writeSet.length === 0) {
    return;
  }
  if (ctx.authorizeChildren) {
    await ctx.authorizeChildren(writeSet);
  }
}
