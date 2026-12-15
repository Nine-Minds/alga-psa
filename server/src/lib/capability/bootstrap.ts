import { cache } from 'react';
import {
  capabilityAdmitBootstrapKey,
  capabilityServedBootstrapKey,
  CAPABILITY_KEYS,
  evaluateCapability,
} from '@alga-psa/core/capability';

export type CapabilityBootstrap = Record<string, boolean>;

/**
 * Server-evaluated values for `PostHogProvider initialFeatureFlags`:
 * `capability:<key>` (served) and `capability:<key>:admit` (admitted), which
 * `useCapability` reads. The browser never decides a capability itself.
 *
 * No rollout flag is bootstrapped: a gate's flag value comes from the gate, not from
 * here, so the browser never sees the raw flag.
 *
 * Every registered capability is included (`CAPABILITY_KEYS`), each decided by one
 * `evaluateCapability`. Deduplicated per request with React `cache`. Anonymous requests get `{}`.
 */
export const resolveCapabilityBootstrap = cache(async (tenantId: string | null): Promise<CapabilityBootstrap> => {
  if (!tenantId) return {};
  const out: CapabilityBootstrap = {};

  const capabilities = await Promise.all(
    CAPABILITY_KEYS.map(async (capability): Promise<Array<[string, boolean]> | null> => {
      try {
        const decision = await evaluateCapability(capability, tenantId);
        return [
          [capabilityServedBootstrapKey(capability), decision.served],
          [capabilityAdmitBootstrapKey(capability), decision.admitted],
        ];
      } catch (error) {
        // The root layout must never fail because of a capability; omit the key
        // and the browser fails closed (resolved: false).
        console.error(`capability bootstrap: ${capability} unavailable`, error);
        return null;
      }
    }),
  );
  for (const entries of capabilities) for (const [key, value] of entries ?? []) out[key] = value;

  return out;
});
