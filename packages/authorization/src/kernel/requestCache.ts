import type { AuthorizationRequestCache } from './contracts';

export class RequestLocalAuthorizationCache implements AuthorizationRequestCache {
  private readonly values = new Map<string, unknown>();
  private readonly pending = new Map<string, Promise<unknown>>();

  async getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<T> {
    if (this.values.has(key)) {
      return this.values.get(key) as T;
    }

    const existingLoad = this.pending.get(key);
    if (existingLoad) return existingLoad as Promise<T>;

    // Share the in-flight lookup with concurrent evaluations in this request.
    const load = Promise.resolve().then(loader);
    this.pending.set(key, load);
    try {
      const value = await load;
      this.values.set(key, value);
      return value;
    } finally {
      // A failure reaches all waiters. A later lookup can retry.
      this.pending.delete(key);
    }
  }

  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }

  set<T>(key: string, value: T): void {
    this.values.set(key, value);
  }
}

export function getRequestCache(cache?: AuthorizationRequestCache): AuthorizationRequestCache {
  return cache ?? new RequestLocalAuthorizationCache();
}
