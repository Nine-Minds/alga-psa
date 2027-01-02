import { XeroWireError } from './core';

/**
 * https://developer.xero.com/documentation/guides/idempotent-requests/idempotency
 *
 * POST, PUT and PATCH only. Responses, errors included, are kept for six minutes
 * from the first call. Keys belong to the app; reusing one with a different URL,
 * body or method is a 400, as is a key over 128 characters.
 *
 * Not documented: whether the tenant is part of "a different request". The same
 * request for another tenant is processed on its own here.
 */
export const IDEMPOTENCY_TTL_MS = 6 * 60 * 1000;
const MAX_KEY_LENGTH = 128;

export interface IdempotentResponse { status: number; body: unknown }
interface Entry extends IdempotentResponse { fingerprint: string; at: number }

const refused = (detail: string) => new XeroWireError(400, { Type: null, Title: 'Bad Request', Status: 400, Detail: detail });

export class XeroIdempotencyCache {
  /** app and key, then tenant. */
  private entries = new Map<string, Map<string, Entry>>();

  constructor(private readonly nowMs: () => number) {}

  reset(): void {
    this.entries.clear();
  }

  run(
    request: { clientId: string; tenantId: string; key: string | undefined; fingerprint: string },
    execute: () => IdempotentResponse,
  ): IdempotentResponse {
    const { clientId, tenantId, key, fingerprint } = request;
    if (!key) return execute();
    if (key.length > MAX_KEY_LENGTH) {
      throw refused(`Idempotency Key: ${key} with length ${key.length} is too long.`);
    }
    const id = JSON.stringify([clientId, key]);
    const tenants = this.entries.get(id) ?? new Map<string, Entry>();
    for (const [tenant, entry] of tenants) {
      if (this.nowMs() - entry.at >= IDEMPOTENCY_TTL_MS) tenants.delete(tenant);
    }
    if ([...tenants.values()].some((entry) => entry.fingerprint !== fingerprint)) {
      throw refused(`Idempotency Key: ${key} is used with a different request.`);
    }
    const saved = tenants.get(tenantId);
    if (saved) return saved;
    const { status, body } = execute();
    tenants.set(tenantId, { fingerprint, at: this.nowMs(), status, body: structuredClone(body) });
    this.entries.set(id, tenants);
    return { status, body };
  }
}
