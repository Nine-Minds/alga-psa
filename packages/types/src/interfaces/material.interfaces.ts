import type { ISO8601String } from '../lib/temporal';
import { TenantEntity } from './index';
import type { AssetOwnership } from './assetCustody.interfaces';

export type ProjectMaterialBillingDestination =
  | 'next_project_invoice'
  | 'schedule_entry'
  | 'separate'
  | 'project_completion'
  | 'on_hold';

/**
 * How a ticket material relates to invoicing. Only 'billable' rows are ever picked up by
 * invoicing; 'non_billable' and 'contract_covered' keep stock/COGS/history but never bill.
 */
export type TicketMaterialBillingMode = 'billable' | 'non_billable' | 'contract_covered';

export interface ITicketMaterial extends TenantEntity {
  ticket_material_id: string;
  ticket_id: string;
  client_id: string;
  service_id: string;
  service_name?: string;
  sku?: string | null;
  /** Read-only inventory context; serialized materials always represent one unit. */
  is_serialized?: boolean;
  quantity: number;
  rate: number; // cents
  currency_code: string;
  description?: string | null;
  is_billed: boolean;
  billing_mode: TicketMaterialBillingMode;
  /** Covering contract when billing_mode is 'contract_covered' (optional). */
  contract_id?: string | null;
  /** Read-only: display name of contract_id. */
  contract_name?: string | null;
  /** Read-only: ownership of the asset created by this material's delivery; null when none was created. */
  asset_ownership?: AssetOwnership | null;
  /** Read-only: true when this material is tied to a serialized stock unit. */
  quantity_locked?: boolean;
  /** The accepted quote line this material delivers, if it came from an imported order. */
  quote_item_id?: string | null;
  billed_invoice_id?: string | null;
  billed_at?: ISO8601String | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export interface ITicketFixedFeeService extends TenantEntity {
  entry_id: string;
  ticket_id: string;
  client_id: string;
  service_id: string;
  service_name?: string;
  quantity: number;
  rate: number;
  currency_code: string;
  description: string | null;
  is_billed: boolean;
  billed_invoice_id: string | null;
  billed_at: ISO8601String | null;
  created_at: ISO8601String;
  updated_at: ISO8601String;
}

export interface IProjectMaterial extends TenantEntity {
  project_material_id: string;
  project_id: string;
  client_id: string;
  service_id: string;
  service_name?: string;
  sku?: string | null;
  quantity: number;
  rate: number; // cents
  currency_code: string;
  description?: string | null;
  is_billed: boolean;
  billed_invoice_id?: string | null;
  billed_at?: ISO8601String | null;
  billing_destination: ProjectMaterialBillingDestination;
  billing_schedule_entry_id?: string | null;
  /** Read-only catalog context; never persisted on the material row. */
  catalog_unit_cost?: number | null;
  catalog_cost_currency?: string | null;
  /** Read-only: the project staging line this material was installed from (C6), if any. */
  from_staging_line_id?: string | null;
  /** The accepted quote line this material delivers, if it came from an imported order. */
  quote_item_id?: string | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}
