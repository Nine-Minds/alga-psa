import { randomBytes } from 'node:crypto';

export function buildSecretName(inboundWebhookId: string, kind: string): string {
  return `inbound_webhook_${inboundWebhookId}_${kind}`;
}

export function buildSecretVaultPath(secretName: string): string {
  return `inbound-webhooks/${secretName}`;
}

export function getSecretNameFromVaultPath(vaultPath: string): string {
  return vaultPath.split('/').filter(Boolean).at(-1) ?? vaultPath;
}

export function generateWebhookSecret(): string {
  return randomBytes(32).toString('base64url');
}
