/**
 * Community Edition inert stub for marketplace contract-item binding storage.
 *
 * Marketplace contract-item binding tables exist only in Enterprise Edition
 * migrations; writes fail fast with `edition_unavailable`, while read helpers
 * return inert null/empty values. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type { MarketplaceCostSourceKind } from './catalogMappingContracts';
import {
  MarketplaceContractBindingError,
  type ContractItemBindingCandidate,
  type MarketplaceContractBindingStatus,
  type MarketplaceQuantityAuthority,
  type ResolvedEffectiveBindingsResult,
} from './contractBindingContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace contract-item bindings are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceContractBindingError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export const MARKETPLACE_CONTRACT_BINDING_TABLES = {
  bindings: 'marketplace_contract_item_bindings',
} as const;

export interface MarketplaceContractItemBindingRow
  extends ContractItemBindingCandidate {
  tenant: string;
  bound_by: string | null;
  binding_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceContractItemBindingWithClientRow
  extends MarketplaceContractItemBindingRow {
  client_id: string;
  contract_id: string;
}

export interface MarketplaceContractBindingTableAccessors {
  bindings: () => Knex.QueryBuilder<
    MarketplaceContractItemBindingRow,
    MarketplaceContractItemBindingRow[]
  >;
}

export function marketplaceContractBindingTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceContractBindingTableAccessors {
  editionUnavailable();
}

export interface CreateContractItemBindingInput {
  bindingId?: string;
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  subjectMappingId?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  quantityAuthority: MarketplaceQuantityAuthority;
  measure: string;
  unitOfMeasure: string;
  staleAfterMs?: number | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplaceContractBindingStatus;
  boundBy?: string | null;
  bindingNote?: string | null;
  metadata?: Record<string, unknown>;
}

export async function createContractItemBinding(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateContractItemBindingInput
): Promise<MarketplaceContractItemBindingRow> {
  editionUnavailable();
}

export interface CloseContractItemBindingInput {
  bindingId: string;
  effectiveEnd: Date | string;
}

export async function closeContractItemBinding(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CloseContractItemBindingInput
): Promise<MarketplaceContractItemBindingRow> {
  editionUnavailable();
}

export interface UpdateContractItemBindingStatusInput {
  bindingId: string;
  status: MarketplaceContractBindingStatus;
}

export async function updateContractItemBindingStatus(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UpdateContractItemBindingStatusInput
): Promise<MarketplaceContractItemBindingRow> {
  editionUnavailable();
}

export async function getContractItemBinding(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _bindingId: string
): Promise<MarketplaceContractItemBindingRow | null> {
  return null;
}

export interface ListContractItemBindingsFilter {
  clientId?: string;
  clientContractId?: string;
  contractLineId?: string;
  serviceId?: string;
  configId?: string | null;
  subjectMappingId?: string;
  supplierOfferId?: string;
  quantityAuthority?: MarketplaceQuantityAuthority;
  measure?: string;
  status?: MarketplaceContractBindingStatus;
  activeAsOf?: Date | string;
  periodStart?: Date | string;
  periodEnd?: Date | string;
}

export async function listContractItemBindings(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListContractItemBindingsFilter
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  return [];
}

export type ResolveEffectiveContractItemBindingsInput = {
  clientId?: string;
  clientContractId?: string;
  contractLineId?: string;
  serviceId?: string;
  configId?: string | null;
  measure?: string;
} & (
  | { asOf: Date | string }
  | { periodStart: Date | string; periodEnd: Date | string }
);

export async function resolveEffectiveContractItemBindings(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolveEffectiveContractItemBindingsInput
): Promise<ResolvedEffectiveBindingsResult<MarketplaceContractItemBindingWithClientRow>> {
  return {
    bindings: [],
    overlappingPairs: [],
    overlappingBindingIdsByBindingId: new Map(),
    hasOverlappingAuthority: false,
  };
}
