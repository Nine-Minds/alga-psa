import type { Knex } from 'knex';
import { serves } from '@alga-psa/core/capability';
import type { AudienceColumns } from '@alga-psa/types';
import type { ContentAudience } from './contentAudience';
import {
  audienceColumns,
  resolveDocumentCreationAudience,
  type DocumentAuthorKind,
  type DocumentCreationAudienceRefusal,
} from './documentCreationAudience';
import { liveSeatClientId } from './humanWork/seatAssigneeAudience';

/**
 * The I/O half of the document creation rule: resolves the two inputs `resolveDocumentCreationAudience`
 * cannot know by itself (who the acting user is, and whether the tenant can hold `shared_it`) so that every
 * writer with a human actor asks the same questions the same way.
 */
export interface DocumentAuthorIdentity {
  user_id: string;
  user_type?: string | null;
  seat_reader?: boolean | null;
}

/**
 * `requester` for a client-portal user, `seat` for an internal user holding a live seat (or when the caller
 * already resolved the seat's client), otherwise `staff`.
 */
export async function resolveDocumentAuthorKind(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: DocumentAuthorIdentity,
  knownSeatClientId?: string | null,
): Promise<DocumentAuthorKind> {
  if (user.user_type === 'client') return 'requester';
  return (knownSeatClientId ?? await liveSeatClientId(db, tenant, user)) ? 'seat' : 'staff';
}

/**
 * `shared_it` is holdable where EITHER co-managed capability is served: 'co-managed' (relationship,
 * entitlement or product) or 'co-managed-seat' (any seat arrangement; also admits hosted trial sponsors that
 * have no entitlement row).
 */
export async function tenantCanHoldSharedIt(tenant: string): Promise<boolean> {
  return (await serves('co-managed', tenant)).served || (await serves('co-managed-seat', tenant)).served;
}

/** Ask the capability only when `shared_it` can be the result (a seat author, a shared_it folder, an explicit shared_it). */
export async function canHoldSharedItIfPossible(
  tenant: string,
  possible: { author: DocumentAuthorKind; folderAudience?: ContentAudience | null; explicit?: ContentAudience | null },
): Promise<boolean> {
  return possible.author === 'seat' || possible.folderAudience === 'shared_it' || possible.explicit === 'shared_it'
    ? tenantCanHoldSharedIt(tenant)
    : false;
}

export type ResolvedWriterAudience =
  | { ok: true; audience: ContentAudience; author: DocumentAuthorKind; columns: AudienceColumns }
  | { ok: false; refusal: DocumentCreationAudienceRefusal };

/** The creation rule for an author kind the caller already resolved; asks the capability only when it matters. */
export async function resolveAudienceForAuthor(
  tenant: string,
  author: DocumentAuthorKind,
  input: { explicit?: ContentAudience | null; folderAudience?: ContentAudience | null } = {},
): Promise<ResolvedWriterAudience> {
  const canHoldSharedIt = await canHoldSharedItIfPossible(tenant, { author, folderAudience: input.folderAudience, explicit: input.explicit });
  const resolved = resolveDocumentCreationAudience({ author, explicit: input.explicit, folderAudience: input.folderAudience, canHoldSharedIt });
  // `=== false`, not `!resolved.ok`: ee/server type-checks with strict off, where truthiness does not narrow the union.
  if (resolved.ok === false) return { ok: false, refusal: resolved.refusal };
  return { ok: true, audience: resolved.audience, author, columns: audienceColumns(resolved.audience) };
}

/** The creation rule with the author kind and capability resolved from the database. */
export async function resolveWriterAudience(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: DocumentAuthorIdentity,
  input: { explicit?: ContentAudience | null; folderAudience?: ContentAudience | null; knownSeatClientId?: string | null } = {},
): Promise<ResolvedWriterAudience> {
  const author = await resolveDocumentAuthorKind(db, tenant, user, input.knownSeatClientId);
  return resolveAudienceForAuthor(tenant, author, input);
}

/**
 * What a boolean visibility toggle stores: `true` is `requester`; `false` is the acting user's own default
 * (staff `organization_private`, seat `shared_it`), never a hard-coded `organization_private`.
 *
 * The one exception keeps today's `is_client_visible = false`: a portal (requester) author's default IS
 * `requester`, and switching a toggle off must still hide the content, so it stores `organization_private`.
 */
export async function resolveToggleAudience(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: DocumentAuthorIdentity,
  clientVisible: boolean,
): Promise<ResolvedWriterAudience> {
  if (clientVisible) return resolveWriterAudience(db, tenant, user, { explicit: 'requester' });
  const author = await resolveDocumentAuthorKind(db, tenant, user);
  if (author === 'requester') {
    return { ok: true, audience: 'organization_private', author, columns: audienceColumns('organization_private') };
  }
  return resolveAudienceForAuthor(tenant, author);
}
