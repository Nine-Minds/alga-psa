/**
 * Test-only hatches for the capability gate. Not a package export and not
 * importable from production code (the capability entry-point contract fails
 * on any non-test import of `@alga-psa/core/capability/testing`).
 *
 * The gate registry lives on `globalThis` under this key (see
 * `packages/core/src/lib/capability.ts`), so in a shared test process it
 * outlives a single test file.
 */

const REGISTRY_KEY = Symbol.for('alga.core.capabilityRegistry');

const FEATURE_FLAG_CHECKER_KEY = Symbol.for('alga.core.featureFlagChecker');

type RegistryHost = typeof globalThis & {
  [REGISTRY_KEY]?: { gates: Map<string, object>; cache: Map<string, unknown> };
  [FEATURE_FLAG_CHECKER_KEY]?: unknown;
};

/** Drop every cached decision; registered resolvers stay. */
export function clearCapabilityCache(): void {
  (globalThis as RegistryHost)[REGISTRY_KEY]?.cache.clear();
}

/**
 * Drop every registered resolver and cached decision; the next gate call
 * restores the built-in gate definitions.
 */
export function resetCapabilityRegistry(): void {
  delete (globalThis as RegistryHost)[REGISTRY_KEY];
}

/**
 * Capture every gate input a test can change: the registered gate definitions
 * (rollout flag, eligibility and participation resolvers) and the feature-flag
 * checker. Calling the returned function puts them back as they were and drops
 * cached decisions, so a test that registers a posture for one measurement does
 * not leave it behind for whichever test the shuffled sequence runs next.
 */
export function snapshotCapabilityRegistry(): () => void {
  const host = globalThis as RegistryHost;
  const hadChecker = FEATURE_FLAG_CHECKER_KEY in host;
  const checker = host[FEATURE_FLAG_CHECKER_KEY];
  const saved = host[REGISTRY_KEY];
  const gates = saved ? [...saved.gates].map(([key, gate]) => [key, { ...gate }] as const) : null;
  return () => {
    if (hadChecker) host[FEATURE_FLAG_CHECKER_KEY] = checker;
    else delete host[FEATURE_FLAG_CHECKER_KEY];
    if (!saved || !gates) {
      delete host[REGISTRY_KEY];
      return;
    }
    host[REGISTRY_KEY] = saved;
    saved.gates.clear();
    for (const [key, gate] of gates) saved.gates.set(key, { ...gate });
    saved.cache.clear();
  };
}
