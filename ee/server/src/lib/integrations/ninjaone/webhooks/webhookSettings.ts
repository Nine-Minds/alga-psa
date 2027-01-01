export function normalizeNinjaOneSettings(settings: unknown): Record<string, unknown> {
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return {};
    }
  }
  if (!settings || typeof settings !== 'object') return {};
  const prototype = Object.getPrototypeOf(settings);
  return prototype === null || prototype === Object.prototype ? settings as Record<string, unknown> : {};
}

export function getNinjaOneWebhookSecret(settings: unknown): string | null {
  const normalized = normalizeNinjaOneSettings(settings);
  const secret = Object.hasOwn(normalized, 'webhookSecret') ? normalized.webhookSecret : null;
  return typeof secret === 'string' && secret.trim() ? secret : null;
}
