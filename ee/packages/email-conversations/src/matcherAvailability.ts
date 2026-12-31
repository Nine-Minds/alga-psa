type MatcherAvailability = (tenant: string) => boolean | Promise<boolean>;

const key = Symbol.for('alga-psa.email-conversations.matcher-availability');
const registry = globalThis as typeof globalThis & { [key]?: MatcherAvailability };

/** The inbound matcher registers its availability during composition. */
export function registerEmailConversationMatcherAvailability(available: MatcherAvailability): () => void {
  registry[key] = available;
  return () => {
    if (registry[key] === available) delete registry[key];
  };
}

export async function hasEmailConversationMatcher(tenant: string): Promise<boolean> {
  return await registry[key]?.(tenant) === true;
}
