/**
 * Xero's API rate limits: https://developer.xero.com/documentation/guides/oauth2/limits
 * Per tenant: 5 in progress, 60 a minute, 1,000 (free plans) or 5,000 (paid) a
 * day. Per app across tenants: 10,000 a minute. Fixed windows.
 *
 * Not documented, chosen here: the `X-Rate-Limit-Problem` values, that a refused
 * call consumes nothing, and when a window starts (with its first call).
 */
export interface XeroRateLimits {
  concurrent: number;
  minute: number;
  day: number;
  appMinute: number;
  /** Holds each response so that a test can make calls overlap. */
  responseDelayMs: number;
}

export const DEFAULT_RATE_LIMITS: XeroRateLimits = {
  concurrent: 5, minute: 60, day: 5000, appMinute: 10_000, responseDelayMs: 0,
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export type RateLimitOutcome =
  | { allowed: true; headers: Record<string, string>; release: () => void }
  | { allowed: false; headers: Record<string, string>; problem: 'concurrent' | 'minute' | 'day' | 'appminute' };

export class XeroRateLimiter {
  limits: XeroRateLimits = { ...DEFAULT_RATE_LIMITS };
  private windows = new Map<string, { start: number; used: number }>();
  private inProgress = new Map<string, number>();

  constructor(private readonly nowMs: () => number) {}

  reset(): void {
    this.limits = { ...DEFAULT_RATE_LIMITS };
    this.windows.clear();
    this.inProgress.clear();
  }

  private window(key: string, length: number) {
    const now = this.nowMs();
    const current = this.windows.get(key);
    if (current && now - current.start < length) return current;
    const fresh = { start: now, used: 0 };
    this.windows.set(key, fresh);
    return fresh;
  }

  acquire(clientId: string, tenantId: string): RateLimitOutcome {
    const tenant = JSON.stringify([clientId, tenantId]);
    const minute = this.window(`minute:${tenant}`, MINUTE_MS);
    const day = this.window(`day:${tenant}`, DAY_MS);
    const app = this.window(`app:${clientId}`, MINUTE_MS);
    const remaining = () => ({
      'X-DayLimit-Remaining': String(Math.max(0, this.limits.day - day.used)),
      'X-MinLimit-Remaining': String(Math.max(0, this.limits.minute - minute.used)),
      'X-AppMinLimit-Remaining': String(Math.max(0, this.limits.appMinute - app.used)),
    });
    const refuse = (problem: 'concurrent' | 'minute' | 'day' | 'appminute', retry?: { start: number; length: number }) => ({
      allowed: false as const,
      problem,
      headers: {
        ...remaining(),
        'X-Rate-Limit-Problem': problem,
        // Documented for the minute and daily limits only.
        ...(retry ? { 'Retry-After': String(Math.max(1, Math.ceil((retry.start + retry.length - this.nowMs()) / 1000))) } : {}),
      },
    });
    const running = this.inProgress.get(tenant) ?? 0;
    if (running >= this.limits.concurrent) return refuse('concurrent');
    if (day.used >= this.limits.day) return refuse('day', { start: day.start, length: DAY_MS });
    if (minute.used >= this.limits.minute) return refuse('minute', { start: minute.start, length: MINUTE_MS });
    if (app.used >= this.limits.appMinute) return refuse('appminute', { start: app.start, length: MINUTE_MS });
    minute.used += 1;
    day.used += 1;
    app.used += 1;
    this.inProgress.set(tenant, running + 1);
    let released = false;
    return {
      allowed: true,
      headers: remaining(),
      release: () => {
        if (released) return;
        released = true;
        this.inProgress.set(tenant, Math.max(0, (this.inProgress.get(tenant) ?? 1) - 1));
      },
    };
  }
}
