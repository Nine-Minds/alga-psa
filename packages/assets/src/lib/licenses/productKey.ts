import type { ISecretProvider } from '@alga-psa/core/secrets';
import { LicenseServiceError } from './errors';

export const LICENSE_PRODUCT_KEY_SECRET_PREFIX = 'software_license_key_';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Builds the single path-safe secret name for a software license product key.
 * Satisfies `validateSecretComponent` (no path separators, no dots, <= 255 chars).
 */
export function licenseProductKeySecretName(licenseId: string): string {
  const normalized = typeof licenseId === 'string' ? licenseId.trim().toLowerCase() : '';
  if (!UUID_REGEX.test(normalized)) {
    throw new LicenseServiceError('invalid_license_id', 'License ID must be a valid UUID');
  }
  return `${LICENSE_PRODUCT_KEY_SECRET_PREFIX}${normalized}`;
}

/**
 * Pure masking helper for software license product keys (F045).
 *
 * - Absent or empty -> `null`
 * - Length <= 4 -> every character replaced with `•` (short keys never leak plaintext)
 * - Length > 4 -> all but the last 4 characters replaced with `•`
 */
export function maskLicenseProductKey(value: string | null | undefined): string | null {
  if (value == null || value.length === 0) {
    return null;
  }
  if (value.length <= 4) {
    return '•'.repeat(value.length);
  }
  return `${'•'.repeat(value.length - 4)}${value.slice(-4)}`;
}

export interface LicenseProductKeyMetadata {
  has_product_key: boolean;
  product_key_masked: string | null;
}

export async function readLicenseProductKeyPlaintext(
  secretProvider: ISecretProvider,
  tenant: string,
  licenseId: string,
): Promise<string | null> {
  const secretName = licenseProductKeySecretName(licenseId);
  const raw = await secretProvider.getTenantSecret(tenant, secretName);
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function readLicenseProductKeyMetadata(
  secretProvider: ISecretProvider,
  tenant: string,
  licenseId: string,
): Promise<LicenseProductKeyMetadata> {
  const plaintext = await readLicenseProductKeyPlaintext(secretProvider, tenant, licenseId);
  const masked = maskLicenseProductKey(plaintext);
  return {
    has_product_key: masked !== null,
    product_key_masked: masked,
  };
}

export async function writeLicenseProductKey(
  secretProvider: ISecretProvider,
  tenant: string,
  licenseId: string,
  productKey: string,
): Promise<void> {
  const secretName = licenseProductKeySecretName(licenseId);
  const trimmed = productKey.trim();
  if (!trimmed) {
    await deleteLicenseProductKey(secretProvider, tenant, licenseId);
    return;
  }
  try {
    await secretProvider.setTenantSecret(tenant, secretName, trimmed);
  } catch {
    // Never include the secret value or raw underlying error details that might echo it.
    throw new LicenseServiceError(
      'secret_storage_error',
      'Failed to store software license product key in tenant secret provider',
    );
  }
}

export async function deleteLicenseProductKey(
  secretProvider: ISecretProvider,
  tenant: string,
  licenseId: string,
): Promise<void> {
  const secretName = licenseProductKeySecretName(licenseId);
  try {
    await secretProvider.deleteTenantSecret(tenant, secretName);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') {
      return;
    }
    throw new LicenseServiceError(
      'secret_storage_error',
      'Failed to remove software license product key from tenant secret provider',
    );
  }
}
