import type { AudienceColumns } from '@alga-psa/types';
import { CONTENT_AUDIENCES, isContentAudience, type ContentAudience } from './contentAudience';

/**
 * The one creation rule for a new document's audience: who authors it, what they asked for, and where
 * it is filed. Pure; no I/O. Writers resolve the inputs (author kind, folder audience, capability) and
 * store what this returns, together with `is_client_visible = (audience === 'requester')`.
 *
 * Lives in `shared/lib` next to `contentAudience` (which it builds on) rather than in
 * `packages/documents`, because the other document writers (email, assets, billing, REST) sit beside or
 * below that package and must reach the same rule.
 *
 * Author kinds: `staff` (internal user of the owning tenant), `seat` (internal user holding a live
 * co-managed seat), `requester` (client-portal user).
 *
 *   author     default (= floor)        may choose explicitly
 *   staff      organization_private     any
 *   seat       shared_it                shared_it, requester
 *   requester  requester                requester
 *
 * Folder: with no explicit choice, the result is the wider of the author's default and the folder's
 * audience (width: organization_private < shared_it < requester). An explicit choice wins over the
 * folder: it is already inside the author's allowed set, so it can never fall below the floor, and
 * ignoring the folder lets staff file a private document into a client-visible folder on purpose.
 *
 * Edition boundary: `shared_it` is stored only where the tenant can hold it (the co-managed capability
 * is served). Otherwise it is REFUSED, never coerced, whatever its source (explicit, seat default,
 * folder). A seat author in such a tenant is therefore refused: no seat can exist there.
 */
export type DocumentAuthorKind = 'staff' | 'seat' | 'requester';

export const DOCUMENT_AUTHOR_DEFAULT_AUDIENCE: Readonly<Record<DocumentAuthorKind, ContentAudience>> = {
  staff: 'organization_private',
  seat: 'shared_it',
  requester: 'requester',
};

export const DOCUMENT_AUTHOR_ALLOWED_AUDIENCES: Readonly<Record<DocumentAuthorKind, readonly ContentAudience[]>> = {
  staff: CONTENT_AUDIENCES,
  seat: ['shared_it', 'requester'],
  requester: ['requester'],
};

const WIDTH: Readonly<Record<ContentAudience, number>> = { organization_private: 0, shared_it: 1, requester: 2 };

export interface DocumentCreationAudienceInput {
  author: DocumentAuthorKind;
  /** The audience the author asked for, if any. */
  explicit?: ContentAudience | null;
  /** The target folder's audience, if the document is filed in one. */
  folderAudience?: ContentAudience | null;
  /** True when the tenant is served by the co-managed capability (edition and capability, not a flag). */
  canHoldSharedIt: boolean;
}

export type DocumentCreationAudienceRefusal = 'audience_invalid' | 'audience_not_allowed' | 'shared_it_unavailable';

export type DocumentCreationAudienceResult =
  | { ok: true; audience: ContentAudience }
  | { ok: false; refusal: DocumentCreationAudienceRefusal };

/**
 * The audience a target folder contributes to a new document. Until every folder writer stores audience
 * (S4) the folder's client-visibility toggle still writes only `is_client_visible`, so that bit decides the
 * requester case: a client-visible folder is `requester` even if its `audience` was never updated, and a hidden
 * folder is never `requester` even if a stale `audience` says so. `shared_it` and `organization_private` come
 * from `audience`. When both columns agree this is exactly `audience`.
 *
 * S4: every folder writer now stores both columns through `audienceColumns`, so for rows written from here on the
 * two always agree and this reconciliation is redundant. It stays for rows written before S4 (S5 removes it).
 */
export function folderAudienceForCreation(
  folder: { audience?: unknown; is_client_visible?: unknown } | null | undefined,
): ContentAudience | null {
  if (!folder) return null;
  if (folder.is_client_visible === true) return 'requester';
  if (!isContentAudience(folder.audience)) return null;
  return folder.audience === 'requester' ? 'organization_private' : folder.audience;
}

export function resolveDocumentCreationAudience(input: DocumentCreationAudienceInput): DocumentCreationAudienceResult {
  const { author, explicit, folderAudience, canHoldSharedIt } = input;
  const allowed = DOCUMENT_AUTHOR_ALLOWED_AUDIENCES[author];
  if (!allowed) return { ok: false, refusal: 'audience_not_allowed' };

  let audience: ContentAudience;
  if (explicit !== undefined && explicit !== null) {
    if (!isContentAudience(explicit)) return { ok: false, refusal: 'audience_invalid' };
    if (!allowed.includes(explicit)) return { ok: false, refusal: 'audience_not_allowed' };
    audience = explicit;
  } else {
    audience = DOCUMENT_AUTHOR_DEFAULT_AUDIENCE[author];
    if (folderAudience !== undefined && folderAudience !== null) {
      if (!isContentAudience(folderAudience)) return { ok: false, refusal: 'audience_invalid' };
      if (WIDTH[folderAudience] > WIDTH[audience]) audience = folderAudience;
    }
  }

  if (audience === 'shared_it' && !canHoldSharedIt) return { ok: false, refusal: 'shared_it_unavailable' };
  return { ok: true, audience };
}

/**
 * The one place the two stored columns are paired: `is_client_visible === (audience === 'requester')`.
 * Every document and folder writer (inserts and updates alike) spreads this instead of writing either
 * column; `DocumentInsert`, `DocumentUpdate` and `DocumentFolderInsert` omit both columns from the row
 * shape, so a hand-written `is_client_visible` does not compile. When `is_client_visible` becomes derived
 * in the database (S5), deleting the second line is the whole change.
 */
export function audienceColumns(audience: ContentAudience): AudienceColumns {
  return { audience, is_client_visible: audience === 'requester' } as AudienceColumns;
}

/**
 * Audience columns for a writer with no human author (email, telephony, meeting artifacts, invoices, asset
 * custody, KB sync) that today decides only "client-visible or not". `true` is `requester`, `false` is
 * `organization_private`; such a writer never produces `shared_it`.
 */
export function visibilityAudienceColumns(clientVisible: boolean): AudienceColumns {
  return audienceColumns(clientVisible ? 'requester' : 'organization_private');
}
