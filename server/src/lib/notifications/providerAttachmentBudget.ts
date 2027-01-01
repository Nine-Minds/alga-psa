import logger from '@alga-psa/core/logger';
import { TenantEmailService } from '@alga-psa/email';

/**
 * A provider rejects an oversized attachment by refusing the whole message —
 * Microsoft Graph throws ATTACHMENT_TOO_LARGE (non-retryable) for anything over
 * 3 MB — so an email that carries one is not delivered at all. Whatever we attach
 * has to fit the tenant's provider, not just our own configured ceiling.
 */

/** Room MIME/base64 expansion, headers and the rendered body need inside that allowance. */
const EXPANSION_FACTOR = 0.7;
const HEADROOM_BYTES = 64 * 1024;

/** The one reservation both inline ticket images and comment files are measured against. */
export function providerAttachmentBudget(maxAttachmentBytes: number): number {
  return Math.max(0, Math.floor(maxAttachmentBytes * EXPANSION_FACTOR) - HEADROOM_BYTES);
}

/**
 * How many bytes of attachments this tenant's email provider will actually
 * accept, or `undefined` when that is unknown and the caller's own limits stand.
 *
 * `getAttachmentCapabilities` answers `{ supportsAttachments: false,
 * maxAttachmentSize: 0 }` both for a provider that takes no attachments and for
 * a tenant whose provider state could not be read, so only a positive
 * `maxAttachmentSize` counts as an answer. Reading it must never cost the email:
 * a failure leaves the decision to the caller's configured limits.
 */
export async function resolveProviderAttachmentBudget(tenantId: string): Promise<number | undefined> {
  try {
    const capabilities = await TenantEmailService.getInstance(tenantId).getAttachmentCapabilities();
    const maxAttachmentSize = Number(capabilities?.maxAttachmentSize ?? 0);
    if (!Number.isFinite(maxAttachmentSize) || maxAttachmentSize <= 0) return undefined;
    if (capabilities.supportsAttachments === false) return 0;
    return providerAttachmentBudget(maxAttachmentSize);
  } catch (error) {
    logger.warn('[EmailAttachments] Could not read the provider attachment limit; using the configured limits', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
