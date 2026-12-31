import type { Session } from 'next-auth';
import type { AuthenticatedUserWithRoles } from '@alga-psa/types';

/**
 * Per-render memoization slot for server-component auth lookups.
 *
 * A Next.js App Router render invokes RootLayout, nested layouts, the page,
 * generateMetadata, and streamed shell/tile/probe server actions as separate
 * branches within the same HTTP request. Without a render-scoped slot, every
 * `withAuth` call repeats JWT decryption, durable session revocation checks,
 * seat-trial admission, and `getUserWithRoles` queries (~30+ times per render).
 *
 * Follows the same safety contract as `registerBillingCatalogRenderScope`:
 * the server registers `React.cache(() => ({}))` from the RSC layer (reset by
 * Next.js for every request). Outside an active React render (API routes,
 * browser-invoked Server Action POSTs, Vitest, background workers), the slot
 * returns a fresh object on every call (`holder !== slot()`), which is detected
 * and treated as no scope — so this can never turn into a process-wide cache.
 */
export interface AuthRenderScope {
  edgeSession?: Promise<Session | null>;
  fullSession?: Promise<Session | null>;
  currentUser?: Promise<AuthenticatedUserWithRoles | null>;
  currentUserWithRevocation?: Promise<AuthenticatedUserWithRoles | null>;
}

const authRenderScopeKey = Symbol.for('@alga-psa/auth/auth-render-scope');
const sharedGlobal = globalThis as typeof globalThis & {
  [authRenderScopeKey]?: { slot?: () => object };
};
const renderScopeRegistry = sharedGlobal[authRenderScopeKey] ??= {};

export function registerAuthRenderScope(slot: (() => object) | undefined): void {
  renderScopeRegistry.slot = slot;
}

export function getAuthRenderScope(): AuthRenderScope | undefined {
  const slot = renderScopeRegistry.slot;
  if (!slot) return undefined;
  try {
    const holder = slot();
    return holder === slot() ? (holder as AuthRenderScope) : undefined;
  } catch {
    return undefined;
  }
}
