/**
 * Software Inventory Interfaces
 *
 * Types for the normalized software inventory system that replaces
 * the previous JSONB installed_software columns.
 *
 * @see ee/docs/plans/asset-detail-view-enhancement.md §1.5.1
 */

// Software type classification
export type SoftwareType = 'application' | 'driver' | 'update' | 'system';

// Software category for filtering/grouping
export type SoftwareCategory =
  | 'Browser'
  | 'Productivity'
  | 'Development'
  | 'Security'
  | 'Communication'
  | 'Creative'
  | 'Runtime'
  | 'Driver'
  | null;

/**
 * Canonical software entry (deduplicated per tenant)
 * Represents a unique piece of software in the software_catalog table.
 */
export interface SoftwareCatalogEntry {
  software_id: string;
  tenant: string;
  name: string;
  publisher: string | null;
  normalized_name: string;
  category: SoftwareCategory;
  software_type: SoftwareType;
  is_managed: boolean;          // Tracked for patching/licensing
  is_security_relevant: boolean; // Antivirus, firewall, etc.
  created_at: string;
  updated_at: string;
}

/**
 * Software installed on a specific asset (junction table)
 * Links assets to software catalog entries with installation details.
 */
export interface AssetSoftwareInstall {
  tenant: string;
  asset_id: string;
  software_id: string;
  version: string | null;
  install_date: string | null;
  install_path: string | null;
  size_bytes: number | null;
  first_seen_at: string;
  last_seen_at: string;
  is_current: boolean;
  uninstalled_at: string | null;

  // Joined from software_catalog (when needed)
  software?: SoftwareCatalogEntry;
}

/**
 * Display item for asset detail software tab
 * Flattened view combining catalog and install info.
 */
export interface AssetSoftwareDisplayItem {
  software_id: string;
  name: string;
  publisher: string | null;
  category: SoftwareCategory;
  software_type: SoftwareType;
  version: string | null;
  install_date: string | null;
  size_bytes: number | null;
  first_seen_at: string;
  is_current: boolean;
  is_managed: boolean;
  is_security_relevant: boolean;
}

/**
 * Fleet-wide software search result
 * Used when searching for software across all assets.
 */
export interface SoftwareSearchResult {
  software_id: string;
  name: string;
  publisher: string | null;
  category: SoftwareCategory;
  software_type: SoftwareType;
  is_managed: boolean;
  is_security_relevant: boolean;
  install_count: number; // How many assets have this installed
  assets: SoftwareAssetInfo[];
}

/**
 * Asset info within a software search result
 */
export interface SoftwareAssetInfo {
  asset_id: string;
  asset_name: string;
  asset_type: string;
  client_id: string;
  client_name: string;
  version: string | null;
  install_date: string | null;
}

/**
 * Parameters for querying asset software
 */
export interface AssetSoftwareQueryParams {
  asset_id: string;
  include_uninstalled?: boolean;
  category?: SoftwareCategory;
  software_type?: SoftwareType;
  search?: string;
  page?: number;
  limit?: number;
}

/**
 * Parameters for fleet-wide software search
 */
export interface SoftwareSearchParams {
  search?: string;
  category?: SoftwareCategory;
  software_type?: SoftwareType;
  is_managed?: boolean;
  is_security_relevant?: boolean;
  client_id?: string;
  page?: number;
  limit?: number;
}

/**
 * Response for paginated software list
 */
export interface AssetSoftwareListResponse {
  software: AssetSoftwareDisplayItem[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Response for fleet-wide software search
 */
export interface SoftwareSearchResponse {
  results: SoftwareSearchResult[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Request to update software catalog entry
 */
export interface UpdateSoftwareCatalogRequest {
  category?: SoftwareCategory;
  is_managed?: boolean;
  is_security_relevant?: boolean;
}

/**
 * One title in a full-replace software write (REST PUT or the Software tab).
 *
 * `name` and `publisher` are the catalog identity: together they decide which
 * software_catalog row the install lands on. For the per-device fields an
 * OMITTED key keeps the stored value and an explicit `null` clears it.
 */
export interface ReplaceAssetSoftwareItem {
  name: string;
  publisher?: string | null;
  version?: string | null;
  install_date?: string | null;
  size_bytes?: number | null;
}

/**
 * Body of a full-replace software write: titles absent from `software` are
 * marked uninstalled (their history is kept). An empty array is valid and
 * marks everything uninstalled.
 */
export interface ReplaceAssetSoftwareRequest {
  software: ReplaceAssetSoftwareItem[];
}

export interface ReplaceAssetSoftwareResult {
  /** Titles newly installed or reinstalled by this write. */
  installed: number;
  uninstalled: number;
  /** Titles currently installed on the asset after the write. */
  total_current: number;
}

/** What one device records about a title: omitted keeps the stored value, `null` clears it. */
export interface AssetSoftwareEntryFields {
  version?: string | null;
  install_date?: string | null;
  size_bytes?: number | null;
}

/** A title added by title: `name` + `publisher` resolve (or create) its catalog row. */
export interface AddAssetSoftwareEntryParams extends AssetSoftwareEntryFields {
  name: string;
  publisher?: string | null;
  software_id?: never;
}

/**
 * A title the asset already has, edited by its catalog id.
 *
 * The id is the only safe identity for an existing row, because the
 * `normalized_name` it was stored under depends on which writer created it:
 * the shared RMM sync strips punctuation, the NinjaOne sync only lowercases.
 * Re-deriving the identity from the displayed title would miss those rows and
 * install a duplicate beside the one on screen.
 */
export interface EditAssetSoftwareEntryParams extends AssetSoftwareEntryFields {
  software_id: string;
  name?: never;
  publisher?: never;
}

/** One title added or edited on a single device from the Software tab. */
export type UpsertAssetSoftwareEntryParams =
  | AddAssetSoftwareEntryParams
  | EditAssetSoftwareEntryParams;

export interface UpsertAssetSoftwareEntryResult {
  software_id: string;
  installed: boolean;
}

export interface MarkAssetSoftwareUninstalledResult {
  uninstalled: boolean;
}

/**
 * Software change event (for audit/reporting)
 */
export interface SoftwareChangeEvent {
  tenant: string;
  asset_id: string;
  asset_name: string;
  software_id: string;
  software_name: string;
  change_type: 'installed' | 'uninstalled' | 'version_changed';
  old_version?: string | null;
  new_version?: string | null;
  detected_at: string;
}

/**
 * Software summary statistics for an asset
 */
export interface AssetSoftwareSummary {
  total_installed: number;
  by_category: Record<string, number>;
  by_type: Record<SoftwareType, number>;
  security_software_count: number;
  managed_software_count: number;
  recently_installed_count: number; // Last 30 days
}

/**
 * Software summary statistics for fleet
 */
export interface FleetSoftwareSummary {
  total_unique_software: number;
  total_installations: number;
  top_installed: Array<{
    software_id: string;
    name: string;
    publisher: string | null;
    install_count: number;
  }>;
  by_category: Record<string, number>;
  unmanaged_security_software: number; // Security software not marked as managed
}

/**
 * Client-level software inventory (aggregate across one client's assets)
 */
export const CLIENT_SOFTWARE_PAGE_SIZE = 50;
export const CLIENT_SOFTWARE_ASSET_PREVIEW_LIMIT = 10;

export type ClientSoftwareSortField = 'title' | 'assets';

export interface ClientSoftwareSummaryParams {
  clientId: string;
  /** ILIKE filter on the catalog title. */
  search?: string;
  /** 1-based page (50 titles per page), or 'all' for export. */
  page?: number | 'all';
  sortBy?: ClientSoftwareSortField;
  sortDir?: 'asc' | 'desc';
}

export interface ClientSoftwareAssetRef {
  asset_id: string;
  name: string;
}

export interface ClientSoftwareSummaryRow {
  software_id: string;
  title: string;
  /** Distinct non-null versions currently installed across the client's assets. */
  versions: string[];
  /** Distinct assets with the title currently installed (equals install count: PK is tenant+asset+software). */
  asset_count: number;
  /** First assets by name, capped at CLIENT_SOFTWARE_ASSET_PREVIEW_LIMIT; asset_count is the total. */
  assets: ClientSoftwareAssetRef[];
  last_seen: string | null;
}

export interface ClientSoftwareSummaryResponse {
  rows: ClientSoftwareSummaryRow[];
  /** Total titles matching the search (not just this page). */
  total: number;
  page: number | 'all';
  limit: number;
}
