import { generateInvoiceForCycle } from '../../../test-utils/billingTestHelpers';
import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createInvoiceTicketSourceFixture, addLongInvoiceSources } from '../../../test-utils/invoiceTicketProductionFixtures';

// All cases create synthetic sources in their own isolated migrated database.
// Saved templates exercise the application save action; visual authoring requires
// browser coverage. Authentication is
// supplied by a real fixture user's identity; charge math, DB, transactions and reads
// are not mocked. No completed snapshots are inserted.
const evidenceDir = process.env.INVOICE_TICKET_EVIDENCE_DIR ?? '/tmp/invoice-ticket-evidence';
const state = vi.hoisted(() => ({ user: null as any, tenant: '' }));
vi.mock('@alga-psa/auth', async (original) => {
  const actual = await original<any>();
  return { ...actual, getSession: async () => ({ user: { ...state.user, id: state.user.user_id } }), withAuth: (fn: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(state.tenant, () => fn(state.user, { tenant: state.tenant }, ...args));
  } };
});
vi.mock('@alga-psa/auth/getCurrentUser', () => ({ getCurrentUser: async () => state.user }));

async function createSourceFixture(db: ReturnType<typeof knex>, customize?: (ids: any) => Promise<void>) {
  return createInvoiceTicketSourceFixture(db, { tenant: state.tenant, userId: state.user.user_id }, customize);
}

it('aborts hour block invoice linkage when a covered entry was reversed after charge calculation', async () => {
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    await createSourceFixture(db);
    const source = await db('time_entries').where({ tenant: state.tenant, approval_status: 'APPROVED', invoiced: false }).first();
    expect(source).toBeTruthy();

    // Charge calculation has already selected this approved entry. A concurrent
    // reversal commits before the invoice transaction tries to claim it.
    await db('time_entries').where({ tenant: state.tenant, entry_id: source.entry_id }).update({ approval_status: 'CHANGES_REQUESTED' });
    const { linkAndMarkSourceBillingRecord } = await import('@alga-psa/billing/services/invoiceService');
    await expect(db.transaction((tx) => linkAndMarkSourceBillingRecord({
      tx,
      tenant: state.tenant,
      invoiceId: randomUUID(),
      invoiceItemId: randomUUID(),
      charge: { type: 'hour_block', coveredEntryIds: [source.entry_id] } as any,
      linkedAt: new Date().toISOString(),
    }))).rejects.toThrow(/no longer approved/);
    expect(await db('time_entries').where({ tenant: state.tenant, entry_id: source.entry_id }).first())
      .toMatchObject({ approval_status: 'CHANGES_REQUESTED', invoiced: false });
    expect(await db('invoice_time_entries').where({ tenant: state.tenant, entry_id: source.entry_id })).toHaveLength(0);
  } finally { await db.destroy(); }
}, 120000);

it('renders saved transformed detail and primary tables through preview and PDF', async () => {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    const tenant = state.tenant;
    const ids = await createSourceFixture(db);
    const invoice = await generateInvoiceForCycle(ids.cycleId) as any;
    expect(invoice.invoice_id, JSON.stringify(invoice)).toBeTruthy();
    const { getStandardTemplateAstByCode } = await import('@alga-psa/billing/lib/invoice-template-ast/standardTemplates');
    const { saveInvoiceTemplate } = await import('@alga-psa/billing/actions/invoiceTemplates');
    // Exercise the designer's save action; visual authoring is a separate browser concern.
    const authored = structuredClone(getStandardTemplateAstByCode('standard-invoice-by-ticket'))!;
    authored.transforms = { sourceBindingId: 'timeEntries', outputBindingId: 'sortedDetail', operations: [
      { id: 'sort-amount', type: 'sort', keys: [{ path: 'amount', direction: 'desc' }] },
    ] };
    authored.layout.children!.push(
      { id: 'detail-notice', type: 'text', content: { type: 'literal', value: 'Billed-time detail — included in the charges above' } },
      { id: 'sorted-detail', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'sortedDetail' }, itemBinding: 'entry' }, columns: [
        { id: 'description', header: 'Description', value: { type: 'path', path: 'entry.description' } },
        { id: 'rate', header: 'Rate', value: { type: 'path', path: 'entry.rateDisplay' }, format: 'currency' },
        { id: 'amount', header: 'Amount', value: { type: 'path', path: 'entry.amount' }, format: 'currency' },
      ] },
    );
    const saved = await saveInvoiceTemplate({ template_id: randomUUID(), name: 'Synthetic sorted invoice detail', version: 1, is_default: false, templateAst: authored } as any);
    expect(saved.success, saved.error).toBe(true);
    await db('clients').where({ tenant, client_id: ids.clientId }).update({ properties: { defaultLocale: 'fr' } });
    const template = await db('invoice_templates').where({ tenant, template_id: saved.template!.template_id }).first();
    expect(template.templateAst.transforms.sourceBindingId).toBe('timeEntries');
    const { default: Invoice } = await import('@alga-psa/billing/models/invoice');
    const { mapDbInvoiceToWasmViewModel } = await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
    const { resolveCanvasCollection } = await import('@alga-psa/billing/components/invoice-designer/preview/previewBindings');
    const { evaluateTemplateAst } = await import('@alga-psa/billing/lib/invoice-template-ast/evaluator');
    const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
    const vm = mapDbInvoiceToWasmViewModel(await Invoice.getFullInvoiceById(db, tenant, invoice.invoice_id))!;
    const ast = template.templateAst;
    fs.writeFileSync(`${evidenceDir}/custom-template.json`, JSON.stringify(ast, null, 2));
    const evaluation = evaluateTemplateAst(ast, vm as unknown as Record<string, unknown>);
    const tables: any[] = [];
    const visit = (node: any) => { if (node.type === 'dynamic-table') tables.push(node); (node.children ?? []).forEach(visit); };
    visit(ast.layout);
    expect(tables).toHaveLength(2);
    for (const table of tables) {
      const source = table.repeat.sourceBinding.bindingId;
      expect(resolveCanvasCollection(vm, source, ast)).toEqual({ rows: evaluation.bindings[source] });
    }
    // The overtime entry contributes two time entries (regular + overtime segment).
    expect(resolveCanvasCollection(vm, ast.transforms.outputBindingId, ast).rows).toHaveLength(5);
    expect(resolveCanvasCollection(vm, ast.transforms.outputBindingId, ast).rows.map((row) => row.amount)).toEqual([22500, 15000, 15000, 15000, 15000]);
    fs.writeFileSync(`${evidenceDir}/custom-canvas-rows.json`, JSON.stringify(tables.map((table) => ({
      source: table.repeat.sourceBinding.bindingId,
      ...resolveCanvasCollection(vm, table.repeat.sourceBinding.bindingId, ast),
    })), null, 2));
    const pdf = new PDFGenerationService(tenant);
    const preview = await pdf.renderInvoicePreview({ invoiceId: invoice.invoice_id, templateId: template.template_id });
    expect(preview.html).toContain('Tarifs variables');
    expect(preview.html).toContain('included in the charges above');
    fs.writeFileSync(`${evidenceDir}/custom-preview.html`, preview.html);
    fs.writeFileSync(`${evidenceDir}/custom.pdf`, await pdf.generatePDF({ invoiceId: invoice.invoice_id, userId: state.user.user_id, templateId: template.template_id }));
    const { execFileSync } = await import('node:child_process');
    const text = execFileSync('pdftotext', ['-layout', `${evidenceDir}/custom.pdf`, '-'], { encoding: 'utf8' });
    expect(text).toContain('225,00');
    expect(text).toContain('525,00');
    expect(text).toContain(new Intl.NumberFormat('fr', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(vm.total / 100));
    expect(text).not.toContain('EDITED');
    fs.writeFileSync(`${evidenceDir}/custom.txt`, text);
  } finally { await db.destroy(); }
}, 120000);

async function generateProductionVariant(db: ReturnType<typeof knex>, variant: string, dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  let projectConfigId: string | undefined;
  let cappedProjectId: string | undefined;
  const taskIds: string[] = [];
  const blockEntryIds: string[] = [];
  let blockId: string | undefined;
  const ids = await createSourceFixture(db, async (ids) => {
    const { tenant, clientId, lineId, serviceId, contractId } = ids;
    if (variant === 'cap' || variant === 'recurring-cap') {
      const projectId = randomUUID(), phaseId = randomUUID(), taskId = randomUUID();
      projectConfigId = randomUUID();
      cappedProjectId = projectId;
      const baseProject = await db('projects').where({ tenant }).first();
      const basePhase = await db('project_phases').where({ tenant }).first();
      await db('projects').insert({ ...baseProject, project_id: projectId, client_id: clientId, project_name: 'Acceptance capped project', start_date: '2026-08-01', project_number: `CAP-${projectId.slice(0,6)}`, wbs_code: `CAP-${projectId}`, billing_profile_id: ids.profileId });
      await db('project_phases').insert({ ...basePhase, phase_id: phaseId, project_id: projectId, phase_name: 'Acceptance phase', wbs_code: `CAP-${phaseId}` });
      await db('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'Acceptance capped task', wbs_code: '1.1' });
      await db('project_billing_configs').insert({ tenant, config_id: projectConfigId, project_id: projectId, billing_model: 'time_and_materials', currency: 'USD', invoice_mode: variant === 'cap' ? 'standalone' : 'recurring', contract_id: variant === 'cap' ? null : contractId, cap_amount: 20000, cap_behavior: 'hard_cap' });
      const overtime = await db('time_entries').where({ tenant, contract_line_id: lineId, billable_duration: 120 }).first();
      await db('time_entries').where({ tenant, work_item_id: overtime.work_item_id }).update({ work_item_type: 'project_task', work_item_id: taskId, contract_line_id: variant === 'cap' ? null : lineId });
      // Standalone uncontracted project time exercises the supported cap path.
      if (variant === 'cap') await db('client_contracts').where({ tenant, client_id: clientId }).delete();
    }
    if (variant === 'task-identities') {
      const projectId = randomUUID(), phaseId = randomUUID();
      const baseProject = await db('projects').where({ tenant }).first();
      const basePhase = await db('project_phases').where({ tenant }).first();
      await db('projects').insert({ ...baseProject, project_id: projectId, client_id: clientId,
        project_name: 'Owned task identity acceptance', project_number: `TASK-${projectId.slice(0,6)}`,
        wbs_code: `TASK-${projectId}`, billing_profile_id: ids.profileId });
      await db('project_phases').insert({ ...basePhase, phase_id: phaseId, project_id: projectId, wbs_code: `TASK-${phaseId}` });
      const secondService = randomUUID(), configId = randomUUID();
      const original = await db('service_catalog').where({ tenant, service_id: serviceId }).first();
      await db('service_catalog').insert({ ...original, service_id: secondService, service_name: 'Second task service', default_rate: 18000 });
      await db('service_prices').insert({ tenant, price_id: randomUUID(), service_id: secondService, currency_code: 'USD', rate: 18000 });
      await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: secondService, quantity: 1, custom_rate: 18000 });
      await db('contract_line_service_configuration').insert({ tenant, config_id: configId, contract_line_id: lineId, service_id: secondService, configuration_type: 'Hourly', custom_rate: 18000, quantity: 1 });
      await db('contract_line_service_hourly_config').insert({ tenant, config_id: configId, minimum_billable_time: 0, round_up_to_nearest: 0 });
      const source = await db('time_entries').where({ tenant, contract_line_id: lineId, billable_duration: 60 }).first();
      for (let index = 0; index < 3; index++) {
        const taskId = randomUUID(); taskIds.push(taskId);
        await db('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId,
          task_name: index < 2 ? 'Same public task name' : '', description: null, wbs_code: `1.${index + 1}` });
        for (let entry = 0; entry < (index === 0 ? 2 : 1); entry++) {
          await db('time_entries').insert({ ...source, entry_id: randomUUID(), work_item_type: 'project_task',
            work_item_id: taskId, service_id: entry ? secondService : serviceId });
        }
      }
    }
    if (variant === 'hour-block') {
      // Source setup: granted prepaid block, followed by the real FIFO allocator.
      // The partially covered second entry supplies the supported non-contract
      // due selector; the first is fully covered and must persist as information.
      const blockService = randomUUID(); blockId = randomUUID();
      const original = await db('service_catalog').where({ tenant, service_id: serviceId }).first();
      await db('service_catalog').insert({ ...original, service_id: blockService, service_name: 'Acceptance prepaid support' });
      await db('service_prices').insert({ tenant, price_id: randomUUID(), service_id: blockService, currency_code: 'USD', rate: 15000 });
      await db('hour_blocks').insert({ tenant, block_id: blockId, client_id: clientId, service_id: blockService,
        total_minutes: 180, remaining_minutes: 180, hourly_rate: 15000, purchase_amount: 45000,
        currency_code: 'USD', status: 'active', purchased_at: '2026-09-01', created_by: ids.userId });
      const source = await db('time_entries').where({ tenant, contract_line_id: lineId, billable_duration: 60 }).first();
      const { allocateTimeEntry } = await import('@alga-psa/shared/billingClients/hourBlockService');
      for (const minutes of [60, 180]) {
        const entry = { ...source, entry_id: randomUUID(), contract_line_id: null, service_id: blockService,
          start_time: '2026-09-15T10:00:00Z', end_time: minutes === 60 ? '2026-09-15T11:00:00Z' : '2026-09-15T13:00:00Z',
          work_date: '2026-09-15', billable_duration: minutes };
        blockEntryIds.push(entry.entry_id);
        await db('time_entries').insert(entry);
        const allocations = await db.transaction((tx) => allocateTimeEntry(tx, tenant, clientId, entry));
        expect(allocations.reduce((sum, allocation) => sum + allocation.minutes, 0)).toBe(minutes === 60 ? 60 : 120);
      }
    }
    if (variant === 'bucket') {
      const bucketId = randomUUID();
      await db('contract_line_service_configuration').insert({ tenant, config_id: bucketId, contract_line_id: lineId, service_id: serviceId, configuration_type: 'Bucket' });
      await db('contract_line_service_bucket_config').insert({ tenant, config_id: bucketId, total_minutes: 60, overage_rate: 15000, allow_rollover: false });
      await db('contract_line_buckets').insert({ tenant, bucket_id: bucketId, contract_line_id: lineId, bucket_name: 'Acceptance included hour', total_minutes: 60, overage_rate: 15000, allow_rollover: false, covers_all_services: false });
      await db('contract_line_bucket_services').insert({ tenant, bucket_id: bucketId, contract_line_id: lineId, service_id: serviceId, burn_multiplier: 1 });
      const { findOrCreateCurrentBucketUsageRecord, reconcileBucketUsageRecord } = await import('@alga-psa/shared/billingClients/bucketUsageService');
      await db.transaction(async (tx) => {
        const usage = await findOrCreateCurrentBucketUsageRecord(tx, clientId, serviceId, '2026-08-15', lineId, tenant);
        await reconcileBucketUsageRecord(tx, usage.usage_id, tenant);
        const actual = await tx('bucket_usage').where({ tenant, usage_id: usage.usage_id }).first();
        expect(Number(actual.minutes_used)).toBe(300);
        expect(Number(actual.overage_minutes)).toBe(240);
        fs.writeFileSync(`${dir}/bucket-usage.json`, JSON.stringify(actual, null, 2));
      });
    }
    if (variant === 'multi-tax-long') await addLongInvoiceSources(db, ids);
  });
  const { generateProjectInvoice } = await import('@alga-psa/billing/actions/invoiceGeneration');
  let result: any;
  let hourBlockPreviewSubtotal: number | undefined;
  if (variant === 'hour-block') {
    const { buildClientCadenceDueSelectionInput } = await import('@alga-psa/shared/billingClients/recurringRunExecutionIdentity');
    const { generateInvoiceForSelectionInputs, previewGroupedInvoicesForSelectionInputs } = await import('@alga-psa/billing/actions/invoiceGeneration');
    const periods = await db('recurring_service_periods').where({ tenant: ids.tenant, invoice_window_start: '2026-09-01', invoice_window_end: '2026-10-01' }).whereIn('obligation_id', [ids.lineId, ids.usageLineId]);
    const selectors = periods.map((period) => buildClientCadenceDueSelectionInput({ clientId: ids.clientId,
      scheduleKey: period.schedule_key, periodKey: period.period_key, windowStart: '2026-09-01', windowEnd: '2026-10-01' }));
    selectors.push(buildClientCadenceDueSelectionInput({ clientId: ids.clientId,
      scheduleKey: `schedule:${ids.tenant}:unresolved:time:${blockEntryIds[1]}`,
      periodKey: `period:2026-09-01:2026-10-01:unresolved:time:${blockEntryIds[1]}`,
      windowStart: '2026-09-01', windowEnd: '2026-10-01' }));
    fs.writeFileSync(`${dir}/selectors.json`, JSON.stringify(selectors, null, 2));
    // A source-record selector has no recurring obligation. Both preview and
    // generation must still include its uncovered time on the default invoice.
    const preview = await previewGroupedInvoicesForSelectionInputs([
      { previewGroupKey: 'hour-block', selectorInputs: selectors },
    ]);
    expect(preview.success, JSON.stringify(preview)).toBe(true);
    if (!preview.success) throw new Error(preview.error);
    hourBlockPreviewSubtotal = preview.previews[0].data.subtotal;
    result = await generateInvoiceForSelectionInputs(selectors);
  } else result = await (variant === 'cap' ? generateProjectInvoice(cappedProjectId!) : generateInvoiceForCycle(ids.cycleId));
  expect(result.invoice_id, JSON.stringify(result)).toBeTruthy();
  const { default: Invoice } = await import('@alga-psa/billing/models/invoice');
  const { mapDbInvoiceToWasmViewModel } = await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
  const invoice = await Invoice.getFullInvoiceById(db, ids.tenant, result.invoice_id);
  const vm = mapDbInvoiceToWasmViewModel(invoice)!;
  const charges = await db('invoice_charges').where({ tenant: ids.tenant, invoice_id: result.invoice_id }).orderBy('item_id');
  const links = await db('invoice_time_entries').where({ tenant: ids.tenant, invoice_id: result.invoice_id }).orderBy('invoice_time_entry_id');
  fs.writeFileSync(`${dir}/generated.json`, JSON.stringify({ ids, invoiceId: result.invoice_id, invoiceNumber: invoice!.invoice_number, charges, links, vm }, null, 2));
  for (const charge of charges) {
    const contributions = vm.ticketPresentationRows!.flatMap((r) => r.contributions).filter((c) => c.itemId === charge.item_id);
    expect(contributions.reduce((sum, c) => sum + c.amount, 0)).toBe(Number(charge.net_amount));
    if (contributions.some((c) => c.entryId === null)) expect(contributions).toHaveLength(1);
  }
  expect(vm.ticketPresentationRows!.reduce((sum, row) => sum + row.amount, 0)).toBe(vm.subtotal);
  expect(vm.tax).toBe(charges.reduce((sum, row) => sum + Number(row.tax_amount), 0));
  expect(vm.total).toBe(vm.subtotal + vm.tax);
  if (variant === 'cap' || variant === 'recurring-cap') {
    expect(vm.subtotal).toBe(variant === 'cap' ? 20000 : 55000); expect(vm.tax).toBe(variant === 'cap' ? 2000 : 5500);
    const cappedLinks = links.filter((link) => link.work_item_snapshot.workItemType === 'project_task');
    expect(cappedLinks).toHaveLength(variant === 'recurring-cap' ? 3 : 2);
    // The overtime entry bills as two segment charges in the recurring-cap
    // variant; the cap leaves the segment that still fits intact and writes
    // down the rest.
    const writtenDown = cappedLinks.filter((link) =>
      Number(charges.find((c) => c.item_id === link.item_id)!.net_amount) !== link.work_item_snapshot.netAmount
    );
    expect(writtenDown.length).toBeGreaterThanOrEqual(2);
    for (const link of writtenDown) {
      expect(vm.ticketPresentationRows!.find((r) => r.id === link.item_id)).toMatchObject({ rateKind: 'unknown', rate: null });
      expect(link.work_item_snapshot.rateKind).not.toBe('uniform');
    }
    const usage = await db('project_billing_cap_usage').where({ tenant: ids.tenant, config_id: projectConfigId }).first();
    expect(Number(usage.billed_amount)).toBe(20000); expect(Number(usage.written_down_amount)).toBe(variant === 'cap' ? 25000 : 32500);
    fs.writeFileSync(`${dir}/cap-usage.json`, JSON.stringify(usage, null, 2));
    const { addManualItemsToInvoice } = await import('@alga-psa/billing/actions/invoiceModification');
    const adjusted = await addManualItemsToInvoice(result.invoice_id, [
      { description: 'Cap acceptance line discount', quantity: 1, rate: -1000, is_discount: true, discount_type: 'fixed', applies_to_item_id: charges.find((c) => Number(c.net_amount) > 0)!.item_id, is_taxable: false },
      { description: 'Cap acceptance negative credit', quantity: 1, rate: -500, is_taxable: false },
      { description: 'Cap acceptance information', quantity: 1, rate: 0, is_taxable: false, service_id: charges.find((c) => Number(c.net_amount) > 0)!.service_id },
    ] as any) as any;
    const adjustedVm = mapDbInvoiceToWasmViewModel(adjusted)!;
    expect(adjustedVm.subtotal).toBe(vm.subtotal - 1500);
    // Discounts lower the taxable base before tax. The generated invoice has no
    // discount (tax stays 2000 / 5500 above); the -1000 line discount and -500
    // negative credit then take 1500 off the base, i.e. 10% = 150 off the tax:
    // 2000 -> 1850 (cap) and 5500 -> 5350 (recurring-cap).
    expect(adjustedVm.tax).toBe(vm.tax - 150);
    expect(adjustedVm.tax).toBe(variant === 'cap' ? 1850 : 5350);
    expect(adjustedVm.total).toBe(vm.total - 1500 - 150);
    for (const description of ['Cap acceptance line discount', 'Cap acceptance negative credit', 'Cap acceptance information']) {
      expect(adjustedVm.ticketPresentationRows!.filter((row) => row.description === description)).toHaveLength(1);
    }
    expect(await db('invoice_time_entries').where({ tenant: ids.tenant, invoice_id: result.invoice_id }).orderBy('invoice_time_entry_id')).toEqual(links);
    expect(adjustedVm.ticketPresentationRows!.reduce((sum, row) => sum + row.amount, 0)).toBe(adjustedVm.subtotal);
    fs.writeFileSync(`${dir}/inline-adjustments.json`, JSON.stringify(adjustedVm, null, 2));

  }
  if (variant === 'bucket') {
    const bucketCharges = charges.filter((charge) => charge.billing_charge_type === 'bucket');
    expect(bucketCharges).toHaveLength(1);
    expect(Number(bucketCharges[0].net_amount)).toBe(60000);
    expect(vm.ticketPresentationRows!.find((row) => row.id === bucketCharges[0].item_id)?.contributions).toEqual([{ itemId: bucketCharges[0].item_id, entryId: null, amount: 60000 }]);
    // Bucket-covered work is priced once: four overage hours at $150,
    // plus one $50 usage unit. The hourly configuration must not rebill it.
    expect(charges.filter((charge) => charge.billing_charge_type === 'hourly')).toHaveLength(0);
    expect(vm.subtotal).toBe(4 * 15000 + 5000);
    const periods = await db('recurring_service_periods').where({ tenant: ids.tenant, invoice_id: result.invoice_id });
    expect(periods.length).toBeGreaterThan(0);
    expect(periods.every((period) => period.lifecycle_state === 'billed' && period.invoice_charge_detail_id)).toBe(true);
    fs.writeFileSync(`${dir}/recurring-periods.json`, JSON.stringify(periods, null, 2));
    const before = await db('invoice_charges').where({ tenant: ids.tenant, invoice_id: result.invoice_id }).orderBy('item_id');
    expect((await generateInvoiceForCycle(ids.cycleId) as any)?.invoice_id).toBeUndefined();
    expect(await db('invoice_charges').where({ tenant: ids.tenant, invoice_id: result.invoice_id }).orderBy('item_id')).toEqual(before);
  }
  if (variant === 'task-identities') {
    expect(links).toHaveLength(9);
    const tasks = vm.ticketGroups!.filter((group) => group.workItemType === 'project_task');
    expect(tasks).toHaveLength(3);
    expect(new Set(tasks.map((group) => group.workItemId))).toEqual(new Set(taskIds));
    expect(tasks.filter((group) => group.label === 'Same public task name')).toHaveLength(2);
    const mixed = tasks.find((group) => group.workItemId === taskIds[0])!;
    expect(new Set(mixed.entries.map((entry) => entry.serviceId)).size).toBe(2);
    expect(mixed).toMatchObject({ rateKind: 'mixed', rate: null, totalHours: 2, totalAmount: 33000 });
    expect(tasks.find((group) => group.workItemId === taskIds[2])).toMatchObject({ labelKey: 'time.task', ticketNumber: null });
    expect(vm.subtotal).toBe(150500);
    const { attachInvoiceTimeCollections } = await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
    const reordered = attachInvoiceTimeCollections({ ...vm }, [...invoice!.invoice_charges!].reverse());
    expect(reordered.ticketGroups).toEqual(vm.ticketGroups);
    expect(reordered.timeEntries).toEqual(vm.timeEntries);
    await db('project_tasks').where({ tenant: ids.tenant }).whereIn('task_id', taskIds).update({ task_name: 'EDITED PRIVATE SOURCE' });
    expect(mapDbInvoiceToWasmViewModel(await Invoice.getFullInvoiceById(db, ids.tenant, result.invoice_id))).toEqual(vm);
  }
  if (variant === 'hour-block') {
    expect(invoice!.billing_profile_id).toBe(ids.profileId);
    expect(vm.subtotal).toBe(hourBlockPreviewSubtotal);
    const uncoveredTimeLink = links.find((link) => link.entry_id === blockEntryIds[1]);
    expect(uncoveredTimeLink).toBeDefined();
    expect(charges.find((charge) => charge.item_id === uncoveredTimeLink!.item_id)).toMatchObject({
      billing_profile_id: ids.profileId,
      net_amount: '15000',
    });
    const information = charges.filter((charge) => charge.billing_charge_type === 'hour_block');
    expect(information).toHaveLength(1);
    expect(Number(information[0].net_amount)).toBe(0);
    expect(information[0].description).toContain('3.0 hrs consumed, 0.0 hrs remaining');
    expect(vm.ticketPresentationRows!.filter((row) => row.id === information[0].item_id)).toHaveLength(1);
    expect(vm.ticketPresentationRows!.find((row) => row.id === information[0].item_id)?.amount).toBe(0);
    // Prepaid information is not a recurring contract obligation and has no
    // configuration-backed detail. Preserve that accounting representation.
    const details = await db('invoice_charge_details').where({ tenant: ids.tenant }).whereIn('item_id', charges.map((charge) => charge.item_id));
    expect(details.length).toBeGreaterThan(0);
    expect(details.every((detail) => new Date(detail.service_period_start).toISOString().startsWith('2026-08-01'))).toBe(true);
    expect(details.every((detail) => new Date(detail.service_period_end).toISOString().startsWith('2026-08-31'))).toBe(true);
    expect((await db('time_entries').where({ tenant: ids.tenant }).whereIn('entry_id', blockEntryIds)).every((entry) => entry.invoiced)).toBe(true);
    expect(Number((await db('hour_blocks').where({ tenant: ids.tenant, block_id: blockId }).first()).remaining_minutes)).toBe(0);
    fs.writeFileSync(`${dir}/persisted-prepaid.json`, JSON.stringify({ blockId, blockEntryIds, information, details }, null, 2));
  }
  if (variant === 'multi-tax-long') {
    expect(links).toHaveLength(75);
    expect(vm.subtotal).toBe(1137500); expect(vm.tax).toBe(167750);
    expect(vm.ticketPresentationRows!.find((row) => row.contributions.length > 2)).not.toHaveProperty('taxRate');
  }
  const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
  const standard = await db('standard_invoice_templates').where({ standard_invoice_template_code: 'standard-invoice-by-ticket' }).first();
  const pdf = new PDFGenerationService(ids.tenant);
  const preview = await pdf.renderInvoicePreview({ invoiceId: result.invoice_id, templateId: standard.template_id });
  if (variant === 'hour-block') {
    expect(preview.html).toContain('3.0 hrs consumed, 0.0 hrs remaining');
    expect(preview.html).toContain('2026');
    expect(vm.items.some((item) => item.servicePeriodStart?.startsWith('2026-08-01') && item.servicePeriodEnd?.startsWith('2026-08-31'))).toBe(true);
  }
  fs.writeFileSync(`${dir}/preview.html`, preview.html);
  fs.writeFileSync(`${dir}/production.pdf`, await pdf.generatePDF({ invoiceId: result.invoice_id, userId: ids.userId, templateId: standard.template_id }));
  return { ids, invoiceId: result.invoice_id, invoiceNumber: invoice!.invoice_number, variant, origin: 'production generation' };
}

it.each(['cap', 'recurring-cap', 'bucket', 'multi-tax-long', 'task-identities', 'hour-block'])('verifies %s production generation and persistence', async (variant) => {
  const dir = `${evidenceDir}/${variant}`;
  fs.mkdirSync(dir, { recursive: true });
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    await generateProductionVariant(db, variant, dir);
  } finally { await db.destroy(); }
}, 180000);

it('saves and verifies a named nested alias on the generated long invoice through production preview/PDF', async () => {
  const dir = `${evidenceDir}/designer`;
  fs.mkdirSync(dir, { recursive: true });
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    const ids = await createSourceFixture(db, (ids) => addLongInvoiceSources(db, ids));
    const invoice = await generateInvoiceForCycle(ids.cycleId) as any;
    expect(invoice.invoice_id, JSON.stringify(invoice)).toBeTruthy();
    const generated = { ids, invoiceId: invoice.invoice_id, invoiceNumber: invoice.invoice_number };
    const { getStandardTemplateAstByCode } = await import('@alga-psa/billing/lib/invoice-template-ast/standardTemplates');
    const { saveInvoiceTemplate } = await import('@alga-psa/billing/actions/invoiceTemplates');
    let templateId: string | undefined;
    {
      // Seed an existing custom layout through the supported save action. The
      // visual editor exposes collection selection, but no alias-declaration UI.
      const ast = structuredClone(getStandardTemplateAstByCode('standard-invoice-by-ticket'))!;
      ast.bindings!.collections!.nestedEntries = { id: 'nestedEntries', kind: 'collection', path: 'group.entries' };
      ast.transforms = { sourceBindingId: 'timeEntries', outputBindingId: 'selectedTime', operations: [{ id: 'mixed-filter', type: 'filter', predicate: { type: 'comparison', path: 'rateKind', op: 'eq', value: 'mixed' } }, { id: 'rate-sort', type: 'sort', keys: [{ path: 'rateDisplay', direction: 'asc' }] }] };
      const columns: any[] = [
        { id: 'description', header: 'Description', value: { type: 'path', path: 'entry.description' }, format: 'text' },
        { id: 'ticket', header: 'Ticket', value: { type: 'path', path: 'entry.ticketNumber' }, format: 'text' },
        { id: 'hours', header: 'Hours', value: { type: 'path', path: 'entry.hours' }, format: 'number' },
        { id: 'rate', header: 'Rate', value: { type: 'path', path: 'entry.rateDisplay' }, format: 'currency' },
        { id: 'amount', header: 'Amount', value: { type: 'path', path: 'entry.amount' }, format: 'currency' },
      ];
      const nested: any = { id: 'ticket-region', type: 'stack', direction: 'column', repeat: { sourceBinding: { bindingId: 'ticketGroups' }, itemBinding: 'group' }, children: [
        { id: 'ticket-label', type: 'text', content: { type: 'path', path: 'group.label' } },
        { id: 'entry-detail', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'nestedEntries' }, itemBinding: 'entry' }, columns },
      ] };
      if (!ast.layout.children) throw new Error('Standard invoice template must have layout children');
      const totalsIndex = ast.layout.children.findIndex((node) => node.id === 'totals-wrap');
      ast.layout.children.splice(totalsIndex < 0 ? ast.layout.children.length : totalsIndex, 0,
        { id: 'detail-notice', type: 'text', content: { type: 'literal', value: 'Billed-time detail — included in the charges above' } },
        { id: 'filtered-detail', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'selectedTime' }, itemBinding: 'entry' }, columns },
        nested);
      const saved = await saveInvoiceTemplate({ template_id: randomUUID(), name: 'Acceptance nested ticket detail', version: 1, is_default: false, templateAst: ast } as any);
      expect(saved.success, saved.error).toBe(true); templateId = saved.template!.template_id;
      await db('clients').where({ tenant: state.tenant, client_id: generated.ids.clientId }).update({ properties: { defaultLocale: 'fr' } });
      fs.writeFileSync(`${dir}/source.json`, JSON.stringify({ templateId, invoiceId: generated.invoiceId, invoiceNumber: generated.invoiceNumber }, null, 2));
    }
    expect(templateId).toBeTruthy();
    const template = await db('invoice_templates').where({ tenant: state.tenant, template_id: templateId }).first();
    const { default: Invoice } = await import('@alga-psa/billing/models/invoice');
    const { mapDbInvoiceToWasmViewModel } = await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
    const { evaluateTemplateAst } = await import('@alga-psa/billing/lib/invoice-template-ast/evaluator');
    const { resolveCanvasCollection, resolveCanvasRowScope } = await import('@alga-psa/billing/components/invoice-designer/preview/previewBindings');
    const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
    const vm = mapDbInvoiceToWasmViewModel(await Invoice.getFullInvoiceById(db, state.tenant, generated.invoiceId))!;
    const ast = template.templateAst;
    {
      const region = ast.layout.children.find((node: any) => node.id === 'ticket-region');
      const detail = region.children.find((node: any) => node.id === 'entry-detail');
      expect(detail.repeat.sourceBinding.bindingId).toBe('nestedEntries');
      expect(detail.columns).toHaveLength(5);
      expect(ast.transforms.operations.some((op: any) => op.type === 'sort' && op.keys[0].path === 'rateDisplay')).toBe(true);
    }
    const scope = resolveCanvasRowScope(vm, ast, 'entry-detail');
    const nested = resolveCanvasCollection(vm, 'nestedEntries', ast, scope);
    expect(nested.rows).toHaveLength(73);
    expect(nested.rows.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(1102500);
    const evaluation = evaluateTemplateAst(ast, vm as any);
    const transformed = resolveCanvasCollection(vm, ast.transforms.outputBindingId, ast);
    expect(transformed.rows).toEqual(evaluation.bindings[ast.transforms.outputBindingId]);
    fs.writeFileSync(`${dir}/canvas.json`, JSON.stringify({ nested, transformed }, null, 2));
    fs.writeFileSync(`${dir}/saved-template.json`, JSON.stringify(ast, null, 2));
    const pdf = new PDFGenerationService(state.tenant);
    for (const locale of ['en', 'zz-unavailable', 'fr']) {
      await db('clients').where({ tenant: state.tenant, client_id: generated.ids.clientId }).update({ properties: { defaultLocale: locale } });
      const localized = await pdf.renderInvoicePreview({ invoiceId: generated.invoiceId, templateId });
      expect(localized.html).toContain(locale === 'fr' ? 'Tarifs variables' : 'Mixed rates');
      fs.writeFileSync(`${dir}/preview-${locale}.html`, localized.html);
      fs.writeFileSync(`${dir}/nested-${locale}.pdf`, await pdf.generatePDF({ invoiceId: generated.invoiceId, userId: state.user.user_id, templateId }));
    }
    const preview = await pdf.renderInvoicePreview({ invoiceId: generated.invoiceId, templateId });
    fs.writeFileSync(`${dir}/preview.html`, preview.html);
    expect(preview.html).toContain('375,00'); expect(preview.html).toContain('Tarifs variables');
    fs.writeFileSync(`${dir}/nested.pdf`, await pdf.generatePDF({ invoiceId: generated.invoiceId, userId: state.user.user_id, templateId }));
    const { execFileSync } = await import('node:child_process');
    const text = execFileSync('pdftotext', ['-layout', `${dir}/nested.pdf`, '-'], { encoding: 'utf8' });
    const info = execFileSync('pdfinfo', [`${dir}/nested.pdf`], { encoding: 'utf8' });
    fs.writeFileSync(`${dir}/nested.txt`, text); fs.writeFileSync(`${dir}/pdfinfo.txt`, info);
    expect(Number(info.match(/Pages:\s+(\d+)/)?.[1])).toBeGreaterThan(1);
    const readingOrderText = execFileSync('pdftotext', ['-raw', `${dir}/nested.pdf`, '-'], { encoding: 'utf8' });
    expect(text).toContain('375,00');
    expect(readingOrderText.replace(/\s+/g, ' ')).toContain('Tarifs variables');
    expect(text).toContain('included in the charges above');
    expect(text.replace(/\s/g, '')).toContain(new Intl.NumberFormat('fr', { minimumFractionDigits: 2 }).format(vm.total / 100).replace(/\s/g, ''));
    const pages = text.split('\f');
    expect(pages.some((page) => page.includes('Sous-total') && page.includes('Taxes') && page.includes('Total'))).toBe(true);
    expect(text).not.toContain('PRIVATE');
    expect((preview.html.match(/150,00/g) ?? []).length).toBeGreaterThanOrEqual(73);
  } finally { await db.destroy(); }
}, 180000);

it('surfaces declared scalar and missing collection diagnostics through production preview and PDF', async () => {
  const dir = `${evidenceDir}/diagnostics`; fs.mkdirSync(dir, { recursive: true });
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    const ids = await createSourceFixture(db);
    const invoice = await generateInvoiceForCycle(ids.cycleId) as any;
    expect(invoice.invoice_id, JSON.stringify(invoice)).toBeTruthy();
    const generated = { invoiceId: invoice.invoice_id, invoiceNumber: invoice.invoice_number };
    const { saveInvoiceTemplate } = await import('@alga-psa/billing/actions/invoiceTemplates');
    const { getStandardTemplateAstByCode } = await import('@alga-psa/billing/lib/invoice-template-ast/standardTemplates');
    const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
    const sources: Array<{ path: string; templateId: string; invoiceId: string; invoiceNumber: string }> = [];
    for (const path of ['invoiceNumber', 'missing.path']) {
      const ast = structuredClone(getStandardTemplateAstByCode('standard-invoice-by-ticket'))!;
      ast.bindings!.collections!.bad = { id: 'bad', kind: 'collection', path };
      ast.layout.children = [{ id: 'bad-table', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'bad' }, itemBinding: 'entry' }, columns: [{ id: 'amount', header: 'Amount', value: { type: 'path', path: 'entry.amount' }, format: 'currency' }] }];
      const saved = await saveInvoiceTemplate({ template_id: randomUUID(), name: `Acceptance diagnostic ${path}`, version: 1, is_default: false, templateAst: ast } as any);
      expect(saved.success, saved.error).toBe(true);
      const pdf = new PDFGenerationService(state.tenant), templateId = saved.template!.template_id;
      await expect(pdf.renderInvoicePreview({ invoiceId: generated.invoiceId, templateId })).rejects.toThrow(path);
      await expect(pdf.generatePDF({ invoiceId: generated.invoiceId, userId: state.user.user_id, templateId })).rejects.toThrow(path);
      sources.push({ path, templateId, invoiceId: generated.invoiceId, invoiceNumber: generated.invoiceNumber });
    }
    fs.writeFileSync(`${dir}/sources.json`, JSON.stringify(sources, null, 2));
  } finally { await db.destroy(); }
}, 120000);

it('verifies saved detail and historical locale matrix through persisted reads, preview and PDF', async () => {
  const dir = `${evidenceDir}/locale-matrix`; fs.mkdirSync(dir, { recursive: true });
  const db = await createTestDbConnection();
  try {
    state.user = await db('users as u')
      .join('user_roles as ur', function () { this.on('ur.user_id', 'u.user_id').andOn('ur.tenant', 'u.tenant'); })
      .join('roles as r', function () { this.on('r.role_id', 'ur.role_id').andOn('r.tenant', 'ur.tenant'); })
      .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
      .select('u.*').orderBy('u.user_id').first();
    if (!state.user) throw new Error('Migrated test database must seed an internal fixture user');
    state.tenant = state.user.tenant;
    const { getStandardTemplateAstByCode } = await import('@alga-psa/billing/lib/invoice-template-ast/standardTemplates');
    const { saveInvoiceTemplate } = await import('@alga-psa/billing/actions/invoiceTemplates');
    const authored = structuredClone(getStandardTemplateAstByCode('standard-invoice-by-ticket'))!;
    authored.bindings!.collections!.nestedEntries = { id: 'nestedEntries', kind: 'collection', path: 'group.entries' };
    authored.transforms = { sourceBindingId: 'timeEntries', outputBindingId: 'datedDetail', operations: [
      { id: 'sort-date', type: 'sort', keys: [{ path: 'date', direction: 'desc' }] },
    ] };
    const columns: any[] = [
      { id: 'date', header: 'Date', value: { type: 'path', path: 'entry.date' }, format: 'date' },
      { id: 'description', header: 'Description', value: { type: 'path', path: 'entry.description' } },
      { id: 'ticket', header: 'Ticket', value: { type: 'path', path: 'entry.ticketNumber' } },
      { id: 'hours', header: 'Hours', value: { type: 'path', path: 'entry.hours' }, format: 'number' },
      { id: 'rate', header: 'Rate', value: { type: 'path', path: 'entry.rateDisplay' }, format: 'currency' },
      { id: 'amount', header: 'Amount', value: { type: 'path', path: 'entry.amount' }, format: 'currency' },
    ];
    authored.layout.children!.push(
      { id: 'detail-notice', type: 'text', content: { type: 'i18n', i18nKey: 'time.detail', defaultValue: 'Billed-time detail — included in the charges above' } },
      { id: 'detail-coverage-note', type: 'text', content: { type: 'path', path: 'ticketDetailNote' } },
      { id: 'dated-detail', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'datedDetail' }, itemBinding: 'entry' }, columns },
      { id: 'ticket-region', type: 'stack', direction: 'column', repeat: { sourceBinding: { bindingId: 'ticketGroups' }, itemBinding: 'group' }, children: [
        { id: 'ticket-label', type: 'text', content: { type: 'path', path: 'group.label' } },
        { id: 'entry-detail', type: 'dynamic-table', repeat: { sourceBinding: { bindingId: 'nestedEntries' }, itemBinding: 'entry' }, columns },
      ] },
    );
    const saved = await saveInvoiceTemplate({ template_id: randomUUID(), name: 'Synthetic historical locale detail', version: 1, is_default: false, templateAst: authored } as any);
    expect(saved.success, saved.error).toBe(true);
    const templateId = saved.template!.template_id;
    const template = await db('invoice_templates').where({ tenant: state.tenant, template_id: templateId }).first();
    const ast = template.templateAst;
    const walk = (node: any): any[] => [node, ...(node.children ?? []).flatMap(walk)];
    const nodes = walk(ast.layout);
    const region = nodes.find((node) => node.type === 'stack' && node.repeat?.itemBinding === 'group');
    expect(region.repeat.sourceBinding.bindingId).toBe('ticketGroups');
    const nested = region.children.find((node: any) => node.type === 'dynamic-table');
    expect(ast.bindings.collections[nested.repeat.sourceBinding.bindingId].path).toBe('group.entries');
    const flat = nodes.find((node) => node.repeat?.sourceBinding.bindingId === ast.transforms.outputBindingId);
    expect(flat.columns).toHaveLength(6); expect(nested.columns).toHaveLength(6);
    expect(ast.transforms.operations).toContainEqual(expect.objectContaining({ type: 'sort', keys: [{ path: 'date', direction: 'desc' }] }));
    fs.writeFileSync(`${dir}/saved-template.json`, JSON.stringify(template, null, 2));
    const { default: Invoice } = await import('@alga-psa/billing/models/invoice');
    const { mapDbInvoiceToWasmViewModel } = await import('@alga-psa/billing/lib/adapters/invoiceAdapters');
    const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
    const { runAuthoritativeInvoiceTemplatePreview } = await import('@alga-psa/billing/actions/invoiceTemplatePreview');
    const { importTemplateAstToWorkspace } = await import('@alga-psa/billing/components/invoice-designer/ast/workspaceAst');
    const { resolveCanvasCollection, resolveCanvasRowScope, formatBoundValue } = await import('@alga-psa/billing/components/invoice-designer/preview/previewBindings');
    const { localizeTimePresentation } = await import('@alga-psa/billing/lib/invoice-template-ast/timePresentationLocalization');
    const { localizeTemplateAstForLocale } = await import('@alga-psa/billing/lib/invoice-template-ast/i18nLabels');
    const { execFileSync } = await import('node:child_process');
    // Own every generated invoice. No dependency on another test's execution
    // order, persisted files, user identity, or disposable database lifetime.
    const cases: any[] = [];
    for (const variant of ['task-identities', 'hour-block', 'multi-tax-long']) {
      cases.push(await generateProductionVariant(db, variant, `${dir}/sources/${variant}`));
    }
    for (const variant of ['historical-v1', 'historical-fallbacks', 'historical-partial', 'historical-none']) {
      const ids = await createSourceFixture(db);
      const generated = await generateInvoiceForCycle(ids.cycleId) as any;
      expect(generated.invoice_id).toBeTruthy();
      const before = await db('invoice_time_entries').where({ tenant: ids.tenant, invoice_id: generated.invoice_id }).orderBy('entry_id');
      // EXPLICIT HISTORICAL FIXTURES: generate supported owned time first, then
      // persist old/missing snapshot shapes. These mutations do not demonstrate
      // a supported orphan producer and are never a historical backfill.
      for (let index = 0; index < before.length; index++) {
        const original = before[index];
        let snapshot = structuredClone(original.work_item_snapshot);
        if (variant === 'historical-none' || (variant === 'historical-partial' && index === 0)) snapshot = null;
        // Pre-rate-capture snapshots: rates render unknown, work identity stays.
        else if (variant === 'historical-v1') snapshot = { ...snapshot, version: 1 };
        else if (variant === 'historical-fallbacks') {
          if (index === 0) snapshot = { ...snapshot, workItemType: 'ad_hoc', workItemId: null, ticketNumber: null, title: null, description: 'Frozen historical public work' };
          if (index === 1) snapshot = { ...snapshot, workItemType: 'project_task', workItemId: randomUUID(), ticketNumber: null, title: null, description: null };
          if (index === 2) snapshot = { ...snapshot, ticketNumber: null, title: null, description: null };
          // Keep the real overtime snapshot mixed; v1 must display unknown even
          // if historical numeric rate fields happen to be populated.
          if (snapshot.rateKind !== 'mixed') snapshot = { ...snapshot, version: 1 };
        }
        await db('invoice_time_entries').where({ tenant: ids.tenant, invoice_time_entry_id: original.invoice_time_entry_id }).update({ work_item_snapshot: snapshot });
      }
      const after = await db('invoice_time_entries').where({ tenant: ids.tenant, invoice_id: generated.invoice_id }).orderBy('entry_id');
      fs.writeFileSync(`${dir}/${variant}-fixture.json`, JSON.stringify({ ids, invoiceId: generated.invoice_id, origin: 'supported generation followed by disclosed historical snapshot mutation', before, after }, null, 2));
      cases.push({ ids, variant, invoiceId: generated.invoice_id, origin: 'disclosed persisted historical fixture' });
    }
    const manifest: any[] = [];
    for (const fixture of cases) {
      const invoice = await Invoice.getFullInvoiceById(db, state.tenant, fixture.invoiceId);
      const vm = mapDbInvoiceToWasmViewModel(invoice)!;
      const frozen = JSON.stringify(vm);
      // Compare every persisted column in primary-key order: SQL scan order is
      // unspecified and can change between the baseline and post-render reads.
      const links = await db('invoice_time_entries').where({ tenant: state.tenant, invoice_id: fixture.invoiceId }).orderBy('invoice_time_entry_id');
      const charges = await db('invoice_charges').where({ tenant: state.tenant, invoice_id: fixture.invoiceId }).orderBy('item_id');
      if (fixture.variant === 'historical-fallbacks') {
        // Rewrite the historical rows in reverse order without changing any
        // values. PostgreSQL may change their physical scan order after updates;
        // persisted snapshots and rendered invoice data must remain unchanged.
        for (const link of [...links].reverse()) {
          await db('invoice_time_entries')
            .where({ tenant: state.tenant, invoice_time_entry_id: link.invoice_time_entry_id })
            .update({ work_item_snapshot: db.ref('work_item_snapshot') });
        }
        expect(mapDbInvoiceToWasmViewModel(await Invoice.getFullInvoiceById(db, state.tenant, fixture.invoiceId))).toEqual(vm);
      }
      for (const charge of charges) {
        const contributions = vm.ticketPresentationRows!.flatMap((row) => row.contributions).filter((c) => c.itemId === charge.item_id);
        expect(contributions.reduce((sum, c) => sum + c.amount, 0)).toBe(Number(charge.net_amount));
        if (contributions.some((c) => c.entryId === null)) expect(contributions).toHaveLength(1);
      }
      if (fixture.variant === 'historical-fallbacks') {
        expect(vm.ticketGroups!.some((group) => group.workItemType === 'ad_hoc')).toBe(true);
        expect(vm.timeEntries!.some((entry) => entry.rateKind === 'unknown' && entry.rate === null)).toBe(true);
      }
      if (fixture.variant === 'historical-v1') {
        expect(vm.timeEntries!.some((entry) => entry.rateKind === 'unknown' && entry.rate === null)).toBe(true);
      }
      // Missing historical detail must not be reconstructed from live work.
      if (fixture.variant === 'historical-partial' || fixture.variant === 'historical-none') {
        expect(vm.timeEntries ?? []).toHaveLength(links.filter((link) => link.work_item_snapshot).length);
      }
      if (fixture.variant === 'historical-none') expect(vm.timeEntries ?? []).toHaveLength(0);
      for (const locale of ['en', 'fr', 'zz-unavailable']) {
        const prefix = `${dir}/${fixture.variant}-${locale}`;
        const localized = await localizeTemplateAstForLocale(ast, locale);
        const effectiveLocale = localized.locale ?? 'en';
        expect(effectiveLocale).toBe(locale === 'fr' ? 'fr' : 'en');
        const display = localizeTimePresentation(vm, localized.t);
        const workspace = importTemplateAstToWorkspace(ast);
        const authoritative = await runAuthoritativeInvoiceTemplatePreview({ workspace, invoiceData: vm, locale });
        expect(authoritative.success, JSON.stringify(authoritative)).toBe(true);
        expect(authoritative.effectiveLocale).toBe(effectiveLocale);
        const canvasFlat = resolveCanvasCollection(vm, flat.repeat.sourceBinding.bindingId, ast);
        const scope = resolveCanvasRowScope(vm, ast, nested.id);
        const canvasNested = resolveCanvasCollection(vm, nested.repeat.sourceBinding.bindingId, ast, scope);
        expect(canvasFlat.rows).toEqual([...(vm.timeEntries ?? [])].sort((a, b) => String(b.date).localeCompare(String(a.date))));
        expect(canvasNested.rows).toEqual(vm.ticketGroups?.[0]?.entries ?? []);
        await db('clients').where({ tenant: state.tenant, client_id: fixture.ids.clientId }).update({ properties: { defaultLocale: locale } });
        const pdf = new PDFGenerationService(state.tenant);
        expect(await pdf.resolveRenderLocale({ invoiceId: fixture.invoiceId })).toBe(effectiveLocale);
        const preview = await pdf.renderInvoicePreview({ invoiceId: fixture.invoiceId, templateId });
        fs.writeFileSync(`${prefix}.html`, preview.html);
        fs.writeFileSync(`${prefix}.pdf`, await pdf.generatePDF({ invoiceId: fixture.invoiceId, templateId, userId: state.user.user_id }));
        const text = execFileSync('pdftotext', ['-layout', `${prefix}.pdf`, '-'], { encoding: 'utf8' });
        fs.writeFileSync(`${prefix}.txt`, text);
        // -layout interleaves wrapped table columns, splitting labels; assert
        // containment against reading-order extraction and keep -layout as the
        // human-readable artifact.
        const flowText = execFileSync('pdftotext', ['-raw', `${prefix}.pdf`, '-'], { encoding: 'utf8' });
        const compact = (value: string) => value.replace(/\s/g, '');
        const expected: string[] = [localized.t?.('time.detail', { defaultValue: 'Billed-time detail — included in the charges above' }) ?? 'Billed-time detail — included in the charges above'];
        if (display.timeEntries?.some((entry) => entry.rateKind === 'mixed')) expected.push(locale === 'fr' ? 'Tarifs variables' : 'Mixed rates');
        if (display.timeEntries?.some((entry) => entry.rateKind === 'unknown')) expected.push(locale === 'fr' ? 'Tarif indisponible' : 'Rate unavailable');
        if (display.ticketCoverageNote) expected.push(display.ticketCoverageNote);
        if (display.ticketDetailNote) expected.push(display.ticketDetailNote);
        if (fixture.variant === 'historical-fallbacks') expected.push(locale === 'fr' ? 'Autre temps facturé' : 'Other billed time', locale === 'fr' ? 'Tâche de projet' : 'Project task');
        if (fixture.variant === 'task-identities') expected.push('Same public task name', locale === 'fr' ? 'Tâche de projet' : 'Project task');
        if (fixture.variant === 'historical-v1') expected.push('Public ticket 0', 'Public ticket 1');
        // Pinned literals, so a missing locale key or a dropped note cannot pass.
        if (fixture.variant === 'historical-partial') expected.push(locale === 'fr'
          ? 'Seules les écritures de temps facturé disponibles figurent dans ce détail.'
          : 'Only available billed-time entries are included in this detail.');
        if (fixture.variant === 'historical-none') expected.push(locale === 'fr'
          ? 'Le détail des écritures de temps facturé est indisponible pour cette facture.'
          : 'Billed-time entry detail is unavailable for this invoice.');
        for (const label of expected) {
          expect(compact(flowText), `${fixture.variant}/${locale}: ${label}`).toContain(compact(label));
          expect(compact(authoritative.render.html!), `${fixture.variant}/${locale} full preview: ${label}`).toContain(compact(label));
        }
        const money = formatBoundValue(vm.total, 'currency', vm.currencyCode, effectiveLocale)!;
        expect(compact(flowText)).toContain(compact(money));
        const dates = (vm.timeEntries ?? []).map((entry) => formatBoundValue(entry.date, 'date', vm.currencyCode, effectiveLocale)!);
        for (const date of dates) expect(compact(flowText)).toContain(compact(date));
        expect(text).not.toMatch(/PRIVATE|EDITED/);
        if (fixture.variant === 'historical-none') expect(compact(flowText)).not.toContain('Publicticket');
        expect(flowText).not.toMatch(/PRIVATE|EDITED/);
        expect(JSON.stringify(vm)).toBe(frozen);
        expect(await db('invoice_time_entries').where({ tenant: state.tenant, invoice_id: fixture.invoiceId }).orderBy('invoice_time_entry_id')).toEqual(links);
        if (fixture.variant === 'multi-tax-long') {
          const pages = text.split('\f').filter((page) => page.trim());
          expect(pages.length).toBeGreaterThan(2);
          expect(pages.filter((page) => /DATE|Date/.test(page)).length).toBeGreaterThan(2);
        }
        fs.writeFileSync(`${prefix}-canvas.json`, JSON.stringify({ flat: canvasFlat, nested: canvasNested, display, money, dates, expected, authoritative }, null, 2));
        manifest.push({ variant: fixture.variant, origin: fixture.origin, invoiceId: fixture.invoiceId, invoiceNumber: invoice!.invoice_number, templateId, locale, effectiveLocale, expected, money, dates: [...new Set(dates)], artifacts: prefix });
      }
      expect(await db('invoice_charges').where({ tenant: state.tenant, invoice_id: fixture.invoiceId }).orderBy('item_id')).toEqual(charges);
    }
    fs.writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2));
  } finally { await db.destroy(); }
}, 240000);
