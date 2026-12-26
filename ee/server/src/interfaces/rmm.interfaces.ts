/**
 * RMM (Remote Monitoring and Management) Integration Interfaces
 *
 * These interfaces define the data structures for RMM integrations,
 * currently supporting NinjaOne with extensibility for other providers.
 */

import type { RmmRemoteConnectionType } from '@alga-psa/integrations/lib/rmm/connectionTypes';

// One definition of the remote connection types, owned by the connection-type registry.
export type { RmmRemoteConnectionType, KnownRmmRemoteConnectionType } from '@alga-psa/integrations/lib/rmm/connectionTypes';

// Provider types
// LEVERAGE: pattern rmm-provider-union — RmmProvider is duplicated in three files; every new provider edits all of them
export type RmmProvider = 'ninjaone' | 'tacticalrmm' | 'xcitium' | 'tanium' | 'levelio' | 'unifi' | 'datto' | 'connectwise_automate' | 'huntress' | 'action1';
export type RmmSyncStatus = 'pending' | 'syncing' | 'completed' | 'error';
export type RmmAlertSeverity = 'critical' | 'major' | 'moderate' | 'minor' | 'none';
export type RmmAlertStatus = 'active' | 'acknowledged' | 'resolved' | 'auto_resolved';
export type RmmAgentStatus = 'online' | 'offline' | 'overdue' | 'unknown';

// Core RMM Integration
export interface RmmIntegration {
  tenant: string;
  integration_id: string;
  provider: RmmProvider;
  instance_url?: string;
  is_active: boolean;
  connected_at?: string;
  last_sync_at?: string;
  last_full_sync_at?: string;
  last_incremental_sync_at?: string;
  sync_status?: RmmSyncStatus;
  sync_error?: string;
  settings: RmmIntegrationSettings;
  created_at: string;
  updated_at: string;
}

export interface RmmCommonIntegrationSettings {
  sync_interval_minutes?: number;
  webhook_enabled?: boolean;
  webhook_secret?: string;
  auto_create_assets?: boolean;
  auto_sync_organizations?: boolean;
  default_asset_status?: string;
}

export interface NinjaOneRmmProviderSettings {
  instance_region?: string;
}

export interface TacticalRmmProviderSettings {
  auth_mode?: 'api_key' | 'token';
}

export interface TaniumRmmProviderSettings {
  gateway_url?: string;
  persona_name?: string;
  use_asset_api_fallback?: boolean;
}

export interface RmmProviderConfigurationPayload {
  ninjaone?: NinjaOneRmmProviderSettings;
  tacticalrmm?: TacticalRmmProviderSettings;
  tanium?: TaniumRmmProviderSettings;
  datto?: Record<string, unknown>;
  connectwise_automate?: Record<string, unknown>;
}

export interface RmmIntegrationSettings extends RmmCommonIntegrationSettings {
  provider_settings?: RmmProviderConfigurationPayload;
  // Backward-compatibility bridge for existing NinjaOne rows while migration proceeds.
  ninja_instance_region?: string;
  [key: string]: unknown;
}

// Organization Mapping
export interface RmmOrganizationMapping {
  tenant: string;
  mapping_id: string;
  integration_id: string;
  external_organization_id: string;
  external_organization_name?: string;
  client_id?: string;
  default_contact_id?: string | null;
  /** FR-D3: off | suggest | auto — what sync does with the signed-in user. */
  contact_assignment_mode?: 'off' | 'suggest' | 'auto';
  /** F090: the profile this organization's alert tickets are attributed to. */
  billing_profile_id?: string | null;
  auto_sync_assets: boolean;
  auto_create_tickets?: boolean;
  last_synced_at?: string;
  metadata?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
  // Joined data
  company_name?: string;
}

// Alerts
export interface RmmAlert {
  tenant: string;
  alert_id: string;
  integration_id: string;
  external_alert_id: string;
  external_device_id?: string;
  asset_id?: string;
  severity: string;
  priority?: string;
  activity_type: string;
  status_code?: string; // NinjaOne status code
  status: string;
  message?: string;
  source_data?: string | Record<string, unknown>;
  ticket_id?: string;
  auto_ticket_created?: boolean;
  triggered_at: string;
  acknowledged_at?: string;
  acknowledged_by?: string;
  resolved_at?: string;
  resolved_by?: string;
  created_at?: string;
  updated_at?: string;
  // Joined data
  asset_name?: string;
  ticket_title?: string;
}

// Alert Rules
export interface RmmAlertRule {
  tenant: string;
  rule_id: string;
  integration_id: string;
  name: string;
  description?: string;
  is_active: boolean;
  priority_order: number;
  conditions: RmmAlertRuleConditions | string;
  actions: RmmAlertRuleActions | string;
  created_at?: string;
  updated_at?: string;
}

// Alert Rule Conditions (stored as JSONB)
export interface RmmAlertRuleConditions {
  severities?: string[];
  activityTypes?: string[];
  organizationIds?: string[];
  statusCodes?: string[];
  keywords?: string[];
}

// Alert Rule Actions (stored as JSONB)
export interface RmmAlertRuleActions {
  createTicket?: boolean;
  ticketPriority?: string;
  assignToChannel?: string;
  assignToUser?: string;
  notifyUsers?: string[];
  addToBoard?: string;
  webhookUrl?: string;
  customFields?: Record<string, unknown>;
}

export interface RmmAlertRuleTicketTemplate {
  title_template?: string;
  description_template?: string;
  tags?: string[];
}

// Extended Asset Fields (for augmenting existing Asset interface)
export interface RmmAssetFields {
  rmm_provider?: RmmProvider;
  rmm_device_id?: string;
  rmm_organization_id?: string;
  agent_status?: RmmAgentStatus;
  last_seen_at?: string;
  last_rmm_sync_at?: string;
}

export interface RmmWorkstationFields {
  agent_version?: string;
  antivirus_status?: string;
  antivirus_product?: string;
  last_reboot_at?: string;
  pending_patches?: number;
  failed_patches?: number;
  last_patch_scan_at?: string;
  system_info?: Record<string, unknown>;
}

/**
 * Cached RMM live data fields stored on workstation_assets/server_assets
 * These fields are populated during sync and cached for instant page load.
 * @see ee/docs/plans/asset-detail-view-enhancement.md §1.2
 */
export interface RmmWorkstationCacheFields {
  current_user: string | null;
  uptime_seconds: number | null;
  lan_ip: string | null;
  wan_ip: string | null;
  cpu_utilization_percent: number | null;
  memory_usage_percent: number | null;
  memory_used_gb: number | null;
  disk_usage: RmmStorageInfo[] | null;
  pending_os_patches: number | null;
  pending_software_patches: number | null;
}

export interface RmmServerCacheFields extends RmmWorkstationCacheFields {
  // Server-specific fields inherit all workstation fields
  // cpu_usage_percent is different naming from workstation (cpu_utilization_percent)
  cpu_usage_percent: number | null;
}

/**
 * Storage info structure for cached disk usage data
 * Matches the structure populated during NinjaOne sync
 */
export interface RmmStorageInfo {
  name: string;
  total_gb: number;
  /** Absent when the provider reports capacity only (e.g. Level.io `disks`). */
  free_gb?: number | null;
  /** Absent when free space is unknown; never substitute 0. */
  utilization_percent?: number | null;
}

export interface RmmServerFields extends RmmWorkstationFields {
  disk_usage?: RmmDiskUsage[];
  cpu_usage_percent?: number;
  memory_usage_percent?: number;
}

export interface RmmDiskUsage {
  drive: string;
  total_gb: number;
  used_gb: number;
  free_gb: number;
  percent_used: number;
}

// Request/Response interfaces
export interface CreateRmmIntegrationRequest {
  provider: RmmProvider;
  instance_url?: string;
  settings?: Partial<RmmIntegrationSettings>;
}

export interface UpdateRmmIntegrationRequest {
  instance_url?: string;
  is_active?: boolean;
  settings?: Partial<RmmIntegrationSettings>;
}

export interface CreateRmmOrganizationMappingRequest {
  integration_id: string;
  external_organization_id: string;
  external_organization_name?: string;
  company_id?: string;
  auto_sync_assets?: boolean;
  auto_create_tickets?: boolean;
}

export interface UpdateRmmOrganizationMappingRequest {
  company_id?: string;
  auto_sync_assets?: boolean;
  auto_create_tickets?: boolean;
}

export interface CreateRmmAlertRuleRequest {
  integration_id: string;
  name: string;
  description?: string;
  is_active?: boolean;
  priority_order?: number;
  severity_filter?: string[];
  source_type_filter?: string[];
  alert_class_filter?: string[];
  organization_filter?: string[];
  message_pattern?: string;
  create_ticket?: boolean;
  ticket_channel_id?: string;
  ticket_priority?: string;
  assigned_user_id?: string;
  ticket_template?: RmmAlertRuleTicketTemplate;
  auto_resolve_ticket?: boolean;
}

export interface UpdateRmmAlertRuleRequest extends Partial<CreateRmmAlertRuleRequest> {
  rule_id: string;
}

// Query parameters
export interface RmmAlertQueryParams {
  status?: RmmAlertStatus | RmmAlertStatus[];
  severity?: RmmAlertSeverity | RmmAlertSeverity[];
  asset_id?: string;
  has_ticket?: boolean;
  from_date?: string;
  to_date?: string;
  page?: number;
  limit?: number;
}

export interface RmmOrganizationQueryParams {
  integration_id?: string;
  mapped_only?: boolean;
  unmapped_only?: boolean;
  page?: number;
  limit?: number;
}

// List responses
export interface RmmAlertListResponse {
  alerts: RmmAlert[];
  total: number;
  page: number;
  limit: number;
}

export interface RmmOrganizationListResponse {
  organizations: RmmOrganizationMapping[];
  total: number;
  page: number;
  limit: number;
}

// Sync status
export interface RmmSyncResult {
  success: boolean;
  provider?: RmmProvider;
  sync_type: 'full' | 'incremental' | 'organizations' | 'devices' | 'alerts';
  started_at: string;
  completed_at?: string;
  items_processed: number;
  items_created: number;
  items_updated: number;
  items_deleted?: number;
  items_failed: number;
  errors?: string[];
  /** UniFi multi-key: per-credential outcome (labels only, never key material). */
  credentials?: Array<{ label: string; status: string; consolesReached: number }>;
  /** UniFi multi-key: consoles no configured key can reach. */
  unreachableConsoles?: Array<{ hostId: string; name: string; suggestedAction: string }>;
}

// Connection status for UI
export interface RmmConnectionStatus {
  provider: RmmProvider;
  is_connected: boolean;
  is_active: boolean;
  /**
   * Credentials are stored (is_connected) but the OAuth token can no longer be
   * refreshed — the integration needs to be re-authorized. Surfaced so the UI can
   * prompt a reconnect instead of showing a misleading "Connected" badge.
   */
  reconnect_required?: boolean;
  /**
   * NinjaOne only: the integration is active but has no webhook secret or was
   * never registered, so reconnecting is needed to receive webhooks.
   */
  webhook_setup_required?: boolean;
  instance_url?: string;
  connected_at?: string;
  last_sync_at?: string;
  sync_status?: RmmSyncStatus;
  sync_error?: string;
  organization_count?: number;
  device_count?: number;
  active_alert_count?: number;
}

// Remote access
export interface RmmRemoteAccessLink {
  url: string;
  expires_at?: string;
  connection_type: RmmRemoteConnectionType;
}

// Webhook payload types (for inbound webhooks from RMM)
export interface RmmWebhookPayload {
  provider: RmmProvider;
  event_type: string;
  timestamp: string;
  payload: Record<string, unknown>;
  signature?: string;
}

// Type guards
export function isRmmIntegration(obj: unknown): obj is RmmIntegration {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'tenant' in obj &&
    'integration_id' in obj &&
    'provider' in obj
  );
}

export function isRmmAlert(obj: unknown): obj is RmmAlert {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'alert_id' in obj &&
    'external_alert_id' in obj &&
    'severity' in obj
  );
}

export function isRmmOrganizationMapping(obj: unknown): obj is RmmOrganizationMapping {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'mapping_id' in obj &&
    'external_organization_id' in obj
  );
}
