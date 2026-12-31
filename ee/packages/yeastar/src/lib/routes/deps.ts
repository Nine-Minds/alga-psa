import type { CanonicalCallRecord } from '@alga-psa/telephony/types';
import type { YeastarCallStateEvent } from '../events';

/**
 * Server-only primitives injected into the EE Yeastar route handler. The route
 * file under server/ wires the real implementations (inbound-webhook tenant
 * resolver, rate limiter, provider-availability helper, job enqueues); the
 * handler stays unit-testable against fakes.
 */
export interface YeastarRouteDeps {
  resolveTenantSlug(slug: string): Promise<string | null>;
  checkRateLimit(tenantId: string): Promise<boolean>;
  getProviderAvailability(tenantId: string): Promise<{ enabled: boolean; message?: string }>;
  enqueueCanonicalCall(input: { tenantId: string; record: CanonicalCallRecord }): Promise<void>;
  enqueueCallEvent(input: { tenantId: string; event: YeastarCallStateEvent }): Promise<void>;
  /** Daily extension refresh, enqueued opportunistically from a delivery. */
  enqueueExtensionRefresh(input: { tenantId: string }): Promise<void>;
}
