'use server';

import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  authorizeTicketRecordAccess,
  TicketRecordAccessDeniedError,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import type { ManualInvoiceSourceLink } from '@alga-psa/types';
import { commercialTimeEntrySql } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  generateManualInvoice,
  type ManualInvoiceItem,
  type ManualInvoiceResult,
} from './manualInvoiceActions';
// L6a1/T0-2 seam stand-in (timeEntryWorkContext): shared work is resolved only when a contributor serves the tenant.
import { BILLABLE_TICKET_MATERIAL_MODE } from '../lib/billing/ticketMaterialBilling';
import { resolveContributedWorkItem } from '../lib/billing/timeEntryWorkContext';

/**
 * Quick invoice a ticket.
 *
 * A biller picks unbilled ticket items — approved billable time entries and
 * unbilled ticket products (materials) — and creates one manual invoice tied
 * to the ticket. The invoice is produced by the existing manual-invoice
 * service, so authorization, tenant isolation, tax, totals, numbering, and
 * analytics are unchanged.
 *
 * The server is the authority on eligibility: the dialog is only ever a view
 * of `getTicketBillableItems`, and `generateTicketInvoice` re-reads the
 * selection before submission. Invoice persistence validates and locks the sources
 * inside the invoice transaction. Each selected source record is
 * claimed with a conditional update (`invoiced = false` / `is_billed = false`),
 * so a stale or concurrent selection aborts the whole invoice instead of
 * double-billing.
 */

export type TicketInvoiceActionError = ActionMessageError | ActionPermissionError;

export interface TicketBillableTimeItem {
  kind: 'time_entry';
  /** time_entries.entry_id */
  id: string;
  serviceId: string | null;
  serviceName: string | null;
  entryDate: string | null;
  billableMinutes: number;
  /** Hours; the quantity the manual charge is written with. */
  quantity: number;
  /** Cents per hour. */
  rate: number;
  /** Cents; round(hours × rate), matching manual charge net_amount. */
  amount: number;
}

export interface TicketBillableMaterialItem {
  kind: 'ticket_material';
  /** ticket_materials.ticket_material_id */
  id: string;
  serviceId: string;
  serviceName: string | null;
  quantity: number;
  /** Cents per unit. */
  rate: number;
  amount: number;
  description: string | null;
  /** `updated_at::text` as loaded; echoed back so generation bills only the reviewed version. */
  version: string;
}

export interface TicketBillableFixedFeeItem extends Omit<TicketBillableMaterialItem, 'kind'> {
  kind: 'ticket_fixed_fee';
}

export interface TicketBillableItems {
  ticketId: string;
  clientId: string;
  currencyCode: string;
  ticketNumber: string | null;
  ticketTitle: string | null;
  timeItems: TicketBillableTimeItem[];
  materialItems: TicketBillableMaterialItem[];
  fixedFeeItems: TicketBillableFixedFeeItem[];
  excludedFixedFeeCount: number;
  excludedMaterialCount: number;
}

export interface TicketInvoiceSummary {
  invoiceId: string;
  invoiceNumber: string;
  status: string;
  totalAmount: number;
  currencyCode: string;
  invoiceDate: string;
}

export interface GenerateTicketInvoiceInput {
  ticketId: string;
  timeEntryIds: string[];
  materialIds: string[];
  fixedFeeIds?: string[];
  /**
   * Loaded `version` of every selected product and fixed-fee entry, keyed by
   * id. A missing or different version rejects the invoice as SOURCE_CHANGED.
   */
  sourceVersions?: Record<string, string>;
}

export type GenerateTicketInvoiceResult = ManualInvoiceResult;

interface TicketRow {
  ticket_id: string;
  client_id: string;
  ticket_number: string | null;
  title: string | null;
}

function toIsoDate(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function dedupe(ids: string[] | undefined): string[] {
  return Array.from(new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0)));
}

async function resolveClientCurrency(knex: Knex, tenant: string, clientId: string): Promise<string> {
  const db = tenantDb(knex, tenant);
  const client = await db
    .table('clients')
    .where({ client_id: clientId })
    .first('default_currency_code');
  if (client?.default_currency_code) {
    return client.default_currency_code;
  }
  const settings = await db
    .table('default_billing_settings')
    .select('default_currency_code')
    .first();
  return settings?.default_currency_code || 'USD';
}

async function loadTicket(knex: Knex, tenant: string, ticketId: string): Promise<TicketRow | null> {
  return tenantDb(knex, tenant)
    .table('tickets')
    .where({ ticket_id: ticketId })
    .first('ticket_id', 'client_id', 'ticket_number', 'title');
}

/**
 * The work the time of a quick invoice hangs off. Native: the MSP's own ticket. L6a1/T0-2 seam stand-in:
 * when no native ticket matches, a serving contributor (co-managed shared ticket) may own the id, in which
 * case the time is `work_item_type = <contributed type>` on its local work item and the invoice carries no
 * `ticket_id` (that column is a foreign key into this tenant's own tickets).
 */
async function loadQuickInvoiceWork(knex: Knex, tenant: string, ticketId: string) {
  const ticket = await loadTicket(knex, tenant, ticketId);
  if (ticket) return { ticket, workItemType: 'ticket', workItemId: ticket.ticket_id, invoiceTicketId: ticket.ticket_id as string | undefined };
  const shared = await resolveContributedWorkItem(knex, tenant, ticketId);
  if (!shared) return null;
  return {
    ticket: { ticket_id: ticketId, client_id: shared.clientId, ticket_number: shared.ticketNumber, title: shared.title } as TicketRow,
    workItemType: shared.workItemType, workItemId: shared.workItemId, invoiceTicketId: undefined as string | undefined,
  };
}

async function authorizeNativeQuickInvoiceTicket(
  trx: Knex.Transaction,
  tenant: string,
  user: Parameters<typeof authorizeTicketRecordAccess>[0]['user'],
  work: NonNullable<Awaited<ReturnType<typeof loadQuickInvoiceWork>>>,
  action: 'read' | 'update',
): Promise<void> {
  if (work.workItemType === 'ticket') {
    await authorizeTicketRecordAccess({
      trx,
      tenant,
      user,
      ticketId: work.ticket.ticket_id,
      action,
    });
  }
}

function ticketRecordPermissionError(): GenerateTicketInvoiceResult {
  return {
    success: false,
    code: 'PERMISSION_DENIED',
    message: 'Permission denied: Cannot access ticket',
    error: 'Permission denied: Cannot access ticket',
  };
}

/**
 * Unbilled, billable ticket items for the quick-invoice dialog.
 *
 * Time: approved, positively-billable, unbilled entries tied to this ticket.
 * Products: unbilled `ticket_materials` for this ticket.
 */
export const getTicketBillableItems = withAuth(async (
  user,
  { tenant },
  ticketId: string,
): Promise<TicketBillableItems | TicketInvoiceActionError> => {
  try {
    if (!(await hasPermission(user, 'billing', 'read'))) {
      return permissionError('Permission denied: Cannot read ticket billable items');
    }
    const { knex } = await createTenantKnex();
    const work = await loadQuickInvoiceWork(knex, tenant, ticketId);
    const ticket = work?.ticket;
    if (!work || !ticket) {
      return actionError('That ticket no longer exists.', 'msp/invoicing:quickInvoice.errors.ticketNotFound');
    }
    await withTransaction(knex, (trx) => authorizeNativeQuickInvoiceTicket(trx, tenant, user, work, 'read'));

    const db = tenantDb(knex, tenant);

    const timeQuery = db.table('time_entries as te');
    db.tenantJoin(timeQuery, 'service_catalog as sc', 'sc.service_id', 'te.service_id', { type: 'left' });
    const timeRows = await timeQuery
      .where({
        'te.work_item_type': work.workItemType,
        'te.work_item_id': work.workItemId,
        'te.invoiced': false,
        'te.approval_status': 'APPROVED',
      })
      .where('te.billable_duration', '>', 0)
      .whereRaw(commercialTimeEntrySql('te'))
      .whereNotNull('te.service_id')
      .orderBy('te.start_time', 'asc')
      .select(
        'te.entry_id',
        'te.service_id',
        'te.start_time',
        'te.billable_duration',
        'sc.service_name',
        'sc.default_rate',
      );

    const materialQuery = db.table('ticket_materials as tm');
    db.tenantJoin(materialQuery, 'service_catalog as sc', 'sc.service_id', 'tm.service_id', { type: 'left' });
    const materialRows = await materialQuery
      .where({ 'tm.ticket_id': ticketId, 'tm.client_id': ticket.client_id, 'tm.is_billed': false, 'tm.billing_mode': BILLABLE_TICKET_MATERIAL_MODE })
      .orderBy('tm.created_at', 'asc')
      .select(
        'tm.ticket_material_id',
        'tm.service_id',
        'tm.quantity',
        'tm.rate',
        'tm.description',
        'tm.currency_code',
        'sc.service_name',
        knex.raw('tm.updated_at::text as source_updated_at'),
      );

    const timeItems: TicketBillableTimeItem[] = timeRows.map((row: any) => {
      const billableMinutes = Number(row.billable_duration) || 0;
      const rate = Math.max(0, Math.round(Number(row.default_rate) || 0));
      const quantity = billableMinutes / 60;
      return {
        kind: 'time_entry',
        id: row.entry_id,
        serviceId: row.service_id ?? null,
        serviceName: row.service_name ?? null,
        entryDate: toIsoDate(row.start_time),
        billableMinutes,
        quantity,
        rate,
        amount: Math.round(quantity * rate),
      };
    });

    const currencyCode = await resolveClientCurrency(knex, tenant, ticket.client_id);
    const fixedFeeQuery = db.table('ticket_fixed_fee_services as f');
    db.tenantJoin(fixedFeeQuery, 'service_catalog as sc', 'sc.service_id', 'f.service_id');
    const fixedFeeRows = await fixedFeeQuery
      .where({ 'f.ticket_id': ticketId, 'f.client_id': ticket.client_id, 'f.is_billed': false })
      .orderBy('f.created_at', 'asc')
      .select('f.entry_id', 'f.service_id', 'f.quantity', 'f.rate', 'f.description', 'f.currency_code', 'sc.service_name',
        knex.raw('f.updated_at::text as source_updated_at'));
    const fixedFeeItems: TicketBillableFixedFeeItem[] = fixedFeeRows
      .filter((row) => row.currency_code === currencyCode)
      .map((row) => ({
        kind: 'ticket_fixed_fee', id: row.entry_id, serviceId: row.service_id,
        serviceName: row.service_name, quantity: Number(row.quantity), rate: Number(row.rate),
        amount: Number(row.quantity) * Number(row.rate), description: row.description,
        version: row.source_updated_at,
      }));
    const eligibleMaterials = materialRows.filter((row: any) => row.currency_code === currencyCode);
    const materialItems: TicketBillableMaterialItem[] = eligibleMaterials.map((row: any) => {
      const quantity = Number(row.quantity) || 0;
      const rate = Math.max(0, Math.round(Number(row.rate) || 0));
      return {
        kind: 'ticket_material',
        id: row.ticket_material_id,
        serviceId: row.service_id,
        serviceName: row.service_name ?? null,
        quantity,
        rate,
        amount: Math.round(quantity * rate),
        description: row.description ?? null,
        version: row.source_updated_at,
      };
    });

    return {
      ticketId,
      clientId: ticket.client_id,
      currencyCode,
      excludedMaterialCount: materialRows.length - eligibleMaterials.length,
      ticketNumber: ticket.ticket_number ?? null,
      ticketTitle: ticket.title ?? null,
      timeItems,
      materialItems,
      fixedFeeItems,
      excludedFixedFeeCount: fixedFeeRows.length - fixedFeeItems.length,
    };
  } catch (error) {
    if (error instanceof TicketRecordAccessDeniedError) {
      return permissionError(error.message);
    }
    throw error;
  }
});

/**
 * Create a manual invoice from selected unbilled ticket items.
 *
 * Re-reads every selected id under the ticket before building charges. A
 * selection that is empty, foreign to the ticket, unapproved, already billed,
 * or removed is rejected before any invoice row is written. The per-charge
 * conditional claim inside the manual-invoice transaction closes the remaining
 * race.
 */
export const generateTicketInvoice = withAuth(async (
  user,
  { tenant },
  input: GenerateTicketInvoiceInput,
): Promise<GenerateTicketInvoiceResult> => {
  if (!(await hasPermission(user, 'billing', 'create'))) {
    return {
      success: false,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: billing create required',
      error: 'Permission denied: billing create required',
    };
  }

  const { knex } = await createTenantKnex();
  const work = await loadQuickInvoiceWork(knex, tenant, input.ticketId);
  const ticket = work?.ticket;
  if (!work || !ticket) {
    return {
      success: false,
      code: 'CLIENT_NOT_FOUND',
      message: 'That ticket no longer exists.',
      error: 'That ticket no longer exists.',
    };
  }
  try {
    await withTransaction(knex, (trx) => authorizeNativeQuickInvoiceTicket(trx, tenant, user, work, 'update'));
  } catch (error) {
    if (error instanceof TicketRecordAccessDeniedError) return ticketRecordPermissionError();
    throw error;
  }

  const timeEntryIds = dedupe(input.timeEntryIds);
  const materialIds = dedupe(input.materialIds);
  const fixedFeeIds = dedupe(input.fixedFeeIds);
  if (timeEntryIds.length === 0 && materialIds.length === 0 && fixedFeeIds.length === 0) {
    return {
      success: false,
      code: 'INVALID_QUANTITY',
      message: 'Select at least one billable item to invoice.',
      error: 'Select at least one billable item to invoice.',
    };
  }

  const db = tenantDb(knex, tenant);

  const timeQuery = db.table('time_entries as te');
  db.tenantJoin(timeQuery, 'service_catalog as sc', 'sc.service_id', 'te.service_id', { type: 'left' });
  const timeRows: any[] = timeEntryIds.length === 0
    ? []
    : await timeQuery
        .whereIn('te.entry_id', timeEntryIds)
        .where({
          'te.work_item_type': work.workItemType,
          'te.work_item_id': work.workItemId,
          'te.invoiced': false,
          'te.approval_status': 'APPROVED',
        })
        .where('te.billable_duration', '>', 0)
        .whereRaw(commercialTimeEntrySql('te'))
        .whereNotNull('te.service_id')
        .select(
          'te.entry_id',
          'te.service_id',
          'te.start_time',
          'te.billable_duration',
          'sc.service_name',
          'sc.default_rate',
        );

  const materialQuery = db.table('ticket_materials as tm');
  db.tenantJoin(materialQuery, 'service_catalog as sc', 'sc.service_id', 'tm.service_id', { type: 'left' });
  const materialRows: any[] = materialIds.length === 0
    ? []
    : await materialQuery
        .whereIn('tm.ticket_material_id', materialIds)
        .where({ 'tm.ticket_id': input.ticketId, 'tm.client_id': ticket.client_id, 'tm.is_billed': false, 'tm.billing_mode': BILLABLE_TICKET_MATERIAL_MODE })
        .select('tm.ticket_material_id', 'tm.service_id', 'tm.quantity', 'tm.rate', 'tm.description', 'tm.currency_code',
          'sc.service_name',
          knex.raw('tm.updated_at::text as source_updated_at'));

  const fixedFeeQuery = db.table('ticket_fixed_fee_services as f');
  db.tenantJoin(fixedFeeQuery, 'service_catalog as sc', 'sc.service_id', 'f.service_id');
  const fixedFeeRows = fixedFeeIds.length === 0 ? [] : await fixedFeeQuery
    .whereIn('f.entry_id', fixedFeeIds)
    .where({ 'f.ticket_id': input.ticketId, 'f.client_id': ticket.client_id, 'f.is_billed': false })
    .select('f.entry_id', 'f.service_id', 'f.quantity', 'f.rate', 'f.description', 'f.currency_code', 'sc.service_name',
      knex.raw('f.updated_at::text as source_updated_at'));

  if (timeRows.length !== timeEntryIds.length || materialRows.length !== materialIds.length || fixedFeeRows.length !== fixedFeeIds.length) {
    return {
      success: false,
      code: 'SOURCE_ALREADY_BILLED',
      params: {
        recordId: `${timeEntryIds.length - timeRows.length} time item(s), ${materialIds.length - materialRows.length} product item(s), ${fixedFeeIds.length - fixedFeeRows.length} fixed-fee item(s)`,
      },
      message:
        'Some selected items are no longer billable (already invoiced, not approved, or removed). Refresh and try again.',
      error:
        'Some selected items are no longer billable (already invoiced, not approved, or removed). Refresh and try again.',
    };
  }

  const versions = input.sourceVersions ?? {};
  const changedSource = [
    ...materialRows.map((row) => ({ id: row.ticket_material_id, version: row.source_updated_at })),
    ...fixedFeeRows.map((row) => ({ id: row.entry_id, version: row.source_updated_at })),
  ].find(({ id, version }) => !versions[id] || versions[id] !== version);
  if (changedSource) {
    const message = 'A product or fixed-fee service changed or was already billed. Refresh the charges and try again.';
    return {
      success: false, code: 'SOURCE_CHANGED', params: { recordId: changedSource.id }, message, error: message,
    };
  }

  const currencyCode = await resolveClientCurrency(knex, tenant, ticket.client_id);
  if (materialRows.some(row => row.currency_code !== currencyCode)) {
    return {
      success: false, code: 'SOURCE_CURRENCY_MISMATCH',
      message: 'The selected product currency does not match the invoice.',
      error: 'The selected product currency does not match the invoice.',
    };
  }
  if (fixedFeeRows.some(row => row.currency_code !== currencyCode)) {
    return {
      success: false, code: 'SOURCE_CURRENCY_MISMATCH',
      message: 'The selected fixed-fee service currency does not match the invoice.',
      error: 'The selected fixed-fee service currency does not match the invoice.',
    };
  }

  const items: ManualInvoiceItem[] = [];

  for (const row of timeRows) {
    const billableMinutes = Number(row.billable_duration) || 0;
    const rate = Math.max(0, Math.round(Number(row.default_rate) || 0));
    const sourceLink: ManualInvoiceSourceLink = {
      kind: 'time_entry',
      entryId: row.entry_id,
    };
    items.push({
      service_id: row.service_id,
      quantity: billableMinutes / 60,
      rate,
      description: row.service_name || 'Billable time',
      source_link: sourceLink,
    });
  }

  for (const row of materialRows) {
    const sourceLink: ManualInvoiceSourceLink = {
      kind: 'ticket_material',
      materialId: row.ticket_material_id,
      updatedAt: row.source_updated_at,
    };
    items.push({
      service_id: row.service_id,
      quantity: Number(row.quantity) || 0,
      rate: Math.max(0, Math.round(Number(row.rate) || 0)),
      description: row.description || row.service_name || 'Product',
      source_link: sourceLink,
    });
  }

  for (const row of fixedFeeRows) {
    items.push({
      service_id: row.service_id, quantity: Number(row.quantity), rate: Number(row.rate),
      description: row.description || row.service_name,
      source_link: { kind: 'ticket_fixed_fee', entryId: row.entry_id, updatedAt: row.source_updated_at },
    });
  }

  return generateManualInvoice({
    clientId: ticket.client_id,
    items,
    ticket_id: work.invoiceTicketId,
    currency_code: currencyCode,
  });
});

/** Invoices already associated with this ticket, newest first. */
export const getTicketInvoices = withAuth(async (
  user,
  { tenant },
  ticketId: string,
): Promise<TicketInvoiceSummary[] | TicketInvoiceActionError> => {
  try {
    if (!(await hasPermission(user, 'billing', 'read'))) {
      return permissionError('Permission denied: Cannot read ticket invoices');
    }
    const { knex } = await createTenantKnex();
    const work = await loadQuickInvoiceWork(knex, tenant, ticketId);
    if (!work) {
      return actionError('That ticket no longer exists.', 'msp/invoicing:quickInvoice.errors.ticketNotFound');
    }
    await withTransaction(knex, (trx) => authorizeNativeQuickInvoiceTicket(trx, tenant, user, work, 'read'));
    const rows = await tenantDb(knex, tenant)
      .table('invoices')
      .where({ ticket_id: ticketId })
      .orderBy('invoice_date', 'desc')
      .select('invoice_id', 'invoice_number', 'status', 'total_amount', 'currency_code', 'invoice_date');

    return rows.map((row: any) => ({
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      status: row.status,
      totalAmount: Number(row.total_amount) || 0,
      currencyCode: row.currency_code,
      invoiceDate: toIsoDate(row.invoice_date) ?? '',
    }));
  } catch (error) {
    if (error instanceof TicketRecordAccessDeniedError) {
      return permissionError(error.message);
    }
    throw error;
  }
});
