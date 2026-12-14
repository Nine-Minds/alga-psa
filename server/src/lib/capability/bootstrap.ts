import { cache } from 'react';
import {
  capabilityAdmitBootstrapKey,
  capabilityServedBootstrapKey,
  evaluateCapability,
  type CapabilityKey,
} from '@alga-psa/core/capability';

export type CapabilityBootstrap = Record<string, boolean>;

const CAPABILITIES: readonly CapabilityKey[] = ['co-managed', 'co-managed-seat'];

/**
 * Server-evaluated values for `PostHogProvider initialFeatureFlags`:
 * `capability:<key>` (served) and `capability:<key>:admit` (admitted), which
 * `useCapability` reads. The browser never decides a capability itself.
 *
 * No rollout flag is bootstrapped: neither capability carries one any more, and
 * the Timeline that read 2.0's flag directly now ships to every tenant. A gate
 * that takes a flag again gets its value from the gate, not from here.
 *
 * Deduplicated per request with React `cache`. Anonymous requests get `{}`.
 */
export const resolveCapabilityBootstrap = cache(async (tenantId: string | null): Promise<CapabilityBootstrap> => {
  if (!tenantId) return {};
  const out: CapabilityBootstrap = {};

  const capabilities = await Promise.all(
    CAPABILITIES.map(async (capability): Promise<Array<[string, boolean]> | null> => {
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
