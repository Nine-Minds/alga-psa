import type { Knex } from 'knex';
import { checkMultiplePermissions } from '@alga-psa/auth/rbac';
import { createClientScopeContext, type ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { featureFlags, featureFlagsAreDisabled } from '@alga-psa/core/server';
import { algapayAdjustmentTables, tenantDb, type AlgapayAdjustmentMode, type AlgapayAdjustmentRow } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { z } from 'zod';
import { ALGAPAY_FEATURE_FLAG } from './connectionConfig';

export const ALGAPAY_ADJUSTMENTS_FLAG = 'alga-pay-adjustments';

const uuid = z.string().uuid();

export function isAlgaPayAdjustmentStaff(user: IUserWithRoles, tenant: string): boolean {
  return user.user_type === 'internal' && !user.is_inactive && user.tenant === tenant
    && uuid.safeParse(tenant).success && uuid.safeParse(user.user_id).success;
}

async function isEvaluatedFlagEnabled(flag: string, user: IUserWithRoles, tenant: string): Promise<boolean> {
  try {
    const result = await featureFlags.evaluate(flag, { tenantId: tenant, userId: user.user_id });
    return result.status === 'evaluated' && result.enabled === true;
  } catch {
    return false;
  }
}

export function isAlgaPayAdjustmentReceiptEnabled(user: IUserWithRoles, tenant: string): Promise<boolean> {
  return isEvaluatedFlagEnabled(ALGAPAY_FEATURE_FLAG, user, tenant);
}

/** Checks S4 admission after the main AlgaPay flag has been verified. */
export async function isAlgaPayAdjustmentAdmissionOpen(user: IUserWithRoles, tenant: string): Promise<boolean> {
  return !featureFlagsAreDisabled() && isEvaluatedFlagEnabled(ALGAPAY_ADJUSTMENTS_FLAG, user, tenant);
}

/** Gates entry into new work. Authorization of an accepted obligation is separate. */
export async function isAlgaPayAdjustmentAdmissionEnabled(user: IUserWithRoles, tenant: string): Promise<boolean> {
  return isAlgaPayAdjustmentStaff(user, tenant) && !featureFlagsAreDisabled()
    && await isAlgaPayAdjustmentReceiptEnabled(user, tenant)
    && isAlgaPayAdjustmentAdmissionOpen(user, tenant);
}

export async function resolveAlgaPayAdjustmentPermissions(
  conn: Knex, user: IUserWithRoles, tenant: string,
): Promise<readonly AlgapayAdjustmentMode[]> {
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return [];
  const [{ granted: refund }, { granted: credit }] = await checkMultiplePermissions(user, [
    { resource: 'algapay', action: 'refund' },
    { resource: 'credit', action: 'create' },
  ], conn);
  const modes: AlgapayAdjustmentMode[] = [];
  if (refund) modes.push('refund', 'repayment');
  if (credit) modes.push('credit');
  if (refund && credit) modes.push('split');
  return modes;
}

export async function readAlgaPayAdjustmentInvoice(
  conn: Knex, tenant: string, clientScope: ClientScopeContext, invoiceId: string,
) {
  const db = tenantDb(conn, tenant);
  const narrowing = await clientScope.narrowing('client', 'client');
  const invoice = db.table('invoices as invoice').where('invoice.invoice_id', invoiceId);
  db.tenantJoin(invoice, 'clients as client', 'client.client_id', 'invoice.client_id');
  return narrowing.apply(invoice).first<{
    invoice_id: string;
    client_id: string;
    invoice_number: string | null;
    currency_code: string;
    client_name: string;
    billing_profile_id: string | null;
  }>('invoice.invoice_id', 'invoice.client_id', 'invoice.invoice_number', 'invoice.currency_code',
    'client.client_name', 'invoice.billing_profile_id');
}

export async function readCurrentAlgaPayAdjustmentStaff(conn: Knex, user: IUserWithRoles, tenant: string) {
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return null;
  const current = await tenantDb(conn, tenant).table('users').where({ user_id: user.user_id })
    .first<Pick<IUserWithRoles, 'user_type' | 'is_inactive' | 'contact_id'>>('user_type', 'is_inactive', 'contact_id');
  // Clear session roles so scope resolution uses the current database memberships.
  const principal = current && { ...user, ...current, roles: [], role_ids: [] };
  return principal && isAlgaPayAdjustmentStaff(principal, tenant) ? principal : null;
}

export async function hasAlgaPayAdjustmentScope(
  conn: Knex, user: IUserWithRoles, tenant: string, adjustment: AlgapayAdjustmentRow,
) {
  const scope = await createClientScopeContext(conn, tenant, user);
  const invoice = await readAlgaPayAdjustmentInvoice(conn, tenant, scope, adjustment.source_invoice_id);
  return Boolean(invoice && invoice.client_id === adjustment.client_id &&
    invoice.billing_profile_id === adjustment.billing_profile_id && invoice.currency_code === adjustment.currency_code);
}

export type AlgaPayAdjustmentOperation =
  | { kind: 'adjust'; mode: AlgapayAdjustmentMode }
  | { kind: 'retry' | 'convert' | 'release'; adjustmentId: string; legId: string };

/**
 * Recheck inside the command transaction. For new work, pair the mode decision
 * with admission, invoice access and S3 source verification.
 */
export async function authorizeAlgaPayAdjustmentOperation(
  conn: Knex, user: IUserWithRoles, tenant: string, operation: AlgaPayAdjustmentOperation,
): Promise<boolean> {
  const modes = await resolveAlgaPayAdjustmentPermissions(conn, user, tenant);
  if (operation.kind === 'adjust') return modes.includes(operation.mode);
  if (!modes.length || (operation.kind === 'convert' && !modes.includes('split'))) return false;
  if (!uuid.safeParse(operation.adjustmentId).success || !uuid.safeParse(operation.legId).success) return false;

  // Recovery scope comes from the original persisted adjustment and the affected leg.
  const ledger = algapayAdjustmentTables(conn, tenant);
  const [adjustment, leg] = await Promise.all([
    ledger.adjustments().findOne({ adjustment_id: operation.adjustmentId }),
    ledger.legs().findOne({ adjustment_id: operation.adjustmentId, leg_id: operation.legId }),
  ]);
  if (!adjustment || !leg) return false;
  if (!await hasAlgaPayAdjustmentScope(conn, user, tenant, adjustment)) return false;

  if (operation.kind === 'convert') {
    return leg.kind === 'cash' && (adjustment.mode === 'refund' || adjustment.mode === 'split');
  }
  return leg.kind === 'cash' ? modes.includes('refund') : adjustment.mode !== 'repayment' && modes.includes('credit');
}
