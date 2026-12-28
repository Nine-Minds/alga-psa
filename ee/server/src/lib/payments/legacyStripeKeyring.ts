import { globalSlot } from '@alga-psa/core/globalSlot';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';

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
      const knex = await getAdminConnection();
      const rows = await tenantDb(knex, 'stripe-keyring')
        .unscoped('payment_provider_configs', 'refresh the legacy Stripe keyring outside request processing')
        .where({ provider_type: 'stripe', is_enabled: true })
        .distinct('tenant')
        .limit(MAX_TENANTS + 1);
      if (rows.length > MAX_TENANTS) throw new Error('Legacy Stripe keyring tenant capacity exceeded');

      const provider = await getSecretProviderInstance();
      const keys: Key[] = [];
      const owners = new Set<string>();
      const add = (tenantId: string | null, secret: string | undefined | null) => {
        if (!secret) return;
        if (owners.has(secret)) throw new Error('Legacy Stripe signing secrets must be unique');
        owners.add(secret);
        keys.push({ tenantId, secret, source: tenantId ? 'tenant' : 'platform' });
      };
      // Bound backend concurrency independently of the total keyring capacity.
      for (let offset = 0; offset < rows.length; offset += 8) {
        const batch = rows.slice(offset, offset + 8);
        const secrets = await Promise.all(batch.map(({ tenant }) => provider.getTenantSecret(tenant, SECRET_NAME)));
        batch.forEach(({ tenant }, index) => add(tenant, secrets[index]));
      }
      add(null, await provider.getAppSecret(SECRET_NAME) || await provider.getAppSecret('stripe_webhook_secret'));

      if (state().version === version) {
        state().snapshot = { version: ++state().snapshotVersion, loadedAt: Date.now(), keys };
      }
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
