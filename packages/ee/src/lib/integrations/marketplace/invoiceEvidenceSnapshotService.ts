/**
 * Community Edition inert stubs for invoice-linked marketplace licence evidence
 * snapshot persistence and authorized read services
 * (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type { Knex } from 'knex';
import type { MarketplaceBoundInvoiceVersionStamp } from './invoiceProtectionContracts';
import {
  MarketplaceInvoiceEvidenceSnapshotError,
  type MarketplaceClientSafeInvoiceEvidenceSnapshot,
  type MarketplaceInternalInvoiceEvidenceSnapshot,
} from './invoiceEvidenceSnapshotContracts';

export const MARKETPLACE_INVOICE_EVIDENCE_SNAPSHOT_TABLES = {
  snapshots: 'marketplace_invoice_evidence_snapshots',
  segments: 'marketplace_invoice_evidence_snapshot_segments',
} as const;

export function marketplaceInvoiceEvidenceSnapshotTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): never {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'marketplaceInvoiceEvidenceSnapshotTables requires Alga PSA Enterprise Edition.'
  );
}

export interface CaptureDraftInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly capturedBy?: string | null;
}

export interface CaptureDraftInvoiceEvidenceSnapshotResult {
  readonly action: 'captured' | 'refreshed' | 'skipped_unbound' | 'preserved_finalized';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

export interface FinalizeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly finalizedAt?: Date | string | null;
  readonly finalizedBy?: string | null;
  readonly verifiedStamp?: MarketplaceBoundInvoiceVersionStamp | null;
}

export interface FinalizeInvoiceEvidenceSnapshotResult {
  readonly action: 'finalized' | 'already_finalized' | 'skipped_unbound';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

export interface UnfinalizeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
}

export interface UnfinalizeInvoiceEvidenceSnapshotResult {
  readonly action: 'reopened' | 'already_draft' | 'skipped_unbound';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

export interface MarketplaceInvoiceEvidenceActor {
  readonly user_id: string;
  readonly tenant?: string | null;
  readonly user_type?: string | null;
  readonly contact_id?: string | null;
  readonly clientId?: string | null;
}

export interface ReadInternalInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly user: MarketplaceInvoiceEvidenceActor;
}

export interface ReadClientSafeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly user: MarketplaceInvoiceEvidenceActor;
  readonly allowDraftPreviewForInternal?: boolean;
}

export async function captureDraftInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CaptureDraftInvoiceEvidenceSnapshotInput
): Promise<CaptureDraftInvoiceEvidenceSnapshotResult> {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'captureDraftInvoiceEvidenceSnapshot requires Alga PSA Enterprise Edition.'
  );
}

export async function finalizeInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: FinalizeInvoiceEvidenceSnapshotInput
): Promise<FinalizeInvoiceEvidenceSnapshotResult> {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'finalizeInvoiceEvidenceSnapshot requires Alga PSA Enterprise Edition.'
  );
}

export async function unfinalizeInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UnfinalizeInvoiceEvidenceSnapshotInput
): Promise<UnfinalizeInvoiceEvidenceSnapshotResult> {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'unfinalizeInvoiceEvidenceSnapshot requires Alga PSA Enterprise Edition.'
  );
}

export async function deleteDraftInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _invoiceId: string
): Promise<{ readonly deleted: boolean }> {
  return { deleted: false };
}

export async function readInternalInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadInternalInvoiceEvidenceSnapshotInput
): Promise<MarketplaceInternalInvoiceEvidenceSnapshot | null> {
  return null;
}

export async function readClientSafeInvoiceEvidenceSnapshot(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadClientSafeInvoiceEvidenceSnapshotInput
): Promise<MarketplaceClientSafeInvoiceEvidenceSnapshot | null> {
  return null;
}
