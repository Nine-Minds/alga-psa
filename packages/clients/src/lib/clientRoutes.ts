/**
 * Builds the deep-link URL to open a client's editable Details focus view
 * directly instead of landing on the Client Command Center dashboard.
 */
export function getClientEditHref(clientId: string): string {
  return `/msp/clients/${clientId}?tab=details`;
}
