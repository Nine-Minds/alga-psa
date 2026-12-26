// Community Edition stub for extension bundle signature revalidation.
// Extensions are an Enterprise Edition feature. CE cannot verify a signature, so
// when a signature policy is configured every bundle is refused.

export async function isBundleRowTrusted(
  _db: unknown,
  _tenantId: string,
  _versionId: string,
  _row: { content_hash: string; signature: string | null } | null | undefined,
): Promise<boolean> {
  return false;
}
