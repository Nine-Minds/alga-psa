import { randomBytes } from 'node:crypto';

const MIGRATED_PREFIX = 'trmm2_';

export function createTacticalWebhookSecret(): string {
  return MIGRATED_PREFIX + randomBytes(24).toString('hex');
}

export function isMigratedTacticalWebhookSecret(secret: string): boolean {
  return /^trmm2_[0-9a-f]{48}$/.test(secret);
}
