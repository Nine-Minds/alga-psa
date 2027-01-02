// @ts-nocheck
'use server';

import { readInvoiceSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { isClientUserType } from '@alga-psa/types';
import { restrictToInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { resolveFlaggedPortalInvoiceScope } from '../lib/portalInvoiceScope';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import {
  IInvoice,
  InvoiceViewModel,
  IInvoiceCharge,
  InvoiceBundleRowsLayout,
  WasmInvoiceViewModel,
} from '@alga-psa/types';
import { createTenantKnex } from '@alga-psa/db';
import { toPlainDate, formatLocationAddress } from '@alga-psa/core';
import Invoice from '@alga-psa/billing/models/invoice';
import { templateUsesComponentPricing, decideBundleLoad } from '@alga-psa/billing/lib/invoice-template-ast/componentPricing';
import { extractBundleRowsLayout } from '@alga-psa/billing/lib/invoice-template-ast/bundleChildRows';
import { resolveClientInvoiceTemplate } from '../lib/resolveClientInvoiceTemplate';
import { getClientContractPurchaseOrderContext, getPurchaseOrderConsumedCents } from '@alga-psa/billing/services/purchaseOrderService';
import { withAuth } from '@alga-psa/auth';
import { withSerializableAuth } from './serializableAuth';
import { INVOICE_ACTION_CAPABILITY } from './invoiceActionCapabilities';
import { findInvoiceVoidStateRefusal } from '../services/accountingSync/invoiceExportGuards';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  permissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { enrichContractChangeDescriptions } from '../lib/billing/contractChangeInvoiceProjection.server';

type InvoiceQueryUser = {
  user_id: string;
  user_type?: string | null;
  contact_id?: string | null;
  clientId?: string | null;
};

/**
 * Resolve the client_id a client-portal caller is scoped to (from the session
 * user or their contact record). Only call for user_type === 'client'.
 */
async function getClientPortalUserClientId(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: InvoiceQueryUser
): Promise<string | null> {
  if (typeof user.clientId === 'string' && user.clientId.length > 0) {
    return user.clientId;
  }
  if (!user.contact_id) {
    return null;
  }
  const contact = await tenantDb(knex, tenant).table('contacts')
    .where({ contact_name_id: user.contact_id })
    .select('client_id')
    .first<{ client_id: string | null }>();
  return contact?.client_id ?? null;
}

/**
 * Client portal users hold client-flagged copies of billing:read, so the
 * permission check alone does not scope results to their own client. For
 * client callers, verify the target invoice belongs to their client; drafts
 * are never exposed to the portal (mirrors validateClientInvoiceAccess in
 * client-portal's client-billing actions). Internal callers are unaffected.
 */
async function assertClientPortalInvoiceAccess(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: InvoiceQueryUser,
  invoiceId: string
): Promise<ActionPermissionError | null> {
  if (!isClientUserType(user.user_type)) {
    return null;
  }
  const portalClientId = await getClientPortalUserClientId(knex, tenant, user);
  if (!portalClientId) {
    return permissionError('Permission denied: invoice access denied', 'msp/invoicing:errors.permissions.invoiceAccess');
  }
  const query = tenantDb(knex, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .whereNot('status', 'draft')
    // Waiting for its accounting-system number: not client-facing yet.
    .whereNot('invoice_number_source', 'pending_external');
  // A sibling billing profile's invoice reads exactly like a missing one.
  const scope = await resolveFlaggedPortalInvoiceScope(knex, tenant, user);
  if (scope) restrictToInvoiceScope(query, scope, 'billing_profile_id');
  const invoice = await query.first('client_id');
  if (!invoice || invoice.client_id !== portalClientId) {
    return permissionError('Permission denied: invoice access denied', 'msp/invoicing:errors.permissions.invoiceAccess');
  }
  return null;
}

// Types for paginated invoice fetching
export interface FetchInvoicesOptions {
  page?: number;
  pageSize?: number;
  searchTerm?: string;
  status?: 'draft' | 'finalized' | 'all';
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface PaginatedInvoicesResult {
  invoices: InvoiceViewModel[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

function buildInvoiceDetailServicePeriodSubquery(
  db: ReturnType<typeof tenantDb>,
  aggregate: 'min' | 'max',
  outerInvoiceAlias: string,
): Knex.QueryBuilder {
  const servicePeriodColumn = aggregate === 'min'
    ? 'iid.service_period_start'
    : 'iid.service_period_end';
  const subquery = db.subquery('invoice_charges as ic')
    .whereRaw('?? = ??', ['ic.invoice_id', `${outerInvoiceAlias}.invoice_id`]);

  if (aggregate === 'min') {
    subquery.min(servicePeriodColumn);
  } else {
    subquery.max(servicePeriodColumn);
  }

  db.tenantJoin(subquery, 'invoice_charge_details as iid', 'ic.item_id', 'iid.item_id');

  return db.tenantWhereColumn(subquery, 'ic.tenant', `${outerInvoiceAlias}.tenant`);
}

/**
 * How many billing profiles the invoice's client holds — the D6 invisibility
 * rule, resolved in the listing query so a single-profile client's invoice
 * carries no profile UI at all.
 */
function buildClientBillingProfileCountSubquery(
  db: ReturnType<typeof tenantDb>,
  outerInvoiceAlias: string,
): Knex.QueryBuilder {
  const subquery = db.subquery('client_billing_profiles as cbp')
    .whereRaw('?? = ??', ['cbp.client_id', `${outerInvoiceAlias}.client_id`])
    .count('cbp.billing_profile_id');

  return db.tenantWhereColumn(subquery, 'cbp.tenant', `${outerInvoiceAlias}.tenant`);
}

async function enrichInvoiceWithProjectRenderingData(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  invoice: InvoiceViewModel,
): Promise<InvoiceViewModel> {
  const db = tenantDb(knex, tenant);
  // Delivered rows are never rewritten for a presentation repair. Where the
  // canonical companion ledger still exists, derive their display text at read
  // time; legacy rows without source data keep their honest stored wording.
  invoice = await enrichContractChangeDescriptions(knex, tenant, invoiceId, invoice);
  const projectQuery = db.table('invoices as invoice');
  db.tenantJoin(projectQuery, 'projects as project', 'invoice.project_id', 'project.project_id', { type: 'left' });
  const project = await projectQuery
    .where('invoice.invoice_id', invoiceId)
    .first(
      'invoice.project_id',
      'project.project_name',
      'project.project_number',
    );

  const scheduleLinesQuery = db.table('project_billing_schedule_entries as entry');
  db.tenantJoin(scheduleLinesQuery, 'project_billing_configs as config', 'entry.config_id', 'config.config_id');
  db.tenantJoin(scheduleLinesQuery, 'projects as project', 'config.project_id', 'project.project_id');
  db.tenantJoin(scheduleLinesQuery, 'project_phases as phase', 'entry.phase_id', 'phase.phase_id', { type: 'left' });
  const scheduleLines = await scheduleLinesQuery
    .where('entry.invoice_id', invoiceId)
    .whereNotNull('entry.invoice_charge_id')
    .select(
      'entry.invoice_charge_id as item_id',
      'project.project_id',
      'project.project_name',
      'project.project_number',
      'phase.phase_name',
    );

  const timeLinesQuery = db.table('invoice_time_entries as invoice_time');
  db.tenantJoin(timeLinesQuery, 'time_entries as entry', 'invoice_time.entry_id', 'entry.entry_id');
  db.tenantJoin(timeLinesQuery, 'project_tasks as task', 'entry.work_item_id', 'task.task_id', { type: 'left' });
  db.tenantJoin(timeLinesQuery, 'project_phases as phase', 'task.phase_id', 'phase.phase_id', { type: 'left' });
  db.tenantJoin(timeLinesQuery, 'projects as project', 'phase.project_id', 'project.project_id', { type: 'left' });
  db.tenantJoin(timeLinesQuery, 'project_billing_configs as config', 'project.project_id', 'config.project_id');
  const timeLines = await timeLinesQuery
    .where('invoice_time.invoice_id', invoiceId)
    .whereNotNull('invoice_time.item_id')
    .whereNotNull('project.project_id')
    .where('config.billing_model', 'time_and_materials')
    .select(
      'invoice_time.item_id',
      'project.project_id',
      'project.project_name',
      'project.project_number',
      'phase.phase_name',
    );

  const projectByItemId = new Map(
    [...scheduleLines, ...timeLines].map((line) => [String(line.item_id), line]),
  );
  const invoiceCharges = invoice.invoice_charges.map((charge) => {
    const lineProject = projectByItemId.get(charge.item_id)
      ?? (project?.project_id && charge.service_id && charge.is_discount !== true
        ? project
        : null);
    if (!lineProject) {
      return charge;
    }
    return {
      ...charge,
      project_id: lineProject.project_id,
      project_name: lineProject.project_name,
      project_number: lineProject.project_number,
      project_phase_name: lineProject.phase_name ?? null,
      category: `Project: ${lineProject.project_name}`,
      item_type: 'project',
    };
  });

  const enrichedInvoice = {
    ...invoice,
    invoice_charges: invoiceCharges,
  };
  return project?.project_id
    ? {
        ...enrichedInvoice,
        project_id: project.project_id,
        project_name: project.project_name,
        project_number: project.project_number,
      }
    : enrichedInvoice;
}

// Helper function to create basic invoice view model
async function getBasicInvoiceViewModel(invoice: IInvoice, client: any): Promise<InvoiceViewModel> {
  // Debug the invoice data, especially for the problematic invoice
  if (invoice.invoice_id === '758752dd-9aa4-43cb-945e-7232903f6615') {
    console.log('Processing problematic invoice:', {
      invoice_id: invoice.invoice_id,
      invoice_number: invoice.invoice_number,
      total_amount: invoice.total_amount,
      total_amount_type: typeof invoice.total_amount,
      subtotal: invoice.subtotal,
      tax: invoice.tax
    });
  }
  
  // Ensure total_amount is properly converted to a number
  const totalAmount = Number(invoice.total_amount);
  
  return {
    invoice_id: invoice.invoice_id,
    invoice_number: invoice.invoice_number,
    invoice_number_source: invoice.invoice_number_source ?? 'alga',
    client_id: invoice.client_id,
    po_number: invoice.po_number ?? null,
    ...readInvoiceSnapshot(invoice),
    payment_method: invoice.payment_method ?? null,
    client_contract_id: invoice.client_contract_id ?? null,
    client: {
      name: client.client_name,
      logo: client.logo || '',
      address: client.address || ''
    },
    // Present only on the listings that select them; a listing that does not
    // ask leaves every profile surface hidden, as it was before profiles.
    billing_profile_id: (invoice as any).billing_profile_id ?? null,
    billing_profile_name: (invoice as any).billing_profile_name ?? null,
    client_has_multiple_billing_profiles:
      Number((invoice as any).client_billing_profile_count ?? 0) > 1,
    contact: {
      name: '',  // Contact info not stored in invoice
      address: ''
    },
    invoice_date: typeof invoice.invoice_date === 'string' ? toPlainDate(invoice.invoice_date) : invoice.invoice_date,
    due_date: typeof invoice.due_date === 'string' ? toPlainDate(invoice.due_date) : invoice.due_date,
    status: invoice.status,
    subtotal: Number(invoice.subtotal),
    tax: Number(invoice.tax),
    total: totalAmount, // Ensure it's a number
    total_amount: totalAmount, // Ensure it's a number
    service_period_start: invoice.service_period_start
      ? (typeof invoice.service_period_start === 'string'
        ? toPlainDate(invoice.service_period_start)
        : invoice.service_period_start)
      : null,
    service_period_end: invoice.service_period_end
      ? (typeof invoice.service_period_end === 'string'
        ? toPlainDate(invoice.service_period_end)
        : invoice.service_period_end)
      : null,
    credit_applied: Number(invoice.credit_applied || 0),
    is_manual: invoice.is_manual,
    draft_adjustment_revision: Number(invoice.draft_adjustment_revision ?? 0),
    invoice_type: invoice.invoice_type ?? null,
    is_prepayment: Boolean(invoice.is_prepayment),
    finalized_at: invoice.finalized_at ? (typeof invoice.finalized_at === 'string' ? toPlainDate(invoice.finalized_at) : invoice.finalized_at) : undefined,
    invoice_charges: [], // Empty array initially
    currencyCode: invoice.currency_code || 'USD'
  };
}

/**
 * Draft-vs-finalized routing state for one invoice, using the same canonical
 * predicate as the Drafts/Finalized tab queries (draft = finalized_at IS NULL
 * AND status = 'draft'). Used by deep-link redirects to land on the right subtab.
 */
export const getInvoiceRoutingState = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<{ exists: boolean; isDraft: boolean }> => {
  if (!(await hasPermission(user, 'billing', 'read'))) {
    return { exists: false, isDraft: false };
  }
  const { knex } = await createTenantKnex();
  if (user.user_type === 'client') {
    // Client portal callers must not probe invoices outside their own client.
    const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
    if (denied) {
      return { exists: false, isDraft: false };
    }
  }
  const row = await knex('invoices')
    .where({ tenant, invoice_id: invoiceId })
    .select('status', 'finalized_at')
    .first();
  if (!row) return { exists: false, isDraft: false };
  return { exists: true, isDraft: !row.finalized_at && row.status === 'draft' };
});

/**
 * Fetch invoices with server-side pagination and search
 */
export const fetchInvoicesPaginated = withAuth(async (
  user,
  { tenant },
  options: FetchInvoicesOptions = {}
): Promise<PaginatedInvoicesResult | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  // This listing spans all clients; the portal uses fetchInvoicesByClient instead.
  if (user.user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }

  const {
    page = 1,
    pageSize = 10,
    searchTerm = '',
    status = 'all',
    sortBy = 'invoice_date',
    sortOrder = 'desc'
  } = options;

  try {
    console.log(`Fetching paginated invoices: page=${page}, pageSize=${pageSize}, status=${status}, search="${searchTerm}"`);

    const { knex } = await createTenantKnex();

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      // Build base query for counting and fetching
      const buildBaseQuery = () => {
        const query = db.table('invoices');
        db.tenantJoin(query, 'clients', 'invoices.client_id', 'clients.client_id');

        // Apply status filter
        if (status === 'draft') {
          query.whereNull('invoices.finalized_at').andWhere('invoices.status', 'draft');
        } else if (status === 'finalized') {
          query.where(function() {
            this.whereNotNull('invoices.finalized_at').orWhereNot('invoices.status', 'draft');
          });
        }

        // Apply search filter
        if (searchTerm.trim()) {
          const searchPattern = `%${searchTerm.trim().toLowerCase()}%`;
          query.where(function() {
            this.whereRaw('LOWER(invoices.invoice_number) LIKE ?', [searchPattern])
              .orWhereRaw('LOWER(clients.client_name) LIKE ?', [searchPattern]);
          });
        }

        return query;
      };

      // Get total count first
      const countQuery = buildBaseQuery().count('invoices.invoice_id as count').first();
      const countResult = await countQuery;
      const total = parseInt(String(countResult?.count || '0'), 10);

      // If no results, return early
      if (total === 0) {
        return {
          invoices: [],
          total: 0,
          page,
          pageSize,
          totalPages: 0
        };
      }

      // Calculate offset
      const offset = (page - 1) * pageSize;
      const totalPages = Math.ceil(total / pageSize);

      // Build data query with pagination
      // Use a subquery to get distinct invoice IDs first, then join for full data
      const invoiceIdsQuery = db.table('invoices');
      db.tenantJoin(invoiceIdsQuery, 'clients', 'invoices.client_id', 'clients.client_id');
      invoiceIdsQuery
        .select('invoices.invoice_id');

      // Apply status filter to subquery
      if (status === 'draft') {
        invoiceIdsQuery.whereNull('invoices.finalized_at').andWhere('invoices.status', 'draft');
      } else if (status === 'finalized') {
        invoiceIdsQuery.where(function() {
          this.whereNotNull('invoices.finalized_at').orWhereNot('invoices.status', 'draft');
        });
      }

      // Apply search filter to subquery
      if (searchTerm.trim()) {
        const searchPattern = `%${searchTerm.trim().toLowerCase()}%`;
        invoiceIdsQuery.where(function() {
          this.whereRaw('LOWER(invoices.invoice_number) LIKE ?', [searchPattern])
            .orWhereRaw('LOWER(clients.client_name) LIKE ?', [searchPattern]);
        });
      }

      // Apply sorting and pagination to get distinct invoice IDs
      const validSortColumns: Record<string, string> = {
        'invoice_date': 'invoices.invoice_date',
        'invoice_number': 'invoices.invoice_number',
        'total_amount': 'invoices.total_amount',
        'finalized_at': 'invoices.finalized_at',
        'due_date': 'invoices.due_date'
      };
      const sortColumn = validSortColumns[sortBy] || 'invoices.invoice_date';

      invoiceIdsQuery
        .orderBy(sortColumn, sortOrder)
        .limit(pageSize)
        .offset(offset);

      const invoiceIds = await invoiceIdsQuery;
      const ids = invoiceIds.map(row => row.invoice_id);

      if (ids.length === 0) {
        return {
          invoices: [],
          total,
          page,
          pageSize,
          totalPages
        };
      }

      // Now fetch full invoice data for the paginated IDs
      // IMPORTANT: Always include tenant filter for defense-in-depth security
      const invoicesQuery = db.table('invoices');
      db.tenantJoin(invoicesQuery, 'clients', 'invoices.client_id', 'clients.client_id');
      db.tenantJoin(
        invoicesQuery,
        'client_locations',
        'clients.client_id',
        'client_locations.client_id',
        {
          type: 'left',
          on(join) {
            join.andOn(function() {
              this.on('client_locations.is_billing_address', '=', trx.raw('true'))
                .orOn('client_locations.is_default', '=', trx.raw('true'));
            });
          }
        }
      );
      // Which profile each invoice bills, by name — the listing is where an
      // operator looks to confirm the pick they made when generating it.
      db.tenantJoin(
        invoicesQuery,
        'client_billing_profiles',
        'invoices.billing_profile_id',
        'client_billing_profiles.billing_profile_id',
        { type: 'left' }
      );
      const invoices = await invoicesQuery
        .whereIn('invoices.invoice_id', ids)
        .select(
          'invoices.invoice_id',
          'invoices.client_id',
          'invoices.invoice_number',
          'invoices.invoice_number_source',
          'invoices.po_number',
          'invoices.client_contract_id',
          'invoices.billing_profile_id',
          'client_billing_profiles.name as billing_profile_name',
          {
            client_billing_profile_count: buildClientBillingProfileCountSubquery(db, 'invoices'),
          },
          'invoices.invoice_date',
          'invoices.due_date',
          'invoices.payment_term_id', 'invoices.payment_term_name', 'invoices.payment_term_rule',
          'invoices.payment_term_source', 'invoices.due_date_overridden',
          'invoices.status',
          'invoices.is_manual',
          'invoices.draft_adjustment_revision',
          'invoices.finalized_at',
          'invoices.billing_cycle_id',
          'invoices.currency_code',
          'invoices.invoice_type',
          'invoices.is_prepayment',
          trx.raw('CAST(invoices.subtotal AS BIGINT) as subtotal'),
          trx.raw('CAST(invoices.tax AS BIGINT) as tax'),
          trx.raw('CAST(invoices.total_amount AS BIGINT) as total_amount'),
          trx.raw('CAST(invoices.credit_applied AS BIGINT) as credit_applied'),
          // Invoice list and summary surfaces flatten canonical recurring detail rows to one
          // summary range. Full rerender or preview-refresh flows must use the
          // detail-aware reader below rather than relying on these list projections alone.
          {
            service_period_start: buildInvoiceDetailServicePeriodSubquery(db, 'min', 'invoices'),
            service_period_end: buildInvoiceDetailServicePeriodSubquery(db, 'max', 'invoices'),
          },
          'clients.client_name',
          'clients.properties',
          'client_locations.address_line1',
          'client_locations.address_line2',
          'client_locations.city',
          'client_locations.state_province',
          'client_locations.postal_code',
          'client_locations.country_name',
          'client_locations.is_billing_address'
        )
        .orderBy([
          { column: 'invoices.invoice_id' },
          { column: 'client_locations.is_billing_address', order: 'desc', nulls: 'last' },
          { column: 'client_locations.is_default', order: 'desc', nulls: 'last' }
        ]);

      // Deduplicate by invoice_id (take first row per invoice which has best location)
      const seenIds = new Set<string>();
      const uniqueInvoices = invoices.filter(inv => {
        if (seenIds.has(inv.invoice_id)) return false;
        seenIds.add(inv.invoice_id);
        return true;
      });

      // Re-sort by the requested sort order after deduplication
      uniqueInvoices.sort((a, b) => {
        const aVal = a[sortBy] || a['invoice_date'];
        const bVal = b[sortBy] || b['invoice_date'];
        if (sortOrder === 'asc') {
          return aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
        }
        return aVal > bVal ? -1 : aVal < bVal ? 1 : 0;
      });

      // Map to view models
      const invoiceViewModels = await Promise.all(uniqueInvoices.map(invoice => {
        const clientProperties = invoice.properties as { logo?: string } || {};

        // Format location address
        const address = formatLocationAddress(invoice);

        return getBasicInvoiceViewModel(invoice, {
          client_name: invoice.client_name,
          logo: clientProperties.logo || '',
          address
        });
      }));

      return {
        invoices: invoiceViewModels,
        total,
        page,
        pageSize,
        totalPages
      };
    });

    console.log(`Fetched ${result.invoices.length} invoices (page ${page}/${result.totalPages}, total: ${result.total})`);
    return result;
  } catch (error) {
    console.error('Error fetching paginated invoices:', error);
    throw new Error('Error fetching paginated invoices');
  }
});

/**
 * Fetch invoices for a specific client
 * @param clientId The ID of the client to fetch invoices for
 * @returns Array of invoice view models
 */
export const fetchInvoicesByClient = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<InvoiceViewModel[] | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  try {
    console.log(`Fetching invoices for client: ${clientId}`);

    const { knex } = await createTenantKnex();

    // Client portal callers may only fetch their own client's invoices —
    // never trust the caller-supplied clientId.
    if (user.user_type === 'client') {
      const portalClientId = await getClientPortalUserClientId(knex, tenant, user);
      if (!portalClientId || portalClientId !== clientId) {
        return permissionError('Permission denied: cannot access invoices for another client', 'msp/invoicing:errors.permissions.otherClientInvoices');
      }
    }

    const profileScope = user.user_type === 'client'
      ? await resolveFlaggedPortalInvoiceScope(knex, tenant, user)
      : null;

    // Get invoices with client info and location data in a single query, filtered by client_id
    const invoices = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const query = db.table('invoices');
      db.tenantJoin(query, 'clients', 'invoices.client_id', 'clients.client_id');
      db.tenantJoin(
        query,
        'client_locations',
        'clients.client_id',
        'client_locations.client_id',
        {
          type: 'left',
          on(join) {
            join.andOn(function() {
              this.on('client_locations.is_billing_address', '=', trx.raw('true'))
                .orOn('client_locations.is_default', '=', trx.raw('true'));
            });
          }
        }
      );

      if (profileScope) restrictToInvoiceScope(query, profileScope, 'invoices.billing_profile_id');

      const clientQuery = query
        .where({
          'invoices.client_id': clientId,
          'invoices.tenant': tenant
        });
      // Portal callers never see an invoice still waiting for its accounting-system number.
      if (user.user_type === 'client') {
        clientQuery.where('invoices.invoice_number_source', '<>', 'pending_external');
      }
      return await clientQuery
        .select(
          'invoices.invoice_id',
          'invoices.client_id',
          'invoices.invoice_number',
          'invoices.invoice_number_source',
          'invoices.invoice_date',
          'invoices.due_date',
          'invoices.payment_term_id', 'invoices.payment_term_name', 'invoices.payment_term_rule',
          'invoices.payment_term_source', 'invoices.due_date_overridden',
          'invoices.status',
          'invoices.is_manual',
          'invoices.draft_adjustment_revision',
          'invoices.finalized_at',
          'invoices.billing_cycle_id',
          'invoices.currency_code',
          'invoices.invoice_type',
          'invoices.is_prepayment',
          'invoices.payment_method',
          trx.raw('CAST(invoices.subtotal AS BIGINT) as subtotal'),
          trx.raw('CAST(invoices.tax AS BIGINT) as tax'),
          trx.raw('CAST(invoices.total_amount AS BIGINT) as total_amount'),
          trx.raw('CAST(invoices.credit_applied AS BIGINT) as credit_applied'),
          {
            service_period_start: buildInvoiceDetailServicePeriodSubquery(db, 'min', 'invoices'),
            service_period_end: buildInvoiceDetailServicePeriodSubquery(db, 'max', 'invoices'),
          },
          'clients.client_name',
          'clients.properties',
          // Location fields
          'client_locations.address_line1',
          'client_locations.address_line2',
          'client_locations.city',
          'client_locations.state_province',
          'client_locations.postal_code',
          'client_locations.country_name',
          'client_locations.is_billing_address'
        )
        .orderBy([
          { column: 'invoices.invoice_id' },
          { column: 'client_locations.is_billing_address', order: 'desc', nulls: 'last' },
          { column: 'client_locations.is_default', order: 'desc', nulls: 'last' }
        ]);
    });

    console.log(`Got ${invoices.length} invoices for client ${clientId}`);

    // Deduplicate by invoice_id: the location join matches billing OR default
    // address, which are two rows for some clients. The ORDER BY ranks the
    // billing address first, so the first row per invoice is the right one.
    const seenIds = new Set<string>();
    const uniqueInvoices = invoices.filter(invoice => {
      if (seenIds.has(invoice.invoice_id)) return false;
      seenIds.add(invoice.invoice_id);
      return true;
    });

    // Map to view models without line items
    return await Promise.all(uniqueInvoices.map(invoice => {
      const clientProperties = invoice.properties as { logo?: string } || {};
      
      // Format location address
      const address = formatLocationAddress(invoice);

      return getBasicInvoiceViewModel(invoice, {
        client_name: invoice.client_name,
        logo: clientProperties.logo || '',
        address
      });
    }));
  } catch (error) {
    console.error(`Error fetching invoices for client ${clientId}:`, error);
    throw new Error('Error fetching client invoices');
  }
});

/**
 * Fetch invoices for a specific contract assignment (client_contract_id)
 * @param contractId The contract assignment ID (client_contract_id) to fetch invoices for
 * @returns Array of invoice view models
 */
export const fetchInvoicesByContract = withAuth(async (
  user,
  { tenant },
  contractId: string
): Promise<InvoiceViewModel[] | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  try {
    const { knex } = await createTenantKnex();

    // Client portal callers may only fetch invoices for their own client's contracts.
    if (user.user_type === 'client') {
      const portalClientId = await getClientPortalUserClientId(knex, tenant, user);
      const contract = portalClientId
        ? await tenantDb(knex, tenant).table('client_contracts')
            .where({ client_contract_id: contractId })
            .first('client_id')
        : null;
      if (!portalClientId || !contract || contract.client_id !== portalClientId) {
        return permissionError('Permission denied: cannot access invoices for another client', 'msp/invoicing:errors.permissions.otherClientInvoices');
      }
    }

    const profileScope = user.user_type === 'client'
      ? await resolveFlaggedPortalInvoiceScope(knex, tenant, user)
      : null;

    const invoices = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const query = db.table('invoices');
      if (profileScope) restrictToInvoiceScope(query, profileScope, 'invoices.billing_profile_id');
      db.tenantJoin(query, 'client_contracts', 'invoices.client_contract_id', 'client_contracts.client_contract_id');
      db.tenantJoin(query, 'clients', 'invoices.client_id', 'clients.client_id');

      const contractQuery = query
        .where({
          'invoices.client_contract_id': contractId,
          'invoices.tenant': tenant
        });
      if (user.user_type === 'client') {
        contractQuery.where('invoices.invoice_number_source', '<>', 'pending_external');
      }
      return await contractQuery
        .select(
          'invoices.invoice_id',
          'invoices.client_id',
          'invoices.invoice_number',
          'invoices.invoice_number_source',
          'invoices.po_number',
          'invoices.client_contract_id',
          'invoices.invoice_date',
          'invoices.due_date',
          'invoices.payment_term_id', 'invoices.payment_term_name', 'invoices.payment_term_rule',
          'invoices.payment_term_source', 'invoices.due_date_overridden',
          'invoices.status',
          'invoices.is_manual',
          'invoices.draft_adjustment_revision',
          'invoices.finalized_at',
          'invoices.billing_cycle_id',
          'invoices.currency_code',
          'invoices.invoice_type',
          'invoices.is_prepayment',
          trx.raw('CAST(invoices.subtotal AS BIGINT) as subtotal'),
          trx.raw('CAST(invoices.tax AS BIGINT) as tax'),
          trx.raw('CAST(invoices.total_amount AS BIGINT) as total_amount'),
          trx.raw('CAST(invoices.credit_applied AS BIGINT) as credit_applied'),
          {
            service_period_start: buildInvoiceDetailServicePeriodSubquery(db, 'min', 'invoices'),
            service_period_end: buildInvoiceDetailServicePeriodSubquery(db, 'max', 'invoices'),
          },
          'clients.client_name',
          'clients.properties'
        )
        .orderBy('invoices.invoice_date', 'desc');
    });

    return await Promise.all(invoices.map((invoice) => {
      const clientProperties = invoice.properties as { logo?: string } || {};

      return getBasicInvoiceViewModel(invoice, {
        client_name: invoice.client_name,
        logo: clientProperties.logo || '',
        address: ''
      });
    }));
  } catch (error) {
    console.error(`Error fetching invoices for contract ${contractId}:`, error);
    throw new Error('Error fetching contract invoices');
  }
});

/**
 * Bundle-component load options for an invoice read.
 *
 * Component names/quantities always load. Component *prices* are client-visible
 * data once serialized to the portal browser, so for client-portal callers they
 * load only when the invoice's resolved template binds one
 * (`templateUsesComponentPricing`). MSP users already see every price.
 */
async function resolveBundleLoadOptions(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: InvoiceQueryUser,
  invoiceId: string,
): Promise<{
  includeBundlePresentation: boolean;
  includeBundleComponentAmounts: boolean;
  /** Client readers only: how their template draws component rows, for non-template surfaces. */
  bundleRowsLayout?: InvoiceBundleRowsLayout | null;
}> {
  if (!isClientUserType(user.user_type)) return decideBundleLoad('msp', null);
  const invoice = await tenantDb(knex, tenant).table('invoices').where({ invoice_id: invoiceId }).first('client_id');
  const { templateId, templates } = await resolveClientInvoiceTemplate(knex, tenant, invoice?.client_id);
  const template = templates.find((entry) => entry.template_id === templateId);
  const ast = (template?.templateAst ?? null) as Parameters<typeof templateUsesComponentPricing>[0] | null;
  // Unknown/missing template fails closed; see decideBundleLoad.
  const decision = decideBundleLoad('client', ast);
  return {
    ...decision,
    bundleRowsLayout: decision.includeBundlePresentation ? extractBundleRowsLayout(ast) : null,
  };
}

export const getInvoiceForRendering = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoiceViewModel | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  try {
    console.log('Fetching full invoice details for rendering:', invoiceId);

    const { knex } = await createTenantKnex();

    // Portal components call this action directly (bypassing the
    // ownership-checked client-portal wrapper), so scope client callers here.
    const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
    if (denied) {
      return denied;
    }

    // Existing-invoice preview refresh and rerender must hydrate through the full
    // detail-aware reader so canonical recurring periods survive after persistence.
    const { bundleRowsLayout, ...bundleLoad } = await resolveBundleLoadOptions(knex, tenant, user, invoiceId);
    const invoice = await Invoice.getFullInvoiceById(knex, tenant, invoiceId, bundleLoad);
    if (bundleRowsLayout !== undefined) {
      invoice.bundle_rows_layout = bundleRowsLayout;
    }
    return await enrichInvoiceWithProjectRenderingData(
      knex,
      tenant,
      invoiceId,
      invoice,
    );
  } catch (error) {
    console.error('Error fetching invoice for rendering:', error);
    throw new Error('Error fetching invoice for rendering');
  }
});

export type EnrichedInvoiceViewModel = WasmInvoiceViewModel & { canVoidExportedDraft: boolean };

export const getEnrichedInvoiceViewModel = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<EnrichedInvoiceViewModel | null | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  const { knex } = await createTenantKnex();

  const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
  if (denied) {
    return denied;
  }

  let loadedInvoice: InvoiceViewModel;
  try {
    loadedInvoice = await Invoice.getFullInvoiceById(
      knex,
      tenant,
      invoiceId,
      // The WASM view model is template-rendered; it needs no separate row layout.
      (({ bundleRowsLayout: _layout, ...bundleLoad }) => bundleLoad)(await resolveBundleLoadOptions(knex, tenant, user, invoiceId)),
    );
  } catch (error) {
    // A draft can be hard-deleted while its preview request is still in
    // flight. Missing is a normal terminal state for this nullable reader,
    // not a server failure.
    if (error instanceof Error && error.message === 'Invoice not found') {
      return null;
    }
    throw error;
  }
  const dbInvoiceData = loadedInvoice
    ? await enrichInvoiceWithProjectRenderingData(
        knex,
        tenant,
        invoiceId,
        loadedInvoice,
      )
    : null;
  if (!dbInvoiceData) {
    return null;
  }

  const { mapDbInvoiceToWasmViewModel } =
    await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
  const { enrichInvoiceViewModelWithLocations } =
    await import('@alga-psa/billing/lib/adapters/invoiceAdapters.server');

  const viewModel = mapDbInvoiceToWasmViewModel(dbInvoiceData);
  if (!viewModel) {
    return null;
  }

  await enrichInvoiceViewModelWithLocations(knex, tenant, viewModel, invoiceId);
  const canVoidExportedDraft = !isClientUserType(user.user_type)
    && dbInvoiceData.status === 'draft'
    && !dbInvoiceData.finalized_at
    && await hasPermission(user, 'invoice', INVOICE_ACTION_CAPABILITY.voidInvoice)
    && !(await findInvoiceVoidStateRefusal(knex, tenant, invoiceId, dbInvoiceData));
  return { ...viewModel, canVoidExportedDraft };
}));

/**
 * Read the draft invoice header and its charges from one MVCC snapshot for the
 * manual adjustment editor. A list projection plus getInvoiceLineItems can
 * combine different invoice revisions after a save/reselection.
 */
export const getInvoiceAdjustmentSnapshot = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoiceViewModel | null | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  const { knex } = await createTenantKnex();
  return knex.transaction(async (trx) => {
    await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const denied = await assertClientPortalInvoiceAccess(trx, tenant, user, invoiceId);
    if (denied) return denied;
    try {
      return await Invoice.getFullInvoiceById(trx, tenant, invoiceId);
    } catch (error) {
      if (error instanceof Error && error.message === 'Invoice not found') return null;
      throw error;
    }
  });
}));

export const getResolvedInvoiceTemplateId = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<string | null | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  const { knex } = await createTenantKnex();

  // Same client-portal scoping as the other invoice readers: do not let a
  // portal caller probe invoices outside their own client.
  const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
  if (denied) {
    return denied;
  }

  const invoice = await tenantDb(knex, tenant).table('invoices')
    .select('client_id')
    .where({ invoice_id: invoiceId, tenant })
    .first();

  if (!invoice?.client_id) {
    return null;
  }

  return (await resolveClientInvoiceTemplate(knex, tenant, invoice.client_id)).templateId;
}));

export type InvoicePurchaseOrderSummary = {
  invoice_id: string;
  client_contract_id: string;
  po_number: string | null;
  po_amount_cents: number | null;
  consumed_cents: number | null;
  remaining_cents: number | null;
};

export const getInvoicePurchaseOrderSummary = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoicePurchaseOrderSummary | null | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  const { knex } = await createTenantKnex();

  const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
  if (denied) {
    return denied;
  }

  const invoice = await tenantDb(knex, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .select('invoice_id', 'client_contract_id', 'po_number')
    .first();

  const clientContractId = invoice?.client_contract_id ?? null;
  if (!invoice || !clientContractId) {
    return null;
  }

  const poContext = await getClientContractPurchaseOrderContext({
    knex,
    tenant,
    clientContractId,
  });

  if (poContext.po_amount == null) {
    return {
      invoice_id: invoice.invoice_id,
      client_contract_id: clientContractId,
      po_number: invoice.po_number ?? poContext.po_number,
      po_amount_cents: null,
      consumed_cents: null,
      remaining_cents: null,
    };
  }

  const consumed = await getPurchaseOrderConsumedCents({ knex, tenant, clientContractId });
  const remaining = poContext.po_amount - consumed;

  return {
    invoice_id: invoice.invoice_id,
    client_contract_id: clientContractId,
    po_number: invoice.po_number ?? poContext.po_number,
    po_amount_cents: poContext.po_amount,
    consumed_cents: consumed,
    remaining_cents: remaining,
  };
}));

// New function to get invoice items on demand
export const getInvoiceLineItems = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<IInvoiceCharge[] | ActionPermissionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }

  try {
    const { knex } = await createTenantKnex();
    const denied = await assertClientPortalInvoiceAccess(knex, tenant, user, invoiceId);
    if (denied) {
      return denied;
    }
    console.log('Fetching line items for invoice:', invoiceId);
    const items = await Invoice.getInvoiceItems(knex, tenant, invoiceId);
    console.log(`Got ${items.length} line items`);
    return items;
  } catch (error) {
    console.error('Error fetching invoice items:', error);
    throw new Error('Error fetching invoice items');
  }
}));
