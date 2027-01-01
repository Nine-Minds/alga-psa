import { registerAfterCommitWithConnection, tenantDb } from '@alga-psa/db';
import type { IVendorBill, IVendorBillLine, VendorBillStatus } from '@alga-psa/types';
import type { Knex } from 'knex';
import { resolveConfiguredTenantCurrency, resolveTenantCurrency } from './tenantCurrency';
import { queueVendorBillAutoExport } from './vendorBillAutoExport';

type VendorBillErrorCode =
  | 'billNotFound' | 'vendorNotFound' | 'poNotFound' | 'poVendorMismatch'
  | 'vendorRequired' | 'numberRequired' | 'invalidQuantity' | 'invalidCost'
  | 'invalidTotal' | 'invalidDate' | 'currencyRequired' | 'currencyMismatch' | 'serviceNotFound'
  | 'nothingReceived' | 'invalidTransition' | 'duplicateNumber';

export class VendorBillError extends Error {
  constructor(
    readonly code: VendorBillErrorCode,
    message: string,
    readonly path: (string | number)[] = [],
  ) {
    super(message);
    this.name = 'VendorBillError';
  }
}

export interface VendorBillFilters {
  vendor_id?: string;
  po_id?: string;
  status?: VendorBillStatus;
}

type VendorBillSummary = IVendorBill & { vendor_name: string | null; po_number: string | null };

export interface VendorBillLineView extends IVendorBillLine {
  service_name: string | null;
  /** PO unit cost for the same service, if any. */
  po_unit_cost: number | null;
  line_variance_cents: number | null;
}

export interface VendorBillView extends VendorBillSummary {
  lines: VendorBillLineView[];
  variance_vs_received_cents: number | null;
}

export interface VendorBillAgingRow {
  bill_id: string;
  vendor_name: string | null;
  bill_number: string;
  due_date: string | Date | null;
  total_amount: number;
  currency_code: string;
  /** Negative = not yet due; positive = days overdue. */
  days_overdue: number;
}

export interface CreateVendorBillInput {
  vendor_id: string;
  bill_number: string;
  po_id?: string | null;
  bill_date?: string | Date | null;
  due_date?: string | Date | null;
  currency_code?: string;
  notes?: string | null;
  lines?: Array<{
    service_id?: string | null;
    description?: string | null;
    quantity: number;
    unit_cost: number;
  }>;
}

export type CreateVendorBillFromPoInput = Pick<
  CreateVendorBillInput,
  'bill_number' | 'bill_date' | 'due_date' | 'currency_code' | 'notes'
>;

export async function queryVendorBills(
  trx: Knex.Transaction,
  tenant: string,
  filters: VendorBillFilters = {},
  pagination?: { page: number; limit: number },
): Promise<{ data: VendorBillSummary[]; total: number }> {
  const db = tenantDb(trx, tenant);
  const query = db.table('vendor_bills as vb');
  if (filters.vendor_id) query.where('vb.vendor_id', filters.vendor_id);
  if (filters.po_id) query.where('vb.po_id', filters.po_id);
  if (filters.status) query.where('vb.status', filters.status);

  const rows = query.clone();
  db.tenantJoin(rows, 'vendors as v', 'v.vendor_id', 'vb.vendor_id', { type: 'left' });
  db.tenantJoin(rows, 'purchase_orders as po', 'po.po_id', 'vb.po_id', { type: 'left' });
  rows.select('vb.*', 'v.vendor_name', 'po.po_number').orderBy('vb.bill_date', 'desc');
  if (!pagination) {
    const data = await rows as VendorBillSummary[];
    return { data, total: data.length };
  }

  const count = await query.count<{ count: string | number }[]>('* as count').first();
  const data = await rows.orderBy('vb.bill_id', 'asc')
    .offset((pagination.page - 1) * pagination.limit)
    .limit(pagination.limit) as VendorBillSummary[];
  return { data, total: Number(count?.count ?? 0) };
}

async function getBillOrThrow(db: ReturnType<typeof tenantDb>, billId: string, lock = false): Promise<IVendorBill> {
  const query = db.table<IVendorBill>('vendor_bills').where({ bill_id: billId });
  if (lock) query.forUpdate();
  const bill = await query.first();
  if (!bill) throw new VendorBillError('billNotFound', 'Vendor bill not found');
  return bill;
}

export async function queryVendorBill(
  trx: Knex.Transaction,
  tenant: string,
  billId: string,
): Promise<VendorBillView> {
  const db = tenantDb(trx, tenant);
  const bill = await getBillOrThrow(db, billId);
  const vendor = await db.table('vendors').where({ vendor_id: bill.vendor_id }).first('vendor_name');
  const po = bill.po_id
    ? await db.table('purchase_orders').where({ po_id: bill.po_id }).first('po_number', 'currency_code')
    : null;
  const canCompareCosts = po != null && po.currency_code === bill.currency_code;
  const query = db.table('vendor_bill_lines as vbl').where('vbl.bill_id', billId);
  db.tenantJoin(query, 'service_catalog as sc', 'sc.service_id', 'vbl.service_id', { type: 'left' });
  query.select('vbl.*', 'sc.service_name').orderBy('vbl.created_at', 'asc');

  if (bill.po_id) {
    db.tenantJoinFirstMatching(query, 'purchase_order_lines', 'pol', 'vbl.service_id', 'service_id', {
      type: 'left',
      rootTenantColumn: 'vbl.tenant',
      where: (source, alias) => source.where(`${alias}.po_id`, bill.po_id),
      orderBy: [{ column: 'created_at', order: 'asc' }],
    });
    query.select('pol.unit_cost as po_unit_cost');
  }

  const rawLines = await query as Array<Omit<VendorBillLineView, 'po_unit_cost' | 'line_variance_cents'> & {
    po_unit_cost?: string | number | null;
  }>;
  const lines = rawLines.map((line): VendorBillLineView => {
    const poUnitCost = line.po_unit_cost == null ? null : Number(line.po_unit_cost);
    return {
      ...line,
      po_unit_cost: poUnitCost,
      line_variance_cents: canCompareCosts && poUnitCost != null
        ? (Number(line.unit_cost) - poUnitCost) * Number(line.quantity)
        : null,
    };
  });

  let variance: number | null = null;
  if (bill.po_id && canCompareCosts) {
    const received = await db.table('purchase_order_lines')
      .where({ po_id: bill.po_id }).select('unit_cost', 'quantity_received');
    const receivedValue = received.reduce((total, line) =>
      total + Number(line.unit_cost) * Number(line.quantity_received), 0);
    variance = Number(bill.total_amount) - receivedValue;
  }

  return {
    ...bill,
    vendor_name: vendor?.vendor_name ?? null,
    po_number: po?.po_number ?? null,
    lines,
    variance_vs_received_cents: variance,
  };
}

function parseBillDate(value: string | Date, field: 'bill_date' | 'due_date'): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new VendorBillError('invalidDate', `${field} must be a valid date`, [field]);
  }
  return date;
}

type BillPurchaseOrder = { po_id: string; vendor_id: string; currency_code: string };
type BillCreateOptions = { legacyCurrencyFallback?: boolean };

async function insertVendorBill(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  input: CreateVendorBillInput,
  options: BillCreateOptions,
  linkedOrder?: BillPurchaseOrder,
): Promise<IVendorBill> {
  if (!input.vendor_id) throw new VendorBillError('vendorRequired', 'vendor_id is required', ['vendor_id']);
  const billNumber = (input.bill_number ?? '').trim();
  if (!billNumber) throw new VendorBillError('numberRequired', 'bill_number is required', ['bill_number']);

  const db = tenantDb(trx, tenant);
  const vendor = await db.table('vendors').where({ vendor_id: input.vendor_id }).first('vendor_id', 'payment_terms');
  if (!vendor) throw new VendorBillError('vendorNotFound', 'Vendor not found', ['vendor_id']);

  const billDate = input.bill_date ? parseBillDate(input.bill_date, 'bill_date') : new Date();
  const terms = /(\d+)/.exec(vendor.payment_terms ?? '');
  const dueDate = input.due_date
    ? parseBillDate(input.due_date, 'due_date')
    : parseBillDate(new Date(billDate.getTime() + (terms ? Number(terms[1]) : 30) * 86_400_000), 'due_date');

  const po = linkedOrder ?? (input.po_id
    ? await db.table<BillPurchaseOrder>('purchase_orders').where({ po_id: input.po_id }).first()
    : null);
  if (input.po_id && !po) throw new VendorBillError('poNotFound', 'Purchase order not found', ['po_id']);
  if (po && po.vendor_id !== vendor.vendor_id) {
    throw new VendorBillError('poVendorMismatch', 'Purchase order belongs to a different vendor', ['po_id']);
  }
  const currency = input.currency_code ?? po?.currency_code ?? (options.legacyCurrencyFallback
    ? await resolveTenantCurrency(trx, tenant)
    : await resolveConfiguredTenantCurrency(trx, tenant));
  if (!currency) throw new VendorBillError('currencyRequired', 'Provide a currency or configure the tenant default', ['currency_code']);

  let total = 0;
  const lines = (input.lines ?? []).map((line, index) => {
    const quantity = Number(line.quantity);
    const unitCost = Number(line.unit_cost);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 2_147_483_647) {
      throw new VendorBillError('invalidQuantity', 'Line quantity must be a positive integer within range', ['lines', index, 'quantity']);
    }
    if (!Number.isSafeInteger(unitCost) || unitCost < 0) {
      throw new VendorBillError('invalidCost', 'Line unit cost must be a non-negative integer within range', ['lines', index, 'unit_cost']);
    }
    const amount = quantity * unitCost;
    total += amount;
    if (!Number.isSafeInteger(total)) {
      throw new VendorBillError('invalidTotal', 'Bill total exceeds the supported integer range', ['lines', index, 'unit_cost']);
    }
    return {
      service_id: line.service_id ?? null,
      description: line.description ?? null,
      quantity,
      unit_cost: unitCost,
      amount,
    };
  });

  try {
    const [bill] = await db.table('vendor_bills').insert({
      tenant,
      vendor_id: input.vendor_id,
      po_id: input.po_id ?? null,
      bill_number: billNumber,
      bill_date: billDate.toISOString(),
      due_date: dueDate.toISOString(),
      currency_code: currency,
      status: 'draft',
      total_amount: total,
      notes: input.notes ?? null,
      created_by: userId,
    }).returning<IVendorBill[]>('*');

    for (const [index, line] of lines.entries()) {
      try {
        await db.table('vendor_bill_lines').insert({ ...line, tenant, bill_id: bill.bill_id });
      } catch (error) {
        if ((error as { constraint?: string })?.constraint === 'fk_vendor_bill_lines_service') {
          throw new VendorBillError('serviceNotFound', 'Service not found', ['lines', index, 'service_id']);
        }
        throw error;
      }
    }
    return bill;
  } catch (error) {
    const dbError = error as { constraint?: string };
    if (dbError?.constraint === 'uq_vendor_bills_number') {
      throw new VendorBillError('duplicateNumber', 'A bill with this number already exists for the selected vendor');
    }
    if (dbError?.constraint === 'fk_vendor_bills_vendor') {
      throw new VendorBillError('vendorNotFound', 'Vendor not found', ['vendor_id']);
    }
    if (dbError?.constraint === 'fk_vendor_bills_po') {
      throw new VendorBillError('poNotFound', 'Purchase order not found', ['po_id']);
    }
    throw error;
  }
}

export function createVendorBillCore(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  input: CreateVendorBillInput,
  options: BillCreateOptions = {},
): Promise<IVendorBill> {
  return insertVendorBill(trx, tenant, userId, input, options);
}

export async function createVendorBillFromPoCore(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  poId: string,
  input: CreateVendorBillFromPoInput,
): Promise<IVendorBill> {
  const db = tenantDb(trx, tenant);
  // Serialize the received-quantity snapshot with the receiving core.
  const po = await db.table<BillPurchaseOrder>('purchase_orders').where({ po_id: poId }).forUpdate().first();
  if (!po) throw new VendorBillError('poNotFound', 'Purchase order not found', ['po_id']);
  const received = await db.table('purchase_order_lines')
    .where({ po_id: poId }).where('quantity_received', '>', 0)
    .select('service_id', 'quantity_received', 'unit_cost');
  if (!received.length) {
    throw new VendorBillError('nothingReceived', 'Nothing received on this purchase order yet');
  }
  if (input.currency_code != null && input.currency_code !== po.currency_code) {
    throw new VendorBillError('currencyMismatch', 'Currency must match the purchase order currency', ['currency_code']);
  }
  return insertVendorBill(trx, tenant, userId, {
    ...input,
    vendor_id: po.vendor_id,
    po_id: poId,
    lines: received.map((line) => ({
      service_id: line.service_id,
      quantity: Number(line.quantity_received),
      unit_cost: Number(line.unit_cost),
    })),
  }, {}, po);
}

const TRANSITIONS: Record<VendorBillStatus, VendorBillStatus[]> = {
  draft: ['open', 'void'],
  open: ['paid', 'void'],
  paid: [],
  void: [],
};

export async function setVendorBillStatusCore(
  trx: Knex.Transaction,
  tenant: string,
  billId: string,
  status: VendorBillStatus,
): Promise<IVendorBill> {
  const db = tenantDb(trx, tenant);
  const bill = await getBillOrThrow(db, billId, true);
  if (!TRANSITIONS[bill.status]?.includes(status)) {
    throw new VendorBillError('invalidTransition', `Cannot move a ${bill.status} bill to ${status}`);
  }
  const [updated] = await db.table('vendor_bills').where({ bill_id: billId }).update({
    status,
    ...(status === 'paid' ? { paid_at: trx.fn.now() } : {}),
    updated_at: trx.fn.now(),
  }).returning<IVendorBill[]>('*');

  if (status === 'open') {
    registerAfterCommitWithConnection(trx, (rootConnection) => {
      void queueVendorBillAutoExport(rootConnection, tenant, billId);
    }, 'vendor-bill-auto-export');
  }
  return updated;
}

export async function queryOpenVendorBillsAging(
  trx: Knex.Transaction,
  tenant: string,
): Promise<VendorBillAgingRow[]> {
  const db = tenantDb(trx, tenant);
  const query = db.table('vendor_bills as vb').whereIn('vb.status', ['draft', 'open']);
  db.tenantJoin(query, 'vendors as v', 'v.vendor_id', 'vb.vendor_id', { type: 'left' });
  const rows = await query.orderBy('vb.due_date', 'asc')
    .select<Array<Omit<VendorBillAgingRow, 'days_overdue'>>>(
      'vb.bill_id', 'v.vendor_name', 'vb.bill_number', 'vb.due_date', 'vb.total_amount', 'vb.currency_code',
    );
  const now = Date.now();
  return rows.map((row) => ({
    ...row,
    vendor_name: row.vendor_name ?? null,
    due_date: row.due_date ?? null,
    total_amount: Number(row.total_amount),
    days_overdue: row.due_date ? Math.floor((now - new Date(row.due_date).getTime()) / 86_400_000) : 0,
  }));
}
