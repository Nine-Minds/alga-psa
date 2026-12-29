import { globalSlot } from '@alga-psa/core/globalSlot';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { listLegacyStripeWebhookTenants } from './stripeWebhookEvents';

const MAX_TENANTS = 128;
const REFRESH_MS = 30_000;
const MAX_SNAPSHOT_AGE_MS = 90_000;
const SECRET_NAME = 'stripe_payment_webhook_secret';

interface Key {
  tenantId: string | null;
  secret: string;
  source: 'tenant' | 'platform';
}

interface Keyring {
  version: number;
  loadedAt: number;
  keys: Key[];
  tenantKeysUnavailable: boolean;
}

interface State {
  version: number;
  snapshotVersion: number;
  snapshot?: Keyring;
  inFlight?: Promise<void>;
  timer?: NodeJS.Timeout;
}

const state = globalSlot<State>('alga.payments.legacyStripeWebhookKeyring', () => ({ version: 0, snapshotVersion: 0 }));

export function getLegacyStripeKeyring(): Keyring | undefined {
  const snapshot = state().snapshot;
  if (snapshot && Date.now() - snapshot.loadedAt < MAX_SNAPSHOT_AGE_MS) return snapshot;
}

export function refreshLegacyStripeKeyring(): Promise<void> {
  if (process.env.STRIPE_LEGACY_PAYMENTS_RETIRED === 'true') return Promise.resolve();
  if (!state().inFlight) {
    const version = state().version;
    state().inFlight = (async () => {
      const provider = await getSecretProviderInstance();
      const platformSecret = await provider.getAppSecret(SECRET_NAME) || await provider.getAppSecret('stripe_webhook_secret');
      const tenantKeys: Key[] = [];
      let tenantKeysUnavailable = false;
      try {
        const tenants = await listLegacyStripeWebhookTenants(MAX_TENANTS + 1);
        if (tenants.length > MAX_TENANTS) {
          logger.error('[Stripe Payment Webhook] Legacy Stripe keyring tenant capacity exceeded', {
            capacity: MAX_TENANTS,
            minimumEligibleTenants: tenants.length,
          });
          tenantKeysUnavailable = true;
        } else {
          let missingKeys = 0;
          // Bound backend concurrency independently of the total keyring capacity.
          for (let offset = 0; offset < tenants.length; offset += 8) {
            const batch = tenants.slice(offset, offset + 8);
            const secrets = await Promise.allSettled(batch.map(tenant => provider.getTenantSecret(tenant, SECRET_NAME)));
            secrets.forEach((result, index) => {
              if (result.status === 'rejected') tenantKeysUnavailable = true;
              else if (result.value) tenantKeys.push({ tenantId: batch[index], secret: result.value, source: 'tenant' });
              else missingKeys++;
            });
          }
          if (missingKeys) logger.warn('[Stripe Payment Webhook] Legacy-eligible tenants have no signing key', { missingKeys });
          if (tenantKeysUnavailable) logger.error('[Stripe Payment Webhook] Could not resolve all legacy tenant signing keys');
        }
      } catch {
        logger.error('[Stripe Payment Webhook] Could not discover legacy tenant eligibility');
        tenantKeysUnavailable = true;
      }

      if (state().version !== version) return;
      // Include resolved keys in the uniqueness check even if another tenant's
      // key failed to load and the tenant set cannot be published.
      const keys: Key[] = [];
      const owners = new Set<string>();
      if (platformSecret) keys.push({ tenantId: null, secret: platformSecret, source: 'platform' });
      for (const key of [...keys, ...tenantKeys]) {
        if (owners.has(key.secret)) {
          state().snapshot = undefined;
          logger.error('[Stripe Payment Webhook] Legacy Stripe signing secrets must be unique');
          return;
        }
        owners.add(key.secret);
      }
      if (!tenantKeysUnavailable) keys.unshift(...tenantKeys);
      state().snapshot = { version: ++state().snapshotVersion, loadedAt: Date.now(), keys, tenantKeysUnavailable };
    })().catch(() => {
      logger.error('[Stripe Payment Webhook] Could not refresh legacy keyring');
    }).finally(() => {
      state().inFlight = undefined;
      if (state().version !== version) void refreshLegacyStripeKeyring();
    });
  }
  return state().inFlight!;
}

export function invalidateLegacyStripeKeyring(): void {
  state().version++;
  state().snapshot = undefined;
  if (state().timer) void refreshLegacyStripeKeyring();
}

export async function startLegacyStripeKeyring(): Promise<void> {
  if (process.env.NEXT_PUBLIC_EDITION !== 'enterprise' ||
      process.env.STRIPE_LEGACY_PAYMENTS_RETIRED === 'true') return;
  const keyringState = state();
  if (!keyringState.timer) {
    keyringState.timer = setInterval(() => void refreshLegacyStripeKeyring(), REFRESH_MS);
    keyringState.timer.unref();
  }
  await refreshLegacyStripeKeyring();
}
