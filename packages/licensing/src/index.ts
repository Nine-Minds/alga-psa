/**
 * @alga-psa/licensing
 *
 * The package root is the pure licensing engine — safe to compile into any
 * runtime (server, temporal worker, appliance scripts). Next.js server actions
 * live ONLY behind the './actions' subpath: re-exporting them here drags
 * 'next' into non-Next consumers' module graphs, which crash-looped the prod
 * temporal worker (ERR_MODULE_NOT_FOUND). Do not re-add actions to the root.
 */

export * from './lib/get-license-usage';
export * from './lib/licensed-internal-users';
export * from './lib/license-types';
export * from './lib/co-managed-license';
export * from './lib/co-managed-capacity';
export * from './lib/co-managed-pool-lock';
export * from './lib/co-managed-reservation';
export * from './lib/co-managed-entitlements';
export * from './lib/co-managed-purchases';
export * from './lib/co-managed-first-purchase';
export * from './entitlement-operational';
export * from './lib/co-managed-purchase-surface';
export * from './lib/co-managed-hosted-reconcile';
export * from './lib/co-managed-admission';
export * from './lib/co-managed-seat-allocation';
export { assertCoManagedSeatTechnicianWrite } from './lib/co-managed-seat-write-admission';
export * from './lib/co-managed-admission-permissions';
export { coManagedLifecycleProvider, invalidateCoManagedAwaitingAcceptance, resetCoManagedAwaitingAcceptanceCache, readCoManagedLifecycleLockFree, resolveCoManagedLapse, coManagedStateForLapse, coManagedGraceDeadline, type CoManagedLapsePhase } from './lib/co-managed-lifecycle';
export * from './lib/verify-license';
export * from './lib/license-state';
export * from './lib/tenant-tier';
export * from './lib/tenant-tier-access';
export * from './lib/ticket-conversations-pro';
export * from './lib/tenant-license-state';
export * from './lib/hosted-psa-upgrade';
export * from './lib/ai-gateway-auth';
export { LICENSE_PUBLIC_KEYS } from './lib/license-keys';
export * from './lib/license-check-in';
export * from './lib/license-registration';
export * from './lib/co-managed-fulfillment-contract';
