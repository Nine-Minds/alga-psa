/**
 * F032: the user-facing calendar provider update may only write the provider's own app registration
 * and target calendar. Everything the adapters and webhook processor own (OAuth tokens, token expiry,
 * delta/sync links, webhook ids/tokens/urls, pubsub state) is dropped here, before the service sees it.
 * Default-deny: unknown keys are dropped too. Trusted adapter/maintenance code calls
 * CalendarProviderService.updateProvider directly and is unaffected.
 */
const USER_WRITABLE_VENDOR_COLUMNS: Record<string, string> = {
  clientId: 'client_id',
  client_id: 'client_id',
  clientSecret: 'client_secret',
  client_secret: 'client_secret',
  tenantId: 'tenant_id',
  tenant_id: 'tenant_id',
  projectId: 'project_id',
  project_id: 'project_id',
  calendarId: 'calendar_id',
  calendar_id: 'calendar_id',
};

export function pickUserWritableVendorConfig(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const column = Object.prototype.hasOwnProperty.call(USER_WRITABLE_VENDOR_COLUMNS, key)
      ? USER_WRITABLE_VENDOR_COLUMNS[key]
      : undefined;
    if (column && value !== undefined) picked[column] = value;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}
