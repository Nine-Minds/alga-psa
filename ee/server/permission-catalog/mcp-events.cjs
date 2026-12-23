/**
 * MCP event subscriptions. Declared as an Enterprise contribution to the shared
 * catalog (server/migrations/utils/permissions/catalog.cjs) because the MCP
 * server only exists there. Existing tenants get it from migration 20261221100300.
 */
const admin = ['msp:Admin'];

module.exports = [
  { resource: 'mcp_event', action: 'subscribe', msp: true, client: false, description: 'Subscribe MCP clients to ticket events', products: ['algadesk', 'psa', 'co_managed'], defaultGrants: { algadesk: admin, psa: admin, co_managed: admin } },
];
