import { AMP_BILLING_TABLES } from '@alga-psa/migration-spec';

/** Actual importer capability, independent of deployment model or edition.
 * Carrying financial rows is useful for partial imports, but cannot restore a
 * fresh tenant's balances. Keep admission and worker checks in agreement until
 * financial appliers and reconciliation can provide that guarantee.
 */
export function unsupportedWorkspaceBilling(counts: Readonly<Record<string, number | undefined>>): string[] {
  return AMP_BILLING_TABLES.filter(entity => (counts[entity] ?? 0) > 0);
}

export function assertWorkspaceBillingSupported(counts: Readonly<Record<string, number | undefined>>): void {
  const entities = unsupportedWorkspaceBilling(counts);
  if (entities.length === 0) return;
  throw new Error(
    `Workspace restore cannot apply billing entities: ${entities.join(', ')}. ` +
    'No complete tenant transfer is supported by this importer. Keep the source and package; ' +
    'use a destination release with billing restoration and balance reconciliation. ' +
    'Do not remove financial rows or relabel the package to bypass this check. ' +
    'Ordinary partial imports are separate and do not restore a tenant.',
  );
}
