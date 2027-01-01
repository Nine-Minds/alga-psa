import { registerEntraCoManagedContactAuthorityGuard } from './coManagedSeatTransitionEffect';

// Side-effect registration entry point loaded from server/src/instrumentation.ts
// and ee/server/src/instrumentation.ts so live seat-invitation server actions
// enforce Entra contact-authority checks even before any Entra sync runs in this process.
registerEntraCoManagedContactAuthorityGuard();

export { registerEntraCoManagedContactAuthorityGuard };
