// EE implementation surface for the remote MCP server + governance.
// Resolves to ee/server/src/lib/mcp/* via the @ee alias in EE builds.
export { handleMcpJsonRpc } from '@ee/lib/mcp/jsonRpcServer';
export { resolvePublicBaseUrl } from '@ee/lib/mcp/baseUrl';
export {
  createAgent,
  listAgents,
  setAgentActive,
  deleteAgent,
  addTrustedIdp,
  listTrustedIdps,
  listAllActiveIssuers,
  listAssignableRoles,
  getIdpSuggestions,
} from '@ee/lib/mcp/agents';
export { isUsableAudience, MISSING_AUDIENCE_MESSAGE } from '@ee/lib/mcp/audience';
export { exportAgentAudit } from '@ee/lib/mcp/agentAudit';
export { authenticateMcpAdmin } from '@ee/lib/mcp/adminAuth';
export {
  buildConnectAuthUrl,
  completeConnectCallback,
  listPlatformProviders,
} from '@ee/lib/mcp/connectOAuth';
export type { PlatformProvider, ConnectIdentity, ConnectStart, ConnectProvider } from '@ee/lib/mcp/connectOAuth';

// OAuth 2.1 Authorization Server (plan 2026-06-27-mcp-authorization-server).
export {
  buildAuthServerMetadata,
  prepareAuthorize,
  completeAuthorize,
  handleToken,
  handleRevoke,
} from '@ee/lib/mcp/oauth/authServer';
export type { AuthorizePlan, AuthorizeDecision, TokenResult } from '@ee/lib/mcp/oauth/authServer';
export { getPublicJwks } from '@ee/lib/mcp/oauth/keys';
export { mcpResource } from '@ee/lib/mcp/oauth/tokens';
export { listConnectedClients, listTenantConnections } from '@ee/lib/mcp/oauth/clients';
export type { TenantMcpConnection } from '@ee/lib/mcp/oauth/clients';
export { adminRevokeGrant, revokeGrant } from '@ee/lib/mcp/oauth/grants';
export { checkMcpEventOwnerAccess } from '@ee/lib/mcp/events/access';
export { getMcpEventsSettings, setMcpEventsEnabled } from '@ee/lib/mcp/events/settings';
export { describeMcpSubscriptionOwners } from '@ee/lib/mcp/events/owners';
export type { McpSubscriptionOwnerNames } from '@ee/lib/mcp/events/owners';
