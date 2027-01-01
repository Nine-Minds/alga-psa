import { isEnterprise } from '@alga-psa/core/features';

/**
 * Edition-safe server/client boundary probe for the credentials vault tier.
 * Dynamically imports `@enterprise/lib/actions/credentials/credentialActions`
 * (which resolves to the CE stub in `packages/ee`) only in Enterprise Edition.
 */
export async function probeCredentialsVaultTierOk(): Promise<boolean | undefined> {
  if (!isEnterprise) {
    return undefined;
  }
  const { getCredentialsContext } = await import(
    '@enterprise/lib/actions/credentials/credentialActions'
  );
  const ctx = await getCredentialsContext();
  return ctx && typeof ctx.tierOk === 'boolean' ? ctx.tierOk : undefined;
}
