import { sniffImageMime } from '@alga-psa/core/rendering/isolatedRendering';

/**
 * The issuer logo on a label, as a `data:` URL.
 *
 * `fetchTenantParty` yields an app URL (`/api/documents/view/{file_id}?t=...`) that needs a session, and
 * the label HTML is printed by Puppeteer with no session and no base URL, so the logo would never load.
 * The PDF service therefore reads the bytes server-side and inlines them. A logo that cannot be read, is
 * too large or is not a recognised image is OMITTED (null) - never an error: a label without a logo is
 * still a correct label.
 */

export const MAX_LABEL_LOGO_BYTES = 256 * 1024;

const FILE_ID_IN_URL = /\/api\/documents\/view\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#]|$)/i;

export function fileIdFromLogoUrl(logoUrl: string | null | undefined): string | null {
  return (logoUrl && FILE_ID_IN_URL.exec(logoUrl)?.[1]) || null;
}

/** Bytes -> `data:` URL, or null when oversized or not a whitelisted image. */
export function toLogoDataUrl(bytes: Buffer | null | undefined): string | null {
  if (!bytes || bytes.length === 0 || bytes.length > MAX_LABEL_LOGO_BYTES) {
    return null;
  }
  const mime = sniffImageMime(bytes);
  return mime ? `data:${mime};base64,${bytes.toString('base64')}` : null;
}

/**
 * Inline the logo behind `logoUrl`. `loadFile` is injected (the storage download), so this stays pure
 * and testable; any failure yields null.
 */
export async function inlineLogoDataUrl(
  logoUrl: string | null | undefined,
  loadFile: (fileId: string) => Promise<Buffer | null>
): Promise<string | null> {
  const fileId = fileIdFromLogoUrl(logoUrl);
  if (!fileId) {
    return null;
  }
  try {
    return toLogoDataUrl(await loadFile(fileId));
  } catch {
    return null;
  }
}
