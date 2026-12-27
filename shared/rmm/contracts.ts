import type { RmmAgentStatus, RmmProvider, RmmStorageInfo } from '@alga-psa/types';

export type NormalizedRmmScopeKind = 'organization' | 'site' | 'group' | 'custom';

export interface NormalizedRmmExternalScopeSnapshot {
  provider: RmmProvider;
  externalScopeId: string;
  externalScopeName: string;
  parentExternalScopeId?: string | null;
  kind: NormalizedRmmScopeKind;
  metadata?: Record<string, unknown>;
}

export type NormalizedRmmDeviceType = 'workstation' | 'server' | 'network_device' | 'mobile_device' | 'unknown';
export type NormalizedRmmDeviceLifecycleState = 'active' | 'offline' | 'deleted' | 'tombstoned';

export type NormalizedRmmNetworkDeviceType = 'switch' | 'router' | 'firewall' | 'access_point' | 'load_balancer';

/**
 * Details written to `network_device_assets`. `deviceType` is required because
 * the column is NOT NULL; ingestion rejects a snapshot that carries a
 * `networkDevice` block without one rather than inventing a default.
 */
export interface NormalizedRmmNetworkDeviceSnapshot {
  deviceType: NormalizedRmmNetworkDeviceType;
  managementIp?: string | null;
  firmwareVersion?: string | null;
  portCount?: number | null;
  supportsPoe?: boolean | null;
  portConfig?: Record<string, unknown> | null;
}

export interface NormalizedRmmDeviceExtensionSnapshot {
  networkDevice?: NormalizedRmmNetworkDeviceSnapshot;
  osType?: string | null;
  osVersion?: string | null;
  agentVersion?: string | null;
  currentUser?: string | null;
  uptimeSeconds?: number | null;
  lanIp?: string | null;
  wanIp?: string | null;
  antivirusStatus?: string | null;
  antivirusProduct?: string | null;
  lastRebootAt?: string | null;
  pendingPatches?: number | null;
  pendingOsPatches?: number | null;
  pendingSoftwarePatches?: number | null;
  failedPatches?: number | null;
  lastPatchScanAt?: string | null;
  /** Hardware make, written to assets.manufacturer (FR-A3). */
  manufacturer?: string | null;
  /** Hardware model, written to assets.model (FR-A3). */
  model?: string | null;
  cpuModel?: string | null;
  cpuCores?: number | null;
  ramGb?: number | null;
  memoryUsagePercent?: number | null;
  memoryUsedGb?: number | null;
  diskUsage?: RmmStorageInfo[] | null;
  installedSoftware?: unknown[] | null;
  systemInfo?: Record<string, unknown> | null;
}

export interface NormalizedRmmExternalDeviceSnapshot {
  provider: RmmProvider;
  integrationId: string;
  externalDeviceId: string;
  externalScopeId: string;
  lifecycleState: NormalizedRmmDeviceLifecycleState;
  assetType: NormalizedRmmDeviceType;
  displayName: string;
  serialNumber?: string | null;
  /**
   * ISO date, written to assets.warranty_end_date; null/undefined never clears
   * an existing value — manual data wins over an absent RMM value.
   */
  warrantyEndDate?: string | null;
  status?: string | null;
  location?: string | null;
  assetTag?: string | null;
  agentStatus?: RmmAgentStatus | null;
  lastSeenAt?: string | null;
  /**
   * Opt in to ordered connectivity and exact-scope asset identity. Null
   * means the snapshot carries no ordered status evidence.
   */
  connectivityObservedAt?: string | null;
  /** Request start for ordering polls independently of the device evidence time. */
  connectivityRequestedAt?: string;
  /** Condition whose persisted poll boundary also orders device updates. */
  connectivityConditionKey?: string;
  extension?: NormalizedRmmDeviceExtensionSnapshot;
  metadata?: Record<string, unknown>;
}

export interface NormalizedRmmIngestionResult {
  externalDeviceId: string;
  action: 'created' | 'updated' | 'marked_deleted' | 'skipped' | 'failed';
  assetId?: string;
  error?: string;
}
