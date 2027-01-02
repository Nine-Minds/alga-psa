import type { AssetOwnership } from './assetCustody.interfaces';

// Asset interfaces
export interface AssetHistory {
  tenant: string;
  history_id: string;
  asset_id: string;
  changed_by: string;
  changed_by_name?: string; // User's full name (first_name + last_name)
  change_type: string;
  changes: Record<string, unknown>;
  changed_at: string;
}

export interface AssetRelationship {
  tenant: string;
  parent_asset_id: string;
  child_asset_id: string;
  relationship_type: string;
  created_at: string;
  updated_at: string;
  name: string; // Name of the related asset
}

// RMM Provider types
// LEVERAGE: pattern rmm-provider-union — RmmProvider is duplicated in three files; every new provider edits all of them
export type RmmProvider = 'ninjaone' | 'tacticalrmm' | 'xcitium' | 'tanium' | 'levelio' | 'unifi' | 'datto' | 'connectwise_automate' | 'huntress' | 'action1';
export type RmmAgentStatus = 'online' | 'offline' | 'overdue' | 'unknown';
export interface AssetRemoteAccessLink {
  link_id: string;
  label: string;
  url_template: string;
}
export type AssetFactSourceType = 'integration' | 'manual' | 'system';

export interface AssetFact {
  asset_fact_id: string;
  tenant: string;
  asset_id: string;
  source_type: AssetFactSourceType;
  provider?: string | null;
  integration_id?: string | null;
  namespace: string;
  fact_key: string;
  label: string;
  value_text?: string | null;
  value_number?: number | null;
  value_bool?: boolean | null;
  value_json: Record<string, unknown>;
  source: string;
  source_updated_at?: string | null;
  last_synced_at?: string | null;
  is_available: boolean;
  created_at: string;
  updated_at: string;
}

/** Import provenance for an asset loaded from `migration_identity_mappings` (FR-K K7, FR-J J8). */
export interface AssetImportSource {
  /** Resolved source system slug (from `migration_jobs.source_system` or the mapping namespace prefix). */
  source_system: string;
  /** Human-readable display label for the source system (e.g. `Snipe-IT`, `ConnectWise PSA`). */
  source_system_label?: string;
  /** Record identifier in the source system (`migration_identity_mappings.source_record_id`), never an Alga UUID. */
  source_id: string;
  /** Mapping namespace (`migration_identity_mappings.namespace`). */
  namespace: string;
  /** Timestamp when the identity mapping was recorded. */
  imported_at?: string;
}

/** Derived owner summary for an asset (FR-M M3). */
export interface AssetOwnerSummary {
  kind: AssetOwnership;
  client_id: string;
  name: string | null;
}

/** Derived accountable holder summary for an asset (FR-M M3). */
/** The asset's open checkout as the asset list shows it (Held by / Due columns, bulk Check in); read-only. */
export interface AssetListOpenCheckout {
  checkout_id: string;
  expected_checkin_at: string | null;
  /** Derived with the shared overdue rule in the tenant timezone. */
  is_overdue: boolean;
  acceptance_state: CheckoutAcceptanceState;
}

export interface AssetHolderSummary {
  kind: CheckoutHolderKind;
  id: string;
  name: string | null;
  client_id: string | null;
}

/** Derived physical location for an asset (open custody episode, else asset location; FR-M M3). */
export interface AssetPhysicalLocation {
  source: 'custody' | 'asset';
  custody_id: string | null;
  custody_state: 'in_office' | 'with_vendor' | null;
  stock_location_id: string | null;
  stock_location_name: string | null;
  bin: string | null;
  location_id: string | null;
  location_name: string | null;
  label: string | null;
}

export interface Asset {
  asset_id: string;
  /** Registry slug: a built-in or a custom tenant asset_type_registry type. */
  asset_type: string;
  client_id: string;
  asset_tag: string;
  serial_number?: string;
  name: string;
  status: string;
  /** Who owns the device: the client (default) or the MSP. Custody intake only ever handles client-owned devices. */
  ownership?: AssetOwnership;
  /**
   * Whether a client's contacts may request this asset through a service request's Equipment
   * field (S41 / F064). Defaults to false; only meaningful for client-owned assets.
   */
  requestable?: boolean;
  /** Derived owner summary (client or MSP); read-only. */
  owner?: AssetOwnerSummary | null;
  location_id?: string | null;
  /** The one contact this asset is assigned to (portal asset scope). */
  contact_name_id?: string | null;
  /** Direct holder kind from the checkouts ledger (contact, user, location, asset, client). */
  holder_kind?: CheckoutHolderKind | null;
  /** Direct holder ID from the checkouts ledger. */
  holder_id?: string | null;
  /** Resolved display name of the direct holder; read-only, joined on list reads. */
  holder_name?: string | null;
  /** Owning client of the direct holder (location chip links); read-only. */
  holder_client_id?: string | null;
  /** Derived accountable holder summary; read-only. */
  holder?: AssetHolderSummary | null;
  /** The open checkout (if any), returned by `listAssets` only; read-only. */
  open_checkout?: AssetListOpenCheckout | null;
  /** Display name of the assigned contact; read-only, joined on read. */
  contact_name?: string | null;
  /** Derived physical location (open custody stock location/bin or with_vendor, else asset location); read-only. */
  physical_location?: AssetPhysicalLocation | null;
  /** The group this asset belongs to, when it has one; read-only. */
  group?: AssetGroupSummary | null;
  /** Import provenance from `migration_identity_mappings`; read-only. */
  import_sources?: AssetImportSource[];
  location?: string;
  purchase_date?: string;
  warranty_end_date?: string;
  /** Hardware make, a first-class column (RMM sync and imports fill it). */
  manufacturer?: string | null;
  /** Hardware model, a first-class column (no system_info fallback). */
  model?: string | null;
  /** Supplier, an inventory `vendors` row. */
  vendor_id?: string | null;
  /** Supplier name; read-only, joined on read. */
  vendor_name?: string | null;
  /** Purchase cost in minor units (cents). */
  purchase_cost?: number | null;
  purchase_cost_currency?: string | null;
  order_number?: string | null;
  /** Billing profile this device's work is attributed to (FR-F1). */
  billing_profile_id?: string | null;
  /** Profile name; read-only, joined on read. */
  billing_profile_name?: string | null;
  /** When the last completed site audit looked for this device. */
  last_audited_at?: string | null;
  /** What that audit found: 'present' or 'missing'. */
  last_audit_result?: 'present' | 'missing' | null;
  created_at: string;
  updated_at: string;
  tenant: string;
  // RMM Integration fields
  rmm_provider?: RmmProvider;
  rmm_device_id?: string;
  rmm_organization_id?: string;
  agent_status?: RmmAgentStatus;
  last_seen_at?: string;
  last_rmm_sync_at?: string;
  // Notes document (BlockNote format, like company notes)
  notes_document_id?: string;
  // Integration extras (namespaced jsonb, e.g. hudu_fields/hudu_synced_at)
  attributes?: Record<string, unknown> | null;
  // Related data
  client?: AssetClientInfo;
  relationships?: AssetRelationship[];
  workstation?: WorkstationAsset;
  network_device?: NetworkDeviceAsset;
  server?: ServerAsset;
  mobile_device?: MobileDeviceAsset;
  printer?: PrinterAsset;
}

export interface AssetClientInfo {
  client_id: string;
  client_name: string;
  /** Attached per page by listAssets (D5); undefined on other read paths. */
  client_logo_url?: string | null;
}

// Extension table interfaces
export interface WorkstationAsset {
  tenant: string;
  asset_id: string;
  os_type: string;
  os_version: string;
  cpu_model: string;
  cpu_cores: number | null;
  ram_gb: number | null;
  storage_type: string;
  storage_capacity_gb: number | null;
  gpu_model?: string;
  last_login?: string;
  installed_software: unknown[];
  // RMM Integration fields
  agent_version?: string;
  antivirus_status?: string;
  antivirus_product?: string;
  last_reboot_at?: string;
  pending_patches?: number;
  pending_os_patches?: number;
  pending_software_patches?: number;
  failed_patches?: number;
  last_patch_scan_at?: string;
  system_info?: Record<string, unknown>;
  // Cached RMM live data (synced from RMM)
  current_user?: string;
  uptime_seconds?: number;
  lan_ip?: string;
  wan_ip?: string;
  cpu_utilization_percent?: number;
  memory_usage_percent?: number;
  memory_used_gb?: number;
  disk_usage?: RmmStorageInfo[];
}

export interface NetworkDeviceAsset {
  tenant: string;
  asset_id: string;
  device_type: 'switch' | 'router' | 'firewall' | 'access_point' | 'load_balancer';
  management_ip: string;
  port_count: number | null;
  firmware_version: string;
  supports_poe: boolean;
  power_draw_watts: number | null;
  vlan_config: Record<string, unknown>;
  port_config: Record<string, unknown>;
}

export interface ServerAsset {
  tenant: string;
  asset_id: string;
  os_type: string;
  os_version: string;
  cpu_model: string;
  cpu_cores: number | null;
  ram_gb: number | null;
  storage_config: unknown[];
  raid_config?: string;
  is_virtual: boolean;
  hypervisor?: string;
  network_interfaces: unknown[];
  primary_ip?: string;
  installed_services: unknown[];
  installed_software?: unknown[];
  // RMM Integration fields
  agent_version?: string;
  antivirus_status?: string;
  antivirus_product?: string;
  last_reboot_at?: string;
  pending_patches?: number;
  pending_os_patches?: number;
  pending_software_patches?: number;
  failed_patches?: number;
  last_patch_scan_at?: string;
  system_info?: Record<string, unknown>;
  disk_usage?: RmmStorageInfo[];
  cpu_usage_percent?: number;
  memory_usage_percent?: number;
  // Cached RMM live data (synced from RMM)
  current_user?: string;
  uptime_seconds?: number;
  lan_ip?: string;
  wan_ip?: string;
  memory_used_gb?: number;
}

export interface DiskUsageInfo {
  drive: string;
  total_gb: number;
  used_gb: number;
  free_gb: number;
  percent_used: number;
}

// RMM Storage info (used for cached disk usage from RMM sync)
export interface RmmStorageInfo {
  name: string;
  total_gb: number;
  /** Absent when the provider reports capacity only (e.g. Level.io `disks`). */
  free_gb?: number | null;
  /** Absent when free space is unknown; never substitute 0. */
  utilization_percent?: number | null;
}

// Cached RMM data structure (returned by getAssetRmmData)
export interface RmmCachedData {
  provider: RmmProvider;
  agent_status: RmmAgentStatus;
  last_check_in: string | null;
  last_rmm_sync_at: string | null;
  current_user: string | null;
  uptime_seconds: number | null;
  lan_ip: string | null;
  wan_ip: string | null;
  cpu_utilization_percent: number | null;
  memory_utilization_percent: number | null;
  memory_used_gb: number | null;
  memory_total_gb: number | null;
  storage: RmmStorageInfo[];
}

// Asset summary metrics (for the key metrics banner)
export type HealthStatus = 'healthy' | 'warning' | 'critical' | 'unknown';
export type SecurityStatus = 'secure' | 'at_risk' | 'critical';
export type WarrantyStatus = 'active' | 'expiring_soon' | 'expired' | 'unknown';

export interface AssetSummaryMetrics {
  health_status: HealthStatus;
  health_reason: string | null;
  open_tickets_count: number;
  security_status: SecurityStatus;
  security_issues: string[];
  warranty_days_remaining: number | null;
  warranty_status: WarrantyStatus;
}

export interface MobileDeviceAsset {
  tenant: string;
  asset_id: string;
  os_type: string;
  os_version: string;
  model: string;
  imei?: string;
  phone_number?: string;
  carrier?: string;
  last_check_in?: string;
  is_supervised: boolean;
  installed_apps: unknown[];
}

export interface PrinterAsset {
  tenant: string;
  asset_id: string;
  model: string;
  ip_address?: string;
  is_network_printer: boolean;
  supports_color: boolean;
  supports_duplex: boolean;
  max_paper_size?: number | null;
  supported_paper_types: unknown[];
  monthly_duty_cycle?: number | null;
  supply_levels: Record<string, unknown>;
}

// Asset Association interfaces
export interface AssetAssociation {
  tenant: string;
  asset_id: string;
  entity_id: string;
  entity_type: 'ticket' | 'project';
  relationship_type: string;
  created_by: string;
  created_at: string;
  asset?: Asset;
}

export interface AssetTicketSummary {
  ticket_id: string;
  title: string;
  status_id: string;
  status_name: string;
  priority_id?: string;
  priority_name?: string;
  linked_at: string;
  updated_at?: string;
  client_name?: string;
  assigned_to_name?: string;
  relationship_type?: string;
}

export interface AssetDocument {
  tenant: string;
  association_id: string;
  asset_id: string;
  document_id: string;
  notes?: string;
  created_by: string;
  created_at: string;
  document_name: string;
  mime_type: string;
  file_size: number;
}

// Maintenance interfaces
export type MaintenanceFrequency = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'custom';
/**
 * Must stay in step with the maintenance_type CHECK on
 * asset_maintenance_schedules / asset_maintenance_history and with the API Zod
 * enum in server/src/lib/api/schemas/asset.ts. 'corrective' was accepted by the
 * API and the mobile client while the DB rejected it — see migration
 * 20260728100000_allow_corrective_maintenance_type.
 */
export type MaintenanceType = 'preventive' | 'corrective' | 'inspection' | 'calibration' | 'replacement';
export type MaintenanceStatus = 'due' | 'overdue' | 'upcoming' | 'completed';

export interface AssetMaintenanceSchedule {
  tenant: string;
  schedule_id: string;
  asset_id: string;
  schedule_name: string;
  description?: string;
  maintenance_type: MaintenanceType;
  frequency: MaintenanceFrequency;
  frequency_interval: number;
  schedule_config: Record<string, unknown>;
  next_maintenance: string;
  last_maintenance?: string;
  is_active: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at?: string;
}

export type AssetMaintenanceOccurrenceStatus = 'open' | 'completed' | 'skipped' | 'cancelled';

export interface AssetMaintenanceOccurrence {
  tenant: string;
  occurrence_id: string;
  schedule_id: string;
  asset_id: string;
  due_date: string;
  status: AssetMaintenanceOccurrenceStatus;
  ticket_id?: string;
  /** A ticket is linked but the viewer may not read it; no ticket field is sent with it. */
  ticket_restricted: boolean;
  history_id?: string;
  skip_reason?: string;
  closed_at?: string;
  closed_by?: string;
  created_at: string;
  updated_at: string;
  schedule_name?: string;
  maintenance_type?: MaintenanceType;
  frequency?: MaintenanceFrequency;
  frequency_interval?: number;
  schedule_config?: Record<string, unknown>;
  last_maintenance?: string;
  asset_name?: string;
  asset_type?: string;
  asset_tag?: string;
  asset_location?: string;
  client_id?: string;
  client_name?: string;
  ticket_title?: string;
  ticket_number?: string;
  ticket_closed?: boolean;
  ticket_assigned_to?: string;
  ticket_assignee_first_name?: string;
  ticket_assignee_last_name?: string;
  schedule_created_by_first_name?: string;
  schedule_created_by_last_name?: string;
  performed_at?: string;
  performed_by?: string;
  performed_by_first_name?: string;
  performed_by_last_name?: string;
  completion_notes?: string;
  maintenance_data?: Record<string, unknown>;
  closed_by_first_name?: string;
  closed_by_last_name?: string;
}

export interface MaintenanceOccurrenceFilters {
  status?: AssetMaintenanceOccurrenceStatus[];
  client_id?: string;
  asset_id?: string;
  asset_type?: string;
  maintenance_type?: MaintenanceType;
  due_from?: string;
  due_to?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface MaintenanceOccurrenceListResult {
  occurrences: AssetMaintenanceOccurrence[];
  total: number;
}

export interface MaintenanceAggregates {
  overdue: number;
  due_today: number;
  upcoming_7d: number;
  open_maintenance_tickets: number;
  compliance_90d: number;
}

export interface AssetMaintenanceHistory {
  tenant: string;
  history_id: string;
  asset_id: string;
  schedule_id: string;
  performed_at: string;
  performed_by: string;
  performed_by_name?: string;
  notes?: string;
  maintenance_data: Record<string, unknown>;
  created_at: string;
}

// Type guards
export function isWorkstationAsset(asset: unknown): asset is WorkstationAsset {
  return (
    typeof asset === 'object' &&
    asset !== null &&
    'os_type' in asset &&
    'cpu_model' in asset &&
    'ram_gb' in asset
  );
}

export function isNetworkDeviceAsset(asset: unknown): asset is NetworkDeviceAsset {
  return (
    typeof asset === 'object' &&
    asset !== null &&
    'device_type' in asset &&
    'management_ip' in asset &&
    'port_count' in asset
  );
}

export function isServerAsset(asset: unknown): asset is ServerAsset {
  return (
    typeof asset === 'object' &&
    asset !== null &&
    'os_type' in asset &&
    'cpu_model' in asset &&
    'is_virtual' in asset
  );
}

export function isMobileDeviceAsset(asset: unknown): asset is MobileDeviceAsset {
  return (
    typeof asset === 'object' &&
    asset !== null &&
    'os_type' in asset &&
    'model' in asset &&
    'is_supervised' in asset
  );
}

export function isPrinterAsset(asset: unknown): asset is PrinterAsset {
  return (
    typeof asset === 'object' &&
    asset !== null &&
    'model' in asset &&
    'is_network_printer' in asset &&
    'supports_color' in asset
  );
}

// Request interfaces
export interface CreateAssetRequest {
  /**
   * Built-in slugs: 'workstation' | 'network_device' | 'server' |
   * 'mobile_device' | 'printer' | 'unknown'. Any other value must match a
   * tenant asset_type_registry slug (custom type).
   */
  asset_type: string;
  client_id: string;
  /** Omit or leave blank to allocate from the tenant asset sequence. */
  asset_tag?: string;
  /** Existing durable label reservation to commit to this new asset. */
  asset_number_reservation_id?: string;
  name: string;
  status: string;
  /** Who owns the device. Defaults to 'client' server-side. */
  ownership?: 'client' | 'msp';
  /** Offer this asset on service-request Equipment fields; defaults to false. */
  requestable?: boolean;
  location_id?: string | null;
  contact_name_id?: string | null;
  location?: string;
  serial_number?: string;
  purchase_date?: string;
  warranty_end_date?: string;
  manufacturer?: string | null;
  model?: string | null;
  vendor_id?: string | null;
  purchase_cost?: number | null;
  purchase_cost_currency?: string | null;
  order_number?: string | null;
  billing_profile_id?: string | null;
  workstation?: Omit<WorkstationAsset, 'tenant' | 'asset_id'>;
  network_device?: Omit<NetworkDeviceAsset, 'tenant' | 'asset_id'>;
  server?: Omit<ServerAsset, 'tenant' | 'asset_id'>;
  mobile_device?: Omit<MobileDeviceAsset, 'tenant' | 'asset_id'>;
  printer?: Omit<PrinterAsset, 'tenant' | 'asset_id'>;
  /** Custom-type schema fields plus integration namespaces (e.g. hudu_fields). */
  attributes?: Record<string, unknown>;
}

export type CreateAssetInput =
  | CreateAssetRequest
  | (Omit<CreateAssetRequest, 'client_id' | 'ownership'> & {
      ownership: 'msp';
      client_id?: string;
    });

export type UpdateAssetRequest = Partial<CreateAssetRequest>;

export interface CreateAssetAssociationRequest {
  asset_id: string;
  entity_id: string;
  entity_type: 'ticket' | 'project';
  relationship_type: string;
}

export interface CreateAssetRelationshipRequest {
  parent_asset_id: string;
  child_asset_id: string;
  relationship_type: string;
}

export interface CreateAssetDocumentRequest {
  asset_id: string;
  document_id: string;
  notes?: string;
}

export interface CreateMaintenanceScheduleRequest {
  asset_id: string;
  schedule_name: string;
  description?: string;
  maintenance_type: MaintenanceType;
  frequency: MaintenanceFrequency;
  frequency_interval: number;
  schedule_config: Record<string, unknown>;
  next_maintenance: string;
}

export interface UpdateMaintenanceScheduleRequest extends Partial<CreateMaintenanceScheduleRequest> {
  is_active?: boolean;
}

export interface CreateMaintenanceHistoryRequest {
  asset_id: string;
  schedule_id: string;
  performed_at: string;
  notes?: string;
  maintenance_data: Record<string, unknown>;
}

export interface AssetQueryParams {
  client_id?: string;
  client_name?: string;
  location_id?: string;
  contact_name_id?: string;
  /** Built-in slug or tenant asset_type_registry slug (custom type). */
  asset_type?: string;
  /** Match any of these slugs (multi-select type filter). Mutually exclusive with `asset_type`. */
  asset_types?: string[];
  status?: string;
  /** Match any of these status slugs (multi-select status filter). Takes precedence over `status`. */
  statuses?: string[];
  /** Filter by who owns the device. */
  ownership?: 'client' | 'msp';
  /** true: only assets with an open custody episode. false: only assets without one. */
  in_custody?: boolean;
  /** Only assets whose open checkout is held by this kind of holder. */
  holder_kind?: CheckoutHolderKind;
  /** true: only assets with an overdue open checkout (shared overdue rule, tenant timezone). */
  checkout_overdue?: boolean;
  /** Only assets whose open checkout is in this acceptance state. */
  checkout_acceptance_state?: CheckoutAcceptanceState;
  vendor_id?: string;
  group_id?: string;
  /** Only assets that are not in any group. */
  ungrouped_only?: boolean;
  search?: string;
  /** Filter by imported source system record ID (`migration_identity_mappings.source_record_id`). */
  source_id?: string;
  agent_status?: RmmAgentStatus;
  /** Match any of these agent states (multi-select agent filter). Takes precedence over `agent_status`. */
  agent_statuses?: string[];
  rmm_managed?: boolean;
  /** Last completed site audit verdict; 'never' means never audited. */
  last_audit_result?: 'present' | 'missing' | 'never';
  /** Only assets not audited within this many days (never-audited included). */
  not_audited_days?: number;
  maintenance_status?: MaintenanceStatus;
  maintenance_type?: MaintenanceType;
  sort_by?: string;
  sort_direction?: 'asc' | 'desc';
  page?: number;
  limit?: number;
  include_extension_data?: boolean;
  include_client_details?: boolean;
}

export interface ClientSummary {
  total_clients: number;
  assets_by_client: Record<string, number>;
}

export interface AssetListResponse {
  assets: Asset[];
  total: number;
  page: number;
  limit: number;
  /** Readable asset counts for the active filters, excluding asset_type and pagination. */
  asset_type_counts: Record<string, number>;
  client_summary?: ClientSummary;
}

export interface AssetMaintenanceReport {
  asset_id: string;
  asset_name: string;
  total_schedules: number;
  active_schedules: number;
  completed_maintenances: number;
  upcoming_maintenances: number;
  last_maintenance?: string;
  next_maintenance?: string;
  compliance_rate: number;
  maintenance_history: AssetMaintenanceHistory[];
}

export interface ClientMaintenanceSummary {
  client_id: string;
  client_name: string;
  total_assets: number;
  assets_with_maintenance: number;
  total_schedules: number;
  overdue_maintenances: number;
  upcoming_maintenances: number;
  compliance_rate: number;
  maintenance_by_type: Record<string, number>;
}

// Asset type registry (custom asset types)
export type AssetTypeFieldKind = 'text' | 'number' | 'date' | 'select' | 'url' | 'boolean';

export interface AssetTypeField {
  key: string;
  label: string;
  kind: AssetTypeFieldKind;
  required?: boolean;
  options?: string[];
}

export interface AssetTypeRegistryEntry {
  tenant: string;
  type_id: string;
  slug: string;
  name: string;
  icon: string | null;
  fields_schema: AssetTypeField[];
  is_builtin: boolean;
  display_order: number;
  created_at: string;
  updated_at: string;
}

// Asset groups: bundles and shared workspaces
/**
 * A `bundle` travels and is assigned as one unit (one owner, no users); a
 * `shared_workspace` is a place plus the people who use it (users, no owner,
 * members carry no single assignee).
 */
export type AssetGroupKind = 'bundle' | 'shared_workspace';
export type AssetGroupContactRole = 'owner' | 'user';

export interface AssetGroup {
  tenant: string;
  group_id: string;
  client_id: string;
  name: string;
  kind: AssetGroupKind;
  location_id?: string | null;
  description?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
  /** Joined on read. */
  client_name?: string | null;
  location_name?: string | null;
  member_count?: number;
  people_count?: number;
  members?: AssetGroupMember[];
  contacts?: AssetGroupContact[];
}

export interface AssetGroupMember {
  tenant: string;
  group_id: string;
  asset_id: string;
  added_at: string;
  added_by?: string | null;
  /** Joined on read. */
  asset_name?: string | null;
  asset_type?: string | null;
  asset_tag?: string | null;
  asset_status?: string | null;
}

export interface AssetGroupContact {
  tenant: string;
  group_id: string;
  contact_name_id: string;
  role: AssetGroupContactRole;
  added_at: string;
  /** Joined on read. */
  contact_name?: string | null;
  email?: string | null;
}

/** The group summary an asset read carries (FR-E12). */
export interface AssetGroupSummary {
  group_id: string;
  name: string;
  kind: AssetGroupKind;
  location_id?: string | null;
  location_name?: string | null;
  member_count?: number;
  user_count?: number;
}

// Assignment history
/**
 * Where an assignment came from. `manual` is a person in the MSP UI, `api` the
 * REST API, `rmm` auto-assignment from a signed-in user, `bundle` propagation
 * from a group, `import` the migration importer, `merge` a client merge and
 * `system` an automatic clear (client move, contact deletion).
 */
export type AssetAssignmentSource = 'manual' | 'api' | 'rmm' | 'bundle' | 'import' | 'merge' | 'system';

export interface AssetAssignment {
  tenant: string;
  assignment_id: string;
  asset_id: string;
  contact_name_id: string;
  assigned_at: string;
  assigned_by_user_id?: string | null;
  /** Null while the assignment is the current one. */
  unassigned_at?: string | null;
  unassigned_by_user_id?: string | null;
  source: AssetAssignmentSource;
  note?: string | null;
  /** Joined on read. */
  contact_name?: string | null;
  assigned_by_name?: string | null;
  unassigned_by_name?: string | null;
  asset_name?: string | null;
  asset_tag?: string | null;
  asset_type?: string | null;
  asset_status?: string | null;
}

// Checkouts ledger (FR-A A1)
export type CheckoutItemKind = 'asset' | 'license' | 'product';

export type CheckoutHolderKind = 'contact' | 'user' | 'location' | 'asset' | 'client';

export type CheckoutSource =
  | 'manual'
  | 'api'
  | 'rmm'
  | 'bundle'
  | 'import'
  | 'merge'
  | 'system'
  | 'request'
  | 'receiving'
  | 'delivery'
  | 'staging';

export type CheckoutState = 'requested' | 'open' | 'closed' | 'rejected';

export type CheckoutAcceptanceState = 'not_required' | 'pending' | 'accepted' | 'declined';

export interface Checkout {
  tenant: string;
  checkout_id: string;
  item_kind: CheckoutItemKind;
  item_id: string;
  quantity: number;
  holder_kind: CheckoutHolderKind;
  holder_id: string;
  /** Owning client of the item (never the borrower). */
  client_id: string;
  checked_out_at: string;
  checked_out_by: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  checked_in_by: string | null;
  checkout_note: string | null;
  checkin_note: string | null;
  source: CheckoutSource;
  state: CheckoutState;
  requested_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  rejection_note: string | null;
  /** User holding the open checkout who asked for it to be checked in (strict custody); cleared on close. */
  checkin_requested_by: string | null;
  checkin_requested_at: string | null;
  acceptance_state: CheckoutAcceptanceState;
  acceptance_request_id: string | null;
  origin_stock_location_id: string | null;
}

/**
 * Enriched asset checkout ledger row returned by `getAssetCheckouts` for UI
 * surfaces (Identity tile holder row and Checkouts panel). Display names are
 * resolved server-side so components never render raw UUIDs.
 */
export interface AssetCheckoutRecord {
  checkout_id: string;
  item_kind: CheckoutItemKind;
  item_id: string;
  quantity: number;
  holder_kind: CheckoutHolderKind;
  holder_id: string;
  holder_name: string | null;
  /** Client that owns the holder when applicable (contact, location, asset, client). */
  holder_client_id: string | null;
  /** Owning client of the checked-out asset. */
  client_id: string;
  checked_out_at: string;
  checked_out_by: string | null;
  checked_out_by_name: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  checked_in_by: string | null;
  checked_in_by_name: string | null;
  checkout_note: string | null;
  checkin_note: string | null;
  source: CheckoutSource;
  state: CheckoutState;
  requested_by?: string | null;
  requested_by_name?: string | null;
  approved_by?: string | null;
  approved_by_name?: string | null;
  approved_at?: string | null;
  rejection_note?: string | null;
  checkin_requested_by?: string | null;
  checkin_requested_by_name?: string | null;
  checkin_requested_at?: string | null;
  acceptance_state: CheckoutAcceptanceState;
  acceptance_request_id: string | null;
  is_overdue: boolean;
}

/**
 * The signed-in user as the checkout UI needs to see them (S25). Derived server-side from the
 * session; the UI only uses it to show or hide controls, the actions stay the authority.
 */
export interface AssetCheckoutViewer {
  user_id: string;
  /** Holds `asset_checkout:approve`. */
  can_approve: boolean;
  /** Tenant strict-custody setting (`asset_checkout_settings.strict_custody`). */
  strict_custody: boolean;
}

export interface AssetCheckoutsResult {
  open_checkout: AssetCheckoutRecord | null;
  checkouts: AssetCheckoutRecord[];
  /** Absent in older cached/mocked results; the UI then shows no request or approval controls. */
  viewer?: AssetCheckoutViewer;
}

// Tenant-level asset checkout settings (FR-C C1, FR-D D7, F016)
export interface AssetCheckoutSettings {
  tenant: string;
  default_checkout_period_days: number | null;
  reminder_lead_days: number | null;
  default_requires_acceptance: boolean;
  email_holders_on_checkout: boolean;
  email_holders_on_checkin: boolean;
  notify_effective_holder: boolean;
  /**
   * Two-person custody for MSP-owned checkouts (S24). Off by default; hidden until the S25 UI.
   * Not part of `UpdateAssetCheckoutSettingsInput`: the settings form never writes it.
   */
  strict_custody: boolean;
  agreement_text: string;
  agreement_version: number;
  /** SHA-256 hash (`sha256:<hex>`) of the exact stored `agreement_text` for acceptance records. */
  agreement_text_hash: string;
  agreement_updated_at: string | null;
  updated_by: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface UpdateAssetCheckoutSettingsInput {
  default_checkout_period_days?: number | null;
  reminder_lead_days?: number | null;
  default_requires_acceptance?: boolean;
  email_holders_on_checkout?: boolean;
  email_holders_on_checkin?: boolean;
  notify_effective_holder?: boolean;
  agreement_text?: string;
}

// Holder equipment read model & printable equipment-held sheet (F060, F061)
export type EquipmentHolderKind = 'contact' | 'user' | 'location' | 'client';

export interface HolderEquipmentMetadata {
  holder_kind: EquipmentHolderKind;
  holder_id: string;
  /** Resolved human display name; never a raw UUID. */
  holder_name: string;
  client_id: string | null;
  client_name: string | null;
  email: string | null;
  location_address: string | null;
  generated_at: string;
}

export interface HolderHeldAsset {
  checkout_id: string;
  asset_id: string;
  /** Resolved asset display name (falling back to asset_tag); never a raw UUID. */
  asset_name: string;
  asset_tag: string | null;
  asset_type: string | null;
  serial_number: string | null;
  asset_status: string | null;
  client_id: string;
  client_name: string | null;
  checked_out_at: string | null;
  expected_checkin_at: string | null;
  acceptance_state: CheckoutAcceptanceState | null;
  is_overdue: boolean;
  checkout_note: string | null;
  /** Set when held transitively through another held asset (e.g. dock -> laptop -> contact). */
  held_via_asset_id: string | null;
  /** Display name of the parent asset when transitively held. */
  held_via_asset_name: string | null;
  /** Direct holder of this asset (S37 chip): the queried holder itself, or the parent asset when transitive. */
  holder_kind?: CheckoutHolderKind;
  holder_id?: string;
  holder_name?: string | null;
  holder_client_id?: string | null;
}

export interface HolderHeldLicenseSeat {
  checkout_id: string;
  license_id: string;
  license_name: string;
  manufacturer: string | null;
  expiration_date: string | null;
  seats: number;
  client_id: string | null;
  checked_out_at: string;
  expected_checkin_at: string | null;
  acceptance_state: CheckoutAcceptanceState;
  is_overdue: boolean;
  checkout_note: string | null;
  /** Set when the seat is held by one of the holder's held assets. */
  held_via_asset_id: string | null;
  /** Display name of the holding asset when held via an asset. */
  held_via_asset_name: string | null;
}

export interface HolderHeldAccessory {
  checkout_id: string;
  service_id: string;
  product_name: string;
  quantity: number;
  origin_stock_location_id: string | null;
  origin_stock_location_name: string | null;
  checked_out_at: string;
  expected_checkin_at: string | null;
  acceptance_state: CheckoutAcceptanceState;
  is_overdue: boolean;
  checkout_note: string | null;
}

export interface HolderHeldComponent {
  checkout_id: string;
  service_id: string;
  product_name: string;
  quantity: number;
  parent_asset_id: string;
  parent_asset_name: string;
  parent_asset_tag: string | null;
  origin_stock_location_id: string | null;
  origin_stock_location_name: string | null;
  checked_out_at: string;
  checkout_note: string | null;
}

export interface HolderEquipmentSummary {
  asset_count: number;
  license_seat_count: number;
  accessory_line_count: number;
  accessory_quantity_total: number;
  component_line_count: number;
  component_quantity_total: number;
}

export interface HolderEquipmentResult {
  holder: HolderEquipmentMetadata;
  summary: HolderEquipmentSummary;
  assets: HolderHeldAsset[];
  license_seats: HolderHeldLicenseSeat[];
  accessories: HolderHeldAccessory[];
  components: HolderHeldComponent[];
}

// Software licenses (FR-F F1)
export interface SoftwareLicense {
  tenant: string;
  license_id: string;
  name: string;
  /** Owning client; null for MSP-internal licenses. */
  client_id: string | null;
  /** Optional link to `software_catalog`. */
  software_id: string | null;
  manufacturer: string | null;
  /** Optional link to `vendors`. */
  vendor_id: string | null;
  seats: number;
  licensed_to_name: string | null;
  licensed_to_email: string | null;
  purchase_date: string | null;
  /** Purchase cost in minor units (matching `assets.purchase_cost`). */
  purchase_cost: number | null;
  /** ISO currency code. */
  purchase_cost_currency: string | null;
  order_number: string | null;
  expiration_date: string | null;
  termination_date: string | null;
  notes: string | null;
  reassignable: boolean;
  requires_acceptance: boolean;
  created_at: string;
  updated_at: string;
}

export type LicenseSeatHolderKind = 'contact' | 'user' | 'asset';
export type LicenseSeatStatusFilter = 'open' | 'closed' | 'all';

/**
 * Software license view returned by list, detail, create, and update operations.
 * Product keys are never returned in plaintext here — only presence and a masked preview.
 */
export interface SoftwareLicenseView extends SoftwareLicense {
  seats_used: number;
  seats_available: number;
  has_product_key: boolean;
  product_key_masked: string | null;
  client_name: string | null;
  software_name: string | null;
  vendor_name: string | null;
}

export interface SoftwareLicenseSeat extends Checkout {
  holder_name: string | null;
  holder_email?: string | null;
  checked_out_by_name?: string | null;
  checked_in_by_name?: string | null;
}

/** A license seat currently held by an asset (asset-detail "License seats" card). */
export interface AssetHeldLicenseSeat {
  checkout_id: string;
  license_id: string;
  license_name: string;
  reassignable: boolean;
  checked_out_at: string;
  expected_checkin_at: string | null;
}

export interface AssetLicenseSeatsResult {
  seats: AssetHeldLicenseSeat[];
  /** True when the caller may check seats in (`license:update`). */
  can_check_in: boolean;
}

export interface CreateSoftwareLicenseInput {
  name: string;
  client_id?: string | null;
  software_id?: string | null;
  manufacturer?: string | null;
  vendor_id?: string | null;
  seats?: number;
  /** Stored exclusively via tenant secret provider; never persisted in PostgreSQL. */
  product_key?: string | null;
  licensed_to_name?: string | null;
  licensed_to_email?: string | null;
  purchase_date?: string | null;
  purchase_cost?: number | null;
  purchase_cost_currency?: string | null;
  order_number?: string | null;
  expiration_date?: string | null;
  termination_date?: string | null;
  notes?: string | null;
  reassignable?: boolean;
  requires_acceptance?: boolean;
}

export interface UpdateSoftwareLicenseInput {
  name?: string;
  client_id?: string | null;
  software_id?: string | null;
  manufacturer?: string | null;
  vendor_id?: string | null;
  seats?: number;
  /** Omit to leave existing key untouched; pass null or empty string to delete; pass non-empty string to set/rotate. */
  product_key?: string | null;
  licensed_to_name?: string | null;
  licensed_to_email?: string | null;
  purchase_date?: string | null;
  purchase_cost?: number | null;
  purchase_cost_currency?: string | null;
  order_number?: string | null;
  expiration_date?: string | null;
  termination_date?: string | null;
  notes?: string | null;
  reassignable?: boolean;
  requires_acceptance?: boolean;
}

export interface ListSoftwareLicensesFilters {
  client_id?: string;
  software_id?: string;
  vendor_id?: string;
  search?: string;
  reassignable?: boolean;
  page?: number;
  limit?: number;
}

export interface SoftwareLicenseListResult {
  licenses: SoftwareLicenseView[];
  total: number;
  page: number;
  limit: number;
}

export interface LicenseProductKeyRevealResult {
  license_id: string;
  product_key: string | null;
}

export interface CheckOutLicenseSeatInput {
  holder: {
    kind: LicenseSeatHolderKind;
    id: string;
  };
  expected_checkin_at?: string | null;
  checkout_note?: string | null;
  requires_acceptance?: boolean;
  source?: CheckoutSource;
}

export interface CheckInLicenseSeatInput {
  checkin_note?: string | null;
}

// Asset status registry (tenant-managed lifecycle list)
/**
 * Lifecycle bucket a status belongs to. Metrics that mean "deployed" use
 * `deployable` rather than the literal `active` slug, so a tenant's custom
 * "In use" status counts too.
 */
export type AssetStatusKind = 'deployable' | 'pending' | 'undeployable' | 'archived';

export interface AssetStatus {
  tenant: string;
  status_id: string;
  /** What `assets.status` stores. */
  slug: string;
  label: string;
  kind: AssetStatusKind;
  is_builtin: boolean;
  is_active: boolean;
  display_order: number;
  created_at: string;
  updated_at: string;
  /** Assets currently on this status; only populated by the settings list. */
  in_use_count?: number;
}

export interface CreateAssetStatusInput {
  label: string;
  kind: AssetStatusKind;
  display_order?: number;
}

export interface UpdateAssetStatusInput {
  label?: string;
  kind?: AssetStatusKind;
  display_order?: number;
}

export interface CreateAssetTypeInput {
  name: string;
  icon?: string | null;
  fields_schema?: AssetTypeField[];
  display_order?: number;
}

export interface UpdateAssetTypeInput {
  name?: string;
  icon?: string | null;
  fields_schema?: AssetTypeField[];
  display_order?: number;
}
