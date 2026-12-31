import { AMP_DOCUMENT_AUDIENCES, type AmpDocumentAudience } from '@alga-psa/migration-spec';

/**
 * Who may read a document or a folder. `is_client_visible` is what the product enforces for clients,
 * so it decides that part on both sides; `audience` adds only what the flag cannot say, `shared_it`.
 */
export const DOCUMENT_AUDIENCE_ENTITIES: ReadonlySet<string> = new Set(['documents', 'document_folders']);

/** The audience a package has to name. The other two are what `client_visible` says already. */
export const packagedAudience = (native: Record<string, unknown>): AmpDocumentAudience | null =>
  native.audience === 'shared_it' && native.is_client_visible !== true ? 'shared_it' : null;

/**
 * The two native columns of a packaged record, which always agree. Without an audience, as in a package made
 * before AMP 2.15, `client_visible` decides. A value that is unknown or contradicts it takes the narrower reading.
 */
export function restoredAudience(payload: Record<string, unknown>): { audience: AmpDocumentAudience; is_client_visible: boolean } {
  const visible = payload.client_visible === 1, named = payload.audience;
  const audience = named == null ? (visible ? 'requester' : 'organization_private')
    : named === 'shared_it' ? 'shared_it'
    : named === 'requester' && visible ? 'requester' : 'organization_private';
  return { audience, is_client_visible: audience === 'requester' };
}

/** `AMP_DOCUMENT_AUDIENCES` runs from the widest to the narrowest. */
export const narrowestAudience = (left: AmpDocumentAudience, right: AmpDocumentAudience): AmpDocumentAudience =>
  AMP_DOCUMENT_AUDIENCES[Math.max(AMP_DOCUMENT_AUDIENCES.indexOf(left), AMP_DOCUMENT_AUDIENCES.indexOf(right))];
