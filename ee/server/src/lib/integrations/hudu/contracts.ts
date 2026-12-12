/**
 * Hudu Integration Contracts
 *
 * TypeScript types for the Hudu API v1 resources used in Phase 1 (pull-only):
 * companies, assets, articles, asset_passwords. Derived from the local Hudu
 * API reference (ee/docs/plans/2026-06-08-hudu-integration/hudu-api-reference.md).
 *
 * SECURITY: the `password` field on HuduAssetPassword is plaintext. It is only
 * ever populated by a single reveal GET and must never be persisted (DB/Vault/
 * cache) or logged. List payloads carry metadata only (see HuduAssetPasswordSummary).
 */

export const HUDU_INTEGRATION_TYPE = 'hudu' as const;

/**
 * Company↔client mappings live in the SHARED CE table (filtered by
 * `integration_type='hudu'`) — never in the EE-only `hudu_integrations` table.
 * CE cleanup paths may delete mapping rows; only EE code touches
 * hudu_integrations (NFR7).
 */
export const HUDU_MAPPING_TABLE = 'tenant_external_entity_mappings' as const;

/** UI label -> API resource name. Always hit the API name. */
export type HuduResource = 'companies' | 'assets' | 'articles' | 'asset_passwords';

/** Hudu Company (client/organization). */
export interface HuduCompany {
  id: number;
  name: string;
  /** PSA id Hudu stamps on imported companies; may equal an Alga client_id. */
  id_in_integration?: number | string | null;
  integration_slug?: string | null;
  /** Relative or absolute deep-link to the company in Hudu. */
  url?: string | null;
  nickname?: string | null;
  company_type?: string | null;
  parent_company_id?: number | null;
  archived?: boolean | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Hudu Asset custom field (live shape; ordered by `position`). */
export interface HuduAssetField {
  id?: number;
  label: string;
  value: unknown;
  position?: number;
}

/** Hudu Asset (server/workstation/device/etc.). */
export interface HuduAsset {
  id: number;
  company_id: number;
  name: string;
  /** Asset layout / template name. */
  asset_type?: string | null;
  asset_layout_id: number;
  /** Per-layout custom fields (the asset's real documentation, incl. Notes). */
  fields?: HuduAssetField[];
  primary_serial?: string | null;
  primary_model?: string | null;
  primary_mail?: string | null;
  url?: string | null;
  archived?: boolean | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Hudu Asset Layout (reference projection: id + name only). */
export interface HuduAssetLayout {
  id: number;
  name: string;
}

/**
 * Hudu Asset Layout field definition (GET /asset_layouts/{id}, verified live).
 * `options` is a single string for ListSelect fields; `required` may be null.
 */
export interface HuduAssetLayoutFieldDef {
  id?: number;
  label: string;
  field_type?: string | null;
  required?: boolean | null;
  position?: number | null;
  options?: string | null;
}

/** Hudu Asset Layout with its field definitions (single-layout GET). */
export interface HuduAssetLayoutDetail extends HuduAssetLayout {
  fields?: HuduAssetLayoutFieldDef[];
}

/**
 * Write input for create/update asset (write-through, Phase 3).
 *
 * `custom_fields` keys are the layout's field LABELS verbatim: Hudu matches
 * `label.tr('_', ' ').downcase` against the layout label, so a derived
 * snake_case key silently misses any punctuated label (e.g. "Office Phone
 * number (DID)"). Create is company-scoped (`POST /companies/{id}/assets`).
 */
export interface HuduAssetWriteInput {
  name: string;
  asset_layout_id: number;
  primary_serial?: string | null;
  /** One object of `{ "<Hudu field label>": value }` — Hudu reads the first entry. */
  custom_fields?: Record<string, unknown>;
}

/** Hudu Article (knowledge-base document). */
export interface HuduArticle {
  id: number;
  company_id?: number | null;
  name: string;
  /** Article folder name, when present. */
  folder_id?: number | null;
  url?: string | null;
  enable_sharing?: boolean | null;
  draft?: boolean | null;
  archived?: boolean | null;
  /** Article body HTML. Present on list and single GETs, and on writes. */
  content?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Write input for create/update article (write-through, Phase 3). */
export interface HuduArticleWriteInput {
  name: string;
  /** Body HTML. Hudu sanitizes server-side; we also sanitize before sending. */
  content: string;
  /** Omit (or null) for a central/global KB article. */
  company_id?: number | null;
  folder_id?: number | null;
  enable_sharing?: boolean | null;
}

/**
 * Hudu Asset Password (company-scoped credential).
 *
 * SECURITY: `password` is plaintext and only present on a single reveal GET.
 * Never persist or log it. Use HuduAssetPasswordSummary for list payloads.
 */
export interface HuduAssetPassword {
  id: number;
  company_id: number;
  name: string;
  username?: string | null;
  /** SECURITY: plaintext; reveal-only, never persisted or logged. */
  password?: string | null;
  /** SECURITY: TOTP seed; value-bearing like `password`, never persisted or logged. */
  otp_secret?: string | null;
  url?: string | null;
  password_folder_name?: string | null;
  description?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Metadata-only projection of an asset password (no value-bearing field). */
export type HuduAssetPasswordSummary = Omit<HuduAssetPassword, 'password' | 'otp_secret'>;

/**
 * Write input for create/update asset_password (write-through).
 *
 * SECURITY: `password` / `otp_secret` are plaintext and exist only in the
 * request body between the action and the Hudu API — never logged or cached.
 * v1 Hudu writes are company-scoped (`company_id` required on create); the
 * Alga asset linkage (`passwordable_*`) is explicitly out of scope.
 */
export interface HuduAssetPasswordWriteInput {
  company_id: number;
  name: string;
  username?: string | null;
  password?: string | null;
  otp_secret?: string | null;
  url?: string | null;
  password_folder_id?: number | null;
  description?: string | null;
}

/** Collection responses are keyed by the plural resource name. */
export interface HuduCompaniesResponse {
  companies: HuduCompany[];
}
export interface HuduAssetsResponse {
  assets: HuduAsset[];
}
export interface HuduAssetLayoutsResponse {
  asset_layouts: HuduAssetLayout[];
}
export interface HuduArticlesResponse {
  articles: HuduArticle[];
}
export interface HuduAssetPasswordsResponse {
  asset_passwords: HuduAssetPassword[];
}

/** Single-resource responses are keyed by the singular resource name. */
export interface HuduCompanyResponse {
  company: HuduCompany;
}
export interface HuduAssetLayoutResponse {
  asset_layout: HuduAssetLayoutDetail;
}
export interface HuduAssetPasswordResponse {
  asset_password: HuduAssetPassword;
}
export interface HuduAssetResponse {
  asset: HuduAsset;
}
export interface HuduArticleResponse {
  article: HuduArticle;
}
