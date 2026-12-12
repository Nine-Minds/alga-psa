/**
 * One value per process, shared by every copy of the module that declares it.
 *
 * Next builds separate module instances for startup code and for server actions, so a provider or
 * hook registered at boot is invisible to a plain module variable read from an action. Declare the
 * store with a slot instead:
 *
 *   const providers = globalSlot('alga.tickets.listViewProviders', () => new Map<string, Provider>());
 *   providers().set(id, provider);
 *
 * Returns an accessor; `create` runs on first access only. `key` must be unique across the repo
 * (`alga.<package>.<name>`): two declarations with the same key share the value.
 */
export function globalSlot<T extends object>(key: string, create: () => T): () => T {
  const symbol = Symbol.for(key);
  return () => {
    const host = globalThis as unknown as Record<symbol, T | undefined>;
    return (host[symbol] ??= create());
  };
}
