import type { ISO8601String } from '../lib/temporal';
import type { IDisplayTag, ITaggable } from './tag.interfaces';
import type { TenantEntity } from '.';
import type { BillingCycleType, IContractLine } from './billing.interfaces';
import type { ClientLifecycleStatus } from './opportunity.interfaces';

export interface IClientSummary extends TenantEntity {
    id: string;
    name: string;
    contractLine?: IContractLine;
}

export interface ClientQuickViewAccess {
  redactedFields: string[];
  writeRestrictedFields?: string[];
  canUpdate: boolean;
  canDelete: boolean;
  canManageLocations: boolean;
  canCreateTicket: boolean;
}

export type ClientLocationMutation =
  | { kind: 'create'; data: Omit<IClientLocation, 'location_id' | 'tenant' | 'created_at' | 'updated_at'> }
  | { kind: 'delete' | 'setDefault'; locationId: string };

export interface IClient extends TenantEntity, ITaggable {
  /** Chip tags for the viewer (display rules); set by picker/list loaders, not stored. */
  displayTags?: IDisplayTag[];
  quickViewAccess?: ClientQuickViewAccess;
  client_id: string;
  client_name: string;
  client_type?: 'company' | 'individual' | null;
  lifecycle_status?: ClientLifecycleStatus;
  url: string;
  phone_no?: string | null;
  email?: string | null;
  address?: string | null;
  address_2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country?: string | null;
  default_currency_code?: string | null;
  notes?: string | null;
  is_inactive: boolean;
  /**
   * Forwarding address left by a merge. Set means this client was absorbed
   * into another as a billing profile and only survives as a tombstone.
   */
  merged_into_client_id?: string | null;
  merged_at?: string | null;
  /** Date the relationship began; null falls back to created_at. */
  client_since?: string | null;
  created_at: string;
  updated_at: string;
  properties?: ({[key: string]: any} & {
    industry?: string;
    company_size?: string;
    annual_revenue?: string;
    primary_contact_id?: string;
    primary_contact_name?: string;
    status?: string;
    type?: string;
    billing_address?: string;
    notes?: string;
    payment_terms?: string;
    website?: string;
    parent_client_id?: string;
    parent_client_name?: string;
    last_contact_date?: string;
    logo?: string;
  }) | null;
  parent_client_id?: string | null;
  contract_line_id?: string | null;
  is_default?: boolean | null;

  // Derived from credit_tracking at read time; not a stored column.
  credit_balance?: number;
  tax_id_number?: string;
  notes_document_id?: string | null;
  payment_terms?: string;
  billing_cycle: BillingCycleType;
  credit_limit?: number;
  preferred_payment_method?: string;
  auto_invoice?: boolean;
  invoice_delivery_method?: string;
  region_code?: string | null;
  tax_region?: string;
  is_tax_exempt: boolean;
  tax_exemption_certificate?: string;
  timezone?: string;
  invoice_template_id?: string;
  billing_contact_id?: string;
  billing_email?: string;
  account_manager_full_name?: string;
  account_manager_id?: string | null;
  logoUrl?: string | null;
  /** Uncropped wordmark, when the square logo was cut from a wider image. */
  logoWideUrl?: string | null;
  entra_tenant_id?: string | null;

  [key: string]: any;
}

export interface IClientLocation extends TenantEntity {
  location_id: string;
  client_id: string;
  location_name?: string;
  address_line1: string;
  address_line2?: string;
  address_line3?: string;
  city: string;
  state_province?: string;
  postal_code?: string;
  country_code: string;
  country_name: string;
  region_code?: string | null;
  is_billing_address?: boolean;
  /**
   * Billing profile new tickets at this location start with (F046). A location
   * is not the segment — one location can carry several profiles — so this only
   * seeds a soft default; attribution is still decided by the resolution chain.
   */
  default_billing_profile_id?: string | null;
  is_shipping_address?: boolean;
  is_default?: boolean;
  phone?: string;
  /** Stored separately; never packed into phone. */
  phone_extension?: string | null;
  fax?: string;
  /** Stored separately; never packed into fax. */
  fax_extension?: string | null;
  email?: string;
  notes?: string;
  is_active?: boolean;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export interface ClientLocationContact {
  contact_name_id: string;
  full_name: string;
  is_primary: boolean | null;
}

/** A location read projection; hidden values are null and cannot be edited in the form. */
export type ClientLocationView = {
  [Field in keyof IClientLocation]: IClientLocation[Field] | null;
} & Pick<IClientLocation, 'location_id' | 'client_id'> & {
  redactedFields?: Array<keyof IClientLocation>;
  writeRestrictedFields?: Array<keyof IClientLocation>;
  quickViewResources?: {
    canReadEquipment: boolean;
  };
};

// Type for client with default location data joined
export interface IClientWithLocation extends IClient {
  location_email?: string;
  location_phone?: string;
  location_phone_extension?: string | null;
  location_country_code?: string | null;
  location_address?: string;
}

/**
 * Input type for creating a new client.
 */
export interface CreateClientInput {
  client_name: string;
  client_type?: 'company' | 'individual';
  url?: string;
  phone_no?: string;
  email?: string;
  address?: string;
  address_2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  default_currency_code?: string;
  notes?: string;
  properties?: Record<string, any>;
  parent_client_id?: string;
  contract_line_id?: string;
  is_default?: boolean;
}

/**
 * Input type for updating an existing client.
 */
export interface UpdateClientInput {
  client_name?: string;
  client_type?: 'company' | 'individual';
  url?: string;
  phone_no?: string;
  email?: string;
  address?: string;
  address_2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  default_currency_code?: string;
  notes?: string;
  is_inactive?: boolean;
  properties?: Record<string, any>;
  parent_client_id?: string;
  contract_line_id?: string;
}

export interface ClientCreationOptions {
  skipTaxSettings?: boolean;
  skipEmailSuffix?: boolean;
}
