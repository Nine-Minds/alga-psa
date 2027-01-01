import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';

/**
 * One tenant's products, vendors, stock, orders, bills, materials and document layouts: at least
 * one row of every table AMP 2.8 brought. Shared by the operator's transfer and the import from Settings.
 */
export interface CommerceOwner {
  tenant: string;
  /** An internal user: buys, counts, ships. */
  user: string;
  /** Stores bytes and answers with their path, for the pictures of quotes and layouts. */
  store: (path: string, bytes: Buffer) => Promise<unknown>;
}
export type CommerceIds = Record<string, string>;

/** Every native table the fixture has to fill; the suites compare each of them. */
export const COMMERCE_TABLES = ['vendors', 'vendor_products', 'stock_locations', 'product_inventory_settings', 'kit_components', 'stock_levels', 'stock_units',
  'stock_movements', 'stock_transfers', 'stock_transfer_lines', 'count_sessions', 'count_lines', 'rma_cases', 'rma_events', 'project_staging_lines',
  'staging_containers', 'staging_container_members', 'purchase_orders', 'purchase_order_lines', 'po_landed_costs', 'vendor_bills', 'vendor_bill_lines',
  'sales_orders', 'sales_order_lines', 'ticket_materials', 'project_materials', 'invoice_templates', 'invoice_template_assignments', 'template_sections',
  'layout_blocks', 'conditional_display_rules', 'quote_document_templates', 'quote_document_template_assignments'] as const;

const layoutWith = (fileId: string, heading: string) => ({ kind: 'invoice-template-ast', version: 1, metadata: { templateName: heading },
  layout: { id: 'root', type: 'document', children: [
    { id: 'logo', type: 'image', src: { type: 'literal', value: `/api/documents/view/${fileId}` } },
    { id: 'heading', type: 'text', content: { type: 'literal', value: heading } }] } });

export async function seedCommerce(db: Knex, { tenant, user, store }: CommerceOwner): Promise<CommerceIds> {
  const id = new Proxy({} as CommerceIds, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  const file = async (fileId: string, name: string, metadata: Record<string, unknown> = {}) => {
    const bytes = Buffer.from(`bytes of ${name}`), path = `${tenant}/commerce/${fileId}`;
    await store(path, bytes);
    await put('external_files', { file_id: fileId, file_name: fileId, original_name: name, mime_type: 'image/png', file_size: bytes.length, storage_path: path, uploaded_by_id: user, metadata });
  };
  const builtIn = async (kind: 'invoice' | 'quote') => (await db(kind === 'invoice' ? 'standard_invoice_templates' : 'standard_quote_document_templates')
    .orderBy('name').whereNotNull(kind === 'invoice' ? 'standard_invoice_template_code' : 'standard_quote_document_template_code').first()).template_id;

  // Layouts first: clients, profiles, quotes and invoices choose one.
  await file(id.logoFile, 'logo.png');
  await put('invoice_templates', { template_id: id.invoiceLayout, name: 'Our invoice', version: 3, is_default: true, templateAst: JSON.stringify(layoutWith(id.logoFile, 'Our invoice')) });
  await put('invoice_templates', { template_id: id.plainLayout, name: 'Plain', version: 1, templateAst: JSON.stringify({ kind: 'invoice-template-ast', version: 1, layout: { id: 'root', type: 'document', children: [] } }) });
  await put('template_sections', { section_id: id.section, template_id: id.plainLayout, section_type: 'header', name: 'Top', grid_rows: 2, grid_columns: 12, order_number: 1 });
  await put('layout_blocks', { block_id: id.block, section_id: id.section, type: 'text', content: 'Thank you', grid_column: 1, grid_row: 1, grid_column_span: 6, grid_row_span: 1, styles: JSON.stringify({ bold: true }) });
  await put('conditional_display_rules', { rule_id: id.rule, template_id: id.plainLayout, condition: JSON.stringify({ field: 'tax', op: 'eq', value: 0 }), action: 'hide', target: 'tax-row', format: null });
  await put('quote_document_templates', { template_id: id.quoteLayout, name: 'Our quote', version: 2, is_default: true, templateAst: JSON.stringify(layoutWith(id.logoFile, 'Our quote')) });

  await put('clients', { client_id: id.client, client_name: 'Harbor Dental', default_currency_code: 'USD', invoice_template_id: id.invoiceLayout });
  // A built-in layout: its id means nothing in another installation.
  await put('clients', { client_id: id.otherClient, client_name: 'Lakeside Clinic', default_currency_code: 'USD', invoice_template_id: await builtIn('invoice') });
  await put('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Main', is_default: true, invoice_template_id: await builtIn('invoice') });
  await put('invoice_template_assignments', { assignment_id: id.ownDefault, scope_type: 'tenant', template_source: 'custom', invoice_template_id: id.invoiceLayout, created_by: user });
  await put('invoice_template_assignments', { assignment_id: id.clientDefault, scope_type: 'company', scope_id: id.client, template_source: 'standard', standard_invoice_template_code: 'standard-detailed' });
  await put('quote_document_template_assignments', { assignment_id: id.quoteDefault, scope_type: 'tenant', template_source: 'custom', quote_document_template_id: id.quoteLayout, created_by: user });

  await put('boards', { board_id: id.board, board_name: `Hardware ${id.board.slice(0, 8)}` });
  await put('statuses', { status_id: id.status, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, board_id: id.board });
  await put('tickets', { ticket_id: id.ticket, ticket_number: `HW-${id.ticket.slice(0, 8)}`, title: 'Replace firewall', client_id: id.client, board_id: id.board, status_id: id.status, entered_by: user, entered_at: '2026-10-01T00:00:00Z' });
  await put('statuses', { status_id: id.projectStatus, name: 'Rolling out', status_type: 'project', item_type: 'project', order_number: 90 });
  await put('projects', { project_id: id.project, project_name: 'Office move', client_id: id.client, status: id.projectStatus, project_number: `P-${id.project.slice(0, 8)}`, wbs_code: '1' });
  await put('project_phases', { phase_id: id.phase, project_id: id.project, phase_name: 'Install', status: 'pending', order_number: 0, wbs_code: '1.1' });
  await put('project_tasks', { task_id: id.task, phase_id: id.phase, task_name: 'Rack the firewall', wbs_code: '1.1.1' });

  // Products, a kit and the service that installs them.
  await db('service_types').insert({ tenant, id: id.type, name: `Hardware ${id.type.slice(0, 8)}`, is_active: true });
  const product = (service_id: string, service_name: string, more: Record<string, unknown> = {}) => put('service_catalog', { service_id, service_name, item_kind: 'product',
    custom_service_type_id: id.type, billing_method: 'usage', cost_currency: 'USD', ...more });
  await product(id.firewall, 'Firewall 9000', { sku: 'FW-9000', barcode: `01-${id.firewall}`, vendor: 'Distributor', manufacturer: 'Acme', product_category: 'Network', cost: 5000, default_rate: 9900,
    is_license: true, license_term: 'annual', license_billing_cadence: 'monthly' });
  await product(id.laptop, 'Laptop 14', { sku: 'LT-14', cost: 90000 });
  await product(id.cable, 'Patch cable', { sku: 'PC-1', cost: 150 });
  await product(id.kit, 'Office starter kit', { sku: 'KIT-1' });
  await put('service_catalog', { service_id: id.install, service_name: 'Install hour', custom_service_type_id: id.type, billing_method: 'hourly' });
  await put('service_prices', { service_id: id.firewall, currency_code: 'USD', rate: 9900, effective_date: '2026-01-01' });
  await put('service_catalog_mode_defaults', { service_id: id.firewall, billing_mode: 'usage', currency_code: 'USD', rate: 9900 });

  await put('vendors', { vendor_id: id.vendor, vendor_name: 'Distributor', contact_name: 'Lee', email: 'orders@distributor.example', phone: '555-0101', website: 'https://distributor.example', payment_terms: 'net_30', account_number: 'AC-9', notes: 'Call before noon' });
  await put('vendors', { vendor_id: id.oldVendor, vendor_name: 'Old supplier', is_active: false });
  await put('vendor_products', { vendor_id: id.vendor, service_id: id.firewall, vendor_sku: 'D-FW', unit_cost: 5000, cost_currency: 'USD', lead_time_days: 5, is_preferred: true });
  await put('vendor_products', { vendor_id: id.oldVendor, service_id: id.firewall, unit_cost: 5600, cost_currency: 'CAD' });
  await put('stock_locations', { location_id: id.main, name: 'Main', location_type: 'warehouse', is_default: true, manager_user_id: user, address_line1: '9 Dock Rd', address_line2: 'Door 2', city: 'Boston', state_province: 'MA', postal_code: '02101', country_code: 'US' });
  await put('stock_locations', { location_id: id.van, name: 'Van 1', location_type: 'van', assigned_user_id: user });
  await put('stock_locations', { location_id: id.pool, name: 'Harbor spares', location_type: 'client_site', client_id: id.client, is_active: false });
  await put('product_inventory_settings', { service_id: id.firewall, track_stock: true, reorder_point: 2, reorder_quantity: 10, average_cost: 5120, cost_currency: 'USD', default_location_id: id.main, preferred_vendor_id: id.vendor, asset_role: 'component', requestable: true });
  await put('product_inventory_settings', { service_id: id.laptop, track_stock: true, is_serialized: true, creates_asset_on_delivery: true, cost_currency: 'USD', default_asset_type: 'workstation', default_asset_metadata: JSON.stringify({ os_type: 'Windows' }), default_asset_ownership: 'client' });
  await put('product_inventory_settings', { service_id: id.cable, track_stock: true, average_cost: 150, cost_currency: 'USD' });
  await put('product_inventory_settings', { service_id: id.kit, track_stock: false, is_kit: true, kit_pricing_mode: 'fixed', kit_fixed_price: 12000, cost_currency: 'USD' });
  await put('kit_components', { kit_service_id: id.kit, component_service_id: id.firewall, quantity: 1 });
  await put('kit_components', { kit_service_id: id.kit, component_service_id: id.cable, quantity: 3 });

  // The quote the order came from, with a picture that outlived the document it was taken from.
  await file(id.keptPicture, 'firewall-preview.png', { kept_for_quotes: true });
  await put('quotes', { quote_id: id.quote, quote_number: `Q-${id.quote.slice(0, 8)}`, title: 'Firewalls', client_id: id.client, currency_code: 'USD', subtotal: 29700, total_amount: 29700, status: 'accepted', template_id: id.quoteLayout });
  await put('quotes', { quote_id: id.plainQuote, quote_number: `Q-${id.plainQuote.slice(0, 8)}`, title: 'Cables', client_id: id.client, currency_code: 'USD', status: 'draft', template_id: await builtIn('quote') });
  await put('quote_items', { quote_item_id: id.quoteItem, quote_id: id.quote, service_id: id.firewall, description: 'Firewall 9000', quantity: 3, unit_price: 9900, total_price: 29700, service_item_kind: 'product', image_document_id: randomUUID(), image_file_id: id.keptPicture, image_hidden: false });
  await put('quote_items', { quote_item_id: id.hiddenItem, quote_id: id.plainQuote, service_id: id.cable, description: 'Patch cable', quantity: 1, unit_price: 400, total_price: 400, image_hidden: true });
  await put('tax_regions', { region_code: `T${id.rate.slice(0, 6)}`, region_name: 'Harbor' });
  await put('tax_rates', { tax_rate_id: id.rate, region_code: `T${id.rate.slice(0, 6)}`, tax_percentage: 5, start_date: '2026-01-01' });
  await put('sales_orders', { so_id: id.salesOrder, so_number: 'SO-1', client_id: id.client, quote_id: id.quote, status: 'partially_fulfilled', order_date: '2026-10-02T09:00:00Z', expected_ship_date: '2026-10-09T09:00:00Z',
    ship_to: JSON.stringify({ line1: '4 Pier', client_id: id.client }), currency_code: 'USD', client_po_number: 'HD-77', invoice_mode: 'manual', allocation_mode: 'soft', notes: 'Back door', created_by: user });
  await put('sales_order_lines', { so_line_id: id.firewallLine, so_id: id.salesOrder, service_id: id.firewall, quantity_ordered: 3, quantity_fulfilled: 1, quantity_invoiced: 1, quantity_reserved: 2, reserved_location_id: id.main, unit_price: 9900, cost_snapshot: 5120, tax_rate_id: id.rate });
  await put('sales_order_lines', { so_line_id: id.kitLine, so_id: id.salesOrder, service_id: id.kit, quantity_ordered: 1, unit_price: 12000, fulfillment_type: 'drop_ship' });
  await put('sales_order_lines', { so_line_id: id.kitPart, so_id: id.salesOrder, service_id: id.cable, quantity_ordered: 3, unit_price: 0, parent_so_line_id: id.kitLine });

  await put('contracts', { contract_id: id.contract, contract_name: 'Harbor care', currency_code: 'USD', owner_client_id: id.client });
  await put('invoices', { invoice_id: id.invoice, invoice_number: `INV-${id.invoice.slice(0, 8)}`, client_id: id.client, billing_profile_id: id.profile, invoice_date: '2026-10-20', due_date: '2026-11-20', subtotal: 19800, tax: 0, total_amount: 19800, status: 'sent', currency_code: 'USD', template_id: id.invoiceLayout });
  await put('invoice_charges', { item_id: id.orderCharge, invoice_id: id.invoice, service_id: id.firewall, description: 'Firewall 9000', quantity: 1, unit_price: 9900, net_amount: 9900, tax_amount: 0, total_price: 9900, so_line_id: id.firewallLine });
  await put('invoice_charges', { item_id: id.materialCharge, invoice_id: id.invoice, service_id: id.firewall, description: 'Firewall 9000 (material)', quantity: 1, unit_price: 9900, net_amount: 9900, tax_amount: 0, total_price: 9900 });

  await put('purchase_orders', { po_id: id.order, po_number: 'PO-1', vendor_id: id.vendor, status: 'partially_received', order_date: '2026-09-01T09:00:00Z', expected_date: '2026-09-08T09:00:00Z', ship_to_location_id: id.main, currency_code: 'USD', notes: 'Two boxes', created_by: user });
  await put('purchase_orders', { po_id: id.dropShip, po_number: 'PO-2', vendor_id: id.vendor, status: 'draft', is_drop_ship: true, drop_ship_client_id: id.client, drop_ship_address: JSON.stringify({ line1: '4 Pier', city: 'Boston' }), currency_code: 'EUR' });
  await put('purchase_order_lines', { po_line_id: id.firewallPoLine, po_id: id.order, service_id: id.firewall, quantity_ordered: 10, quantity_received: 6, unit_cost: 5000, cost_currency: 'USD', vendor_sku: 'D-FW', source_so_line_id: id.firewallLine });
  await put('purchase_order_lines', { po_line_id: id.laptopPoLine, po_id: id.order, service_id: id.laptop, quantity_ordered: 3, quantity_received: 3, unit_cost: 90000, cost_currency: 'USD' });
  await put('purchase_order_lines', { po_line_id: id.dropShipLine, po_id: id.dropShip, service_id: id.cable, quantity_ordered: 50, unit_cost: 140, cost_currency: 'EUR' });
  await put('po_landed_costs', { landed_cost_id: id.freight, po_id: id.order, cost_type: 'freight', amount: 1200, currency_code: 'USD', allocation_method: 'quantity', description: 'Courier', applied: true, applied_at: '2026-09-09T09:00:00Z' });
  await put('vendor_bills', { bill_id: id.bill, vendor_id: id.vendor, po_id: id.order, bill_number: 'D-1001', bill_date: '2026-09-10T00:00:00Z', due_date: '2026-10-10T00:00:00Z', currency_code: 'USD', status: 'paid', total_amount: 301200, paid_at: '2026-10-01T00:00:00Z', notes: 'Paid by card', created_by: user });
  await put('vendor_bills', { bill_id: id.openBill, vendor_id: id.vendor, bill_number: 'D-1002', bill_date: '2026-10-10T00:00:00Z', currency_code: 'EUR', status: 'open', total_amount: 7000 });
  await put('vendor_bill_lines', { bill_line_id: id.billLine, bill_id: id.bill, service_id: id.firewall, description: 'Firewalls and laptops', quantity: 1, unit_cost: 300000, amount: 300000 });
  await put('vendor_bill_lines', { bill_line_id: id.freightLine, bill_id: id.bill, description: 'Freight', quantity: 1, unit_cost: 1200, amount: 1200 });

  // Work the stock went into: billed, still to bill, covered by a contract.
  await put('ticket_materials', { ticket_material_id: id.billedMaterial, ticket_id: id.ticket, client_id: id.client, service_id: id.firewall, quantity: 1, rate: 9900, currency_code: 'USD', description: 'New firewall', is_billed: true, billed_invoice_id: id.invoice, billed_at: '2026-10-20T00:00:00Z', quote_item_id: id.quoteItem });
  await put('ticket_materials', { ticket_material_id: id.coveredMaterial, ticket_id: id.ticket, client_id: id.client, service_id: id.cable, quantity: 2, rate: 400, currency_code: 'USD', billing_mode: 'contract_covered', contract_id: id.contract });
  await put('project_billing_configs', { config_id: id.config, project_id: id.project, contract_id: id.contract, billing_model: 'fixed_price', total_price: 500000, currency: 'USD', invoice_mode: 'standalone' });
  await put('project_billing_schedule_entries', { schedule_entry_id: id.entry, config_id: id.config, entry_type: 'milestone', description: 'Installed', percentage: 100, trigger_type: 'manual' });
  await put('project_materials', { project_material_id: id.scheduledMaterial, project_id: id.project, client_id: id.client, service_id: id.cable, quantity: 5, rate: 400, currency_code: 'USD', billing_destination: 'schedule_entry', billing_schedule_entry_id: id.entry });
  await put('project_materials', { project_material_id: id.heldMaterial, project_id: id.project, client_id: id.client, service_id: id.laptop, quantity: 1, rate: 150000, currency_code: 'EUR', description: 'For the partner', billing_destination: 'on_hold' });

  // Serialized laptops: one on the shelf, one staged for the project, one delivered as an asset.
  await put('assets', { asset_id: id.asset, asset_tag: `HW-${id.asset}`, name: 'Reception laptop', status: 'active', client_id: id.client, asset_type: 'workstation', serial_number: 'SN-3', vendor_id: id.vendor, service_id: id.laptop });
  const unit = (unit_id: string, serial_number: string, status: string, more: Record<string, unknown> = {}) =>
    put('stock_units', { unit_id, serial_number, status, service_id: id.laptop, unit_cost: 90000, cost_currency: 'USD', received_at: '2026-09-08T10:00:00Z', source_po_id: id.order, ...more });
  await unit(id.shelfUnit, 'SN-1', 'in_stock', { location_id: id.main, mac_address: `02:${id.shelfUnit.slice(0, 8)}`, warranty_expires_at: '2028-09-08T00:00:00Z', warranty_term: '2y', notes: 'Demo unit' });
  await unit(id.stagedUnit, 'SN-2', 'allocated', { location_id: id.main });
  await unit(id.deliveredUnit, 'SN-3', 'delivered', { client_id: id.client, asset_id: id.asset, delivered_at: '2026-10-03T00:00:00Z', loan_due_at: '2026-12-01T00:00:00Z', allocated_so_line_id: id.firewallLine });
  await db('assets').where({ tenant, asset_id: id.asset }).update({ stock_unit_id: id.deliveredUnit });
  const stagingLine = (staging_line_id: string, row: Record<string, unknown>) => put('project_staging_lines', { staging_line_id, project_id: id.project, quantity: 1, created_by: user, ...row });
  await stagingLine(id.stagedLine, { task_id: id.task, kind: 'stock', status: 'reserved', service_id: id.laptop, unit_id: id.stagedUnit, reserved_location_id: id.main, rate: 120000, currency_code: 'USD', billing_destination: 'schedule_entry', billing_schedule_entry_id: id.entry, reserved_at: '2026-10-04T00:00:00Z', reserved_by: user });
  await db('stock_units').where({ tenant, unit_id: id.stagedUnit }).update({ allocated_staging_line_id: id.stagedLine });
  await stagingLine(id.installedLine, { kind: 'stock', status: 'installed', service_id: id.cable, quantity: 5, rate: 400, currency_code: 'USD', project_material_id: id.scheduledMaterial, staged_at: '2026-10-05T00:00:00Z', staged_by: user, installed_at: '2026-10-06T00:00:00Z', installed_by: user });
  await stagingLine(id.clientLine, { kind: 'client_asset', status: 'released', asset_id: id.asset, released_at: '2026-10-07T00:00:00Z', released_by: user });
  await put('staging_containers', { container_id: id.box, project_id: id.project, task_id: id.task, sequence: 1, name: 'Box 1', status: 'sealed', stock_location_id: id.main, location_note: 'Shelf B', notes: 'Heavy', sealed_at: '2026-10-05T00:00:00Z', sealed_by: user, created_by: user });
  await put('staging_containers', { container_id: id.goneBox, project_id: id.project, sequence: 2, deleted_at: '2026-10-05T00:00:00Z', deleted_by: user });
  await put('staging_container_members', { member_id: id.boxed, container_id: id.box, staging_line_id: id.stagedLine, quantity: 1, added_by: user });

  await put('stock_transfers', { transfer_id: id.transfer, from_location_id: id.main, to_location_id: id.van, status: 'received', dispatched_by: user, dispatched_at: '2026-09-20T00:00:00Z', received_by: user, received_at: '2026-09-21T00:00:00Z', notes: 'For the week' });
  await put('stock_transfers', { transfer_id: id.openTransfer, from_location_id: id.main, to_location_id: id.van, status: 'dispatched', dispatched_by: user, dispatched_at: '2026-10-20T00:00:00Z' });
  await put('stock_transfer_lines', { transfer_line_id: id.transferLine, transfer_id: id.transfer, service_id: id.firewall, quantity: 2 });
  await put('stock_transfer_lines', { transfer_line_id: id.unitTransferLine, transfer_id: id.openTransfer, service_id: id.laptop, quantity: 1, unit_id: id.shelfUnit });
  await put('count_sessions', { session_id: id.count, location_id: id.main, status: 'approved', created_by: user, approved_by: user, started_at: '2026-10-10T08:00:00Z', submitted_at: '2026-10-10T09:00:00Z', approved_at: '2026-10-10T10:00:00Z', notes: 'Quarter end' });
  await put('count_sessions', { session_id: id.openCount, location_id: id.van, status: 'in_progress', started_at: '2026-10-21T08:00:00Z' });
  await put('count_lines', { count_line_id: id.countLine, session_id: id.count, service_id: id.firewall, expected_qty: 3, counted_qty: 2, counted_at: '2026-10-10T08:30:00Z', counted_by: user });
  await put('count_lines', { count_line_id: id.serialCountLine, session_id: id.count, service_id: id.laptop, expected_qty: 2, expected_serials: JSON.stringify(['SN-1', 'SN-2']), counted_qty: 2, counted_serials: JSON.stringify(['SN-1', 'SN-2']) });

  // A warranty return whose papers are on file.
  await put('documents', { document_id: id.slip, document_name: 'Return slip', user_id: user, created_by: user });
  await put('asset_custody', { custody_id: id.custody, asset_id: id.asset, client_id: id.client, purpose: 'warranty_evaluation', state: 'with_vendor', next_action_party: 'vendor' });
  await put('rma_cases', { rma_id: id.rma, rma_number: 'RMA-1', rma_type: 'advance_replacement', status: 'sent_to_vendor', returned_unit_id: id.deliveredUnit, service_id: id.laptop, client_id: id.client, asset_id: id.asset, vendor_id: id.vendor, ticket_id: id.ticket,
    custody_id: id.custody, rma_reference: 'V-55', reason: 'Dead screen', dead_unit_due_date: '2026-11-01T00:00:00Z', dead_unit_returned_at: '2026-10-25T00:00:00Z', opened_at: '2026-10-12T00:00:00Z', created_by: user, charge_invoice_id: id.invoice,
    replacement_unit_id: id.shelfUnit, warranty_decided_by: user, warranty_decided_at: '2026-10-13T00:00:00Z', warranty_outcome: 'covered', outbound_carrier: 'UPS', outbound_tracking_number: '1Z', outbound_shipped_at: '2026-10-14T00:00:00Z',
    inbound_carrier: 'DHL', inbound_tracking_number: 'JD', inbound_received_at: '2026-10-15T00:00:00Z', replacement_serial_number: 'SN-1', replacement_received_at: '2026-10-15T00:00:00Z', return_ship_to: '1 Vendor Way', return_by: '2026-11-05' });
  await put('rma_events', { event_id: id.opened, rma_id: id.rma, event_type: 'opened', to_status: 'open', occurred_at: '2026-10-12T00:00:00Z', recorded_at: '2026-10-12T00:01:00Z', actor_user_id: user,
    payload: JSON.stringify({ asset_id: id.asset, custody_id: null, ticket_id: id.ticket, rma_type: 'advance_replacement' }), document_ids: JSON.stringify([]) });
  // A virtual machine's serial number is a UUID, and none of ours.
  await put('rma_events', { event_id: id.shipped, rma_id: id.rma, event_type: 'dead_unit_shipped', from_status: 'open', to_status: 'sent_to_vendor', occurred_at: '2026-10-14T00:00:00Z', recorded_at: '2026-10-14T00:01:00Z', actor_user_id: user, carrier: 'UPS', tracking_number: '1Z', note: 'Two parcels',
    payload: JSON.stringify({ vendor_id: id.vendor, dead_unit_serial_number: id.foreignSerial, return_by: '2026-11-05' }), document_ids: JSON.stringify([id.slip]) });

  // The ledger, in the order it happened. The levels below are what it adds up to.
  let minute = 0;
  const move = (movement_type: string, service_id: string, quantity: number, more: Record<string, unknown> = {}) =>
    put('stock_movements', { movement_id: id[`movement ${++minute}`], movement_type, service_id, quantity, performed_by: user, cost_currency: 'USD', created_at: new Date(Date.UTC(2026, 8, 8, 10, minute)), ...more });
  const order = { source_doc_type: 'purchase_order', source_doc_id: id.order };
  await move('receipt', id.firewall, 6, { to_location_id: id.main, unit_cost: 5000, ...order });
  for (const unitId of [id.shelfUnit, id.stagedUnit, id.deliveredUnit]) await move('receipt', id.laptop, 1, { unit_id: unitId, to_location_id: id.main, unit_cost: 90000, ...order });
  await move('adjust', id.firewall, 0, { unit_cost: 1200, reason: 'landed_cost', ...order });
  await move('transfer_out', id.firewall, 2, { from_location_id: id.main, to_location_id: id.van, source_doc_type: 'transfer', source_doc_id: id.transfer });
  await move('transfer_in', id.firewall, 2, { from_location_id: id.main, to_location_id: id.van, source_doc_type: 'transfer', source_doc_id: id.transfer });
  await move('consume', id.firewall, 1, { from_location_id: id.main, cogs_cost: 5120, source_doc_type: 'sales_order', source_doc_id: id.salesOrder });
  await move('consume', id.firewall, 1, { from_location_id: id.van, cogs_cost: 5120, source_doc_type: 'ticket_material', source_doc_id: id.billedMaterial });
  await move('receipt', id.cable, 100, { to_location_id: id.main, unit_cost: 150, source_doc_type: 'manual' });
  await move('consume', id.cable, 5, { from_location_id: id.main, cogs_cost: 750, source_doc_type: 'project_material', source_doc_id: id.scheduledMaterial });
  await move('consume', id.cable, 1, { from_location_id: id.main, source_doc_type: 'contract', source_doc_id: id.contract });
  await move('adjust', id.firewall, 1, { from_location_id: id.main, reason: 'Cycle count', source_doc_type: 'manual', source_doc_id: id.count });
  await move('rma_out', id.laptop, 1, { unit_id: id.deliveredUnit, source_doc_type: 'rma', source_doc_id: id.rma });
  // Stays at the source with the check-outs; what it did to the stock does not.
  await move('issue_out', id.cable, 4, { from_location_id: id.main, source_doc_type: 'checkout', source_doc_id: id.checkout });
  await move('issue_in', id.cable, 1, { to_location_id: id.main, source_doc_type: 'checkout', source_doc_id: id.checkout });
  // Its material was added and deleted again; the ledger keeps both sides.
  for (const [type, side] of [['consume', 'from_location_id'], ['return_restock', 'to_location_id']]) await move(type, id.cable, 7, { [side]: id.main, source_doc_type: 'ticket_material', source_doc_id: id.deletedMaterial });

  await put('stock_levels', { service_id: id.firewall, location_id: id.main, quantity_on_hand: 2, reserved_quantity: 2, held_quantity: 0, reorder_point: 1 });
  await put('stock_levels', { service_id: id.firewall, location_id: id.van, quantity_on_hand: 1 });
  await put('stock_levels', { service_id: id.laptop, location_id: id.main, quantity_on_hand: 1 });
  await put('stock_levels', { service_id: id.cable, location_id: id.main, quantity_on_hand: 91 });

  // Papers filed with a product and with an order, and the folder a product keeps them in.
  await put('documents', { document_id: id.datasheet, document_name: 'Datasheet', user_id: user, created_by: user, folder_path: '/Datasheets' });
  await put('documents', { document_id: id.picklist, document_name: 'Pick list', user_id: user, created_by: user });
  await put('document_associations', { association_id: id.datasheetLink, document_id: id.datasheet, entity_type: 'product', entity_id: id.firewall });
  await put('document_associations', { association_id: id.picklistLink, document_id: id.picklist, entity_type: 'sales_order', entity_id: id.salesOrder });
  await put('document_folders', { folder_id: id.folder, folder_path: '/Datasheets', folder_name: 'Datasheets', entity_type: 'product', entity_id: id.firewall });
  return id;
}

/** Columns the import decides: who the row belongs to and when it was last written here. */
const NOT_COMPARED = new Set(['tenant', 'updated_at']);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Every row of the fixture's tables with each identity spelled as it was at the source, to compare whole. */
export const commerceRows = (db: Knex, tenant: string, restored: boolean) =>
  rowsAsAtSource(db, tenant, restored, [...COMMERCE_TABLES, 'service_catalog', 'quote_items', 'quotes', 'invoices', 'invoice_charges', 'client_billing_profiles']);

export async function rowsAsAtSource(db: Knex, tenant: string, restored: boolean, tables: readonly string[]): Promise<Record<string, any[]>> {
  const origin = new Map<string, string>();
  if (restored) {
    for (const row of await db('migration_identity_mappings').where({ tenant }).select('source_record_id', 'target_entity_id')) {
      // A record with two identities is known by the first of them; both belong to records of their own.
      if (/^[0-9a-f-]{36}$/i.test(row.source_record_id)) origin.set(row.target_entity_id, row.source_record_id);
    }
  }
  const own = tenantDb(db, tenant), result: Record<string, any[]> = {};
  for (const table of tables) {
    const rows: Record<string, unknown>[] = await ownRows(own, table).select('*');
    result[table] = rows.map(row => {
      const compared = Object.fromEntries(Object.entries(row).filter(([column]) => !NOT_COMPARED.has(column)));
      return JSON.parse(JSON.stringify(compared).replace(UUID, id => origin.get(id) ?? id));
    }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return result;
}
