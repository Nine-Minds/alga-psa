#!/usr/bin/env -S npx tsx
import { pathToFileURL } from 'node:url';
import type { ISecretProvider } from '../packages/core/src/lib/secrets/ISecretProvider';
import * as tacticalShared from '../packages/integrations/src/lib/rmm/tacticalrmm/shared';
import * as tacticalSecrets from '../packages/integrations/src/lib/rmm/tacticalrmm/webhookSecret';

// tsx loads the integrations package as CommonJS. Its exports are then on the namespace's default.
const { TACTICAL_WEBHOOK_SECRET } = 'default' in tacticalShared
  ? tacticalShared.default as typeof tacticalShared
  : tacticalShared;
const { createTacticalWebhookSecret, isMigratedTacticalWebhookSecret } = 'default' in tacticalSecrets
  ? tacticalSecrets.default as typeof tacticalSecrets
  : tacticalSecrets;

type Mode = 'rotate' | 'invalidate';
type Options = { apply: boolean; mode: Mode };
type TenantSecrets = Pick<ISecretProvider, 'getTenantSecret' | 'setTenantSecret' | 'deleteTenantSecret'>;

export function parseRotationArgs(args: string[]): Options {
  let apply = false;
  let mode: Mode | undefined;
  for (const arg of args) {
    if (arg === '--apply' && !apply) {
      apply = true;
    } else if (!mode && (arg === '--rotate' || arg === '--invalidate')) {
      mode = arg === '--rotate' ? 'rotate' : 'invalidate';
    } else {
      throw new Error('Usage: rotate-tactical-webhook-secrets.ts [--rotate | --invalidate] [--apply]');
    }
  }
  return { apply, mode: mode ?? 'rotate' };
}

export async function rotateTacticalWebhookSecrets(
  tenantIds: Iterable<string>,
  secrets: TenantSecrets,
  options: Options,
  report: (message: string) => void
): Promise<number> {
  let failures = 0;
  for (const tenant of new Set(tenantIds)) {
    try {
      const current = await secrets.getTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET);
      if (!current || (options.mode === 'rotate' && isMigratedTacticalWebhookSecret(current))) continue;
      if (!options.apply) {
        report(`${tenant}: would ${options.mode}`);
        continue;
      }
      if (options.mode === 'invalidate') {
        await secrets.deleteTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET);
        if (await secrets.getTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET)) {
          throw new Error('Webhook secret still resolves');
        }
      } else {
        const replacement = createTacticalWebhookSecret();
        await secrets.setTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET, replacement);
        if (await secrets.getTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET) !== replacement) {
          throw new Error('Replacement did not resolve');
        }
      }
      report(`${tenant}: ${options.mode === 'rotate' ? 'rotated' : 'invalidated'}`);
    } catch {
      failures++;
      report(`${tenant}: failed`);
    }
  }
  return failures;
}

async function main() {
  const options = parseRotationArgs(process.argv.slice(2));
  const { getAdminConnection, destroyAdminConnection } = await import('@alga-psa/db/admin');
  const { getSecretProviderInstance } = await import('@alga-psa/core/secrets');
  try {
    const db = await getAdminConnection();
    const tenants = await db('tenants').pluck<string[]>('tenant');
    const secrets = await getSecretProviderInstance();
    const failures = await rotateTacticalWebhookSecrets(tenants, secrets, options, console.log);
    if (failures) process.exitCode = 1;
  } finally {
    await destroyAdminConnection();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Tactical webhook rotation could not complete. Check arguments, database access and the secret backend.');
    process.exitCode = 1;
  });
}
