import { describe, expect, it } from 'vitest';
import { ACCEPTABLE_AREAS, BLOCKING_AREAS, MONEY_AREAS, RECORD_AREAS, RETIRED_AREAS, UNCARRIED_DETAIL_LABELS } from '@alga-psa/jobs/lib/migrations/uncarriedRecords';
import { ACCEPTABLE_EXCLUSIONS, UNCARRIED_DETAILS } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { MAX_UNKNOWN_STATEMENTS, TransferGaps, UNFINISHED_CLOCKS, changedOnArrival, exportRestoreVerdict, hasUnfinishedClock, readStatement, statedId, unreadableFileDetail } from '@alga-psa/jobs/lib/migrations/transferBlockers';

const row = (package_record_id: string, detail = 'x', reason = 'deferred') => ({ package_record_id, reason, detail });
const gapsOf = (...rows: ReturnType<typeof row>[]) => { const gaps = new TransferGaps(); rows.forEach(item => gaps.add(item)); return gaps.list(); };

describe('what a package says it left out', () => {
  it('reads back every statement it writes, by its id', () => {
    for (const entity of [...MONEY_AREAS, 'invoices', 'services']) {
      const note = { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity };
      expect(readStatement(row(statedId(note, 3)))).toEqual(note);
    }
    const note = { code: 'TEXT_SHORTENED', entity: 'tickets', count: 4, fields: 'title,description' };
    expect(readStatement(row(statedId(note, 'shortened-text-12')))).toEqual(note);
    // Two rows may say the same thing; their ids are primary keys.
    expect(statedId(note, 1)).not.toBe(statedId(note, 2));
    expect(Buffer.byteLength(statedId({ ...note, fields: 'x'.repeat(5000) }, 'shortened-text-12'))).toBeLessThanOrEqual(256);
  });

  it('understands exports made before statements had ids', () => {
    expect(readStatement(row('workspace-exclusion-4', `${RETIRED_AREAS.stock.label}: this format does not carry these records, which prevents a complete transfer.`)))
      .toEqual({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'stock' });
    expect(readStatement(row('workspace-exclusion-5', 'invoices holds billing details this format does not carry.'))).toEqual({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'invoices' });
    expect(readStatement(row('missing-parent-9', 'documents.file_package_record_id: a workspace reference was cleared; the record itself travels.')))
      .toEqual({ code: 'REFERENCE_CLEARED', entity: 'documents', fields: 'file_package_record_id' });
    expect(readStatement(row('missing-parent-2', 'invoice_charges: a required parent was excluded or unavailable.'))).toEqual({ code: 'PARENT_UNAVAILABLE', entity: 'invoice_charges' });
  });

  it('names each kind of detail a record type travels without, commas and all', () => {
    for (const [entity, { details }] of Object.entries(UNCARRIED_DETAILS)) {
      const names = Object.keys(details) as Array<keyof typeof UNCARRIED_DETAIL_LABELS>;
      const detail = `${entity}: the records travel without ${names.map(name => UNCARRIED_DETAIL_LABELS[name]).join(', ')}.`;
      expect(readStatement(row(`not-carried:details:${entity}`, detail))).toEqual({ code: 'DETAILS_NOT_CARRIED', entity, fields: names.join(',') });
    }
    for (const area of RECORD_AREAS) expect(readStatement(row(`not-carried:records:${area}`))).toEqual({ code: 'RECORDS_NOT_CARRIED', entity: area });
  });

  it('reads a record area by its id, whatever label the export was written with', () => {
    expect(readStatement(row('not-carried:records:portal_content', 'Client portal visibility groups and notices: these records are not part of this export.')))
      .toEqual({ code: 'RECORDS_NOT_CARRIED', entity: 'portal_content' });
  });

  it('names the billing details a record type travels without, and only names it knows', () => {
    const note = { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'invoices', fields: 'billing_layout,refund_origin' };
    expect(readStatement(row(statedId(note, 7)))).toEqual(note);
    expect(readStatement(row('stated:FINANCIAL_HISTORY_UNSUPPORTED:invoices::billing_layout,my words#1'))).toEqual({ ...note, fields: 'billing_layout' });
    expect(readStatement(row('not-carried:records:document_folders', '12 document folder(s) of records')))
      .toEqual({ code: 'FOLDER_OWNER_UNAVAILABLE', count: 12 });
    expect(gapsOf(row('not-carried:records:document_folders', '12 document folder(s) of records'))).toMatchObject([{ category: 'records' }]);
  });

  // Exports and packages of 2.7 are still read, listed and imported.
  it('reads what an older export left out as money, although this build carries it', () => {
    for (const area of ['materials', 'sales_orders', 'purchasing', 'stock', 'billing_layouts', 'contract_templates', 'marketplace_pricing']) {
      expect(BLOCKING_AREAS).not.toHaveProperty(area);
      expect(gapsOf(row(statedId({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: area }, 1)))).toMatchObject([{ category: 'money', entity: area }]);
    }
    expect(ACCEPTABLE_AREAS).not.toHaveProperty('suppliers');
    expect(gapsOf(row('not-carried:records:suppliers'))).toMatchObject([{ category: 'records', code: 'RECORDS_NOT_CARRIED', entity: 'suppliers' }]);
    expect(ACCEPTABLE_EXCLUSIONS.has('not-carried:records:suppliers')).toBe(true);
    const catalog = { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'services', fields: 'catalog_information' };
    expect(readStatement(row(statedId(catalog, 2)))).toEqual(catalog);
    const template = { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'client_contracts', fields: 'contract_template' };
    expect(readStatement(row(statedId(template, 3)))).toEqual(template);
  });

  it('gives a hand-made statement no meaning of its own', () => {
    for (const id of ['stated:INVENTED:stock::#1', 'stated:FINANCIAL_HISTORY_UNSUPPORTED:__proto__::#1', 'not-carried:records:invoices', 'whatever']) {
      expect(gapsOf(row(id, 'My own words')), id).toEqual([{ category: 'unknown', reason: 'deferred', detail: 'My own words' }]);
    }
    const gaps = new TransferGaps();
    for (let index = 0; index <= MAX_UNKNOWN_STATEMENTS; index++) gaps.add(row(`x${index}`, `statement ${index}`));
    expect(gaps.tooMany).toBe(true);
  });

  it('lists all of it, money first, files by name, and nothing every export leaves out', () => {
    const files = Array.from({ length: 150 }, (_, index) => row(`unreadable-file:${index}`, unreadableFileDetail(`photo ${index}.png`), 'attachment_unreadable'));
    const gaps = gapsOf(row('credential-vault-excluded', 'x', 'secret'), row('managed-roles-excluded', '1 role(s)'), row('not-carried:records:tags'), ...files,
      row('commercial-catalog-excluded', 'x', 'commercial'), row(statedId({ code: 'REFERENCE_CLEARED', entity: 'invoice_charges', fields: 'service_package_record_id' }, 1)));
    expect(gaps.map(gap => [gap.category, gap.code])).toEqual([['money', 'PRODUCT_CATALOG'], ['money', 'REFERENCE_CLEARED'], ['files', 'FILE_UNREADABLE'], ['records', 'RECORDS_NOT_CARRIED']]);
    expect(gaps[2]).toMatchObject({ occurrences: 150 });
    expect(gaps[2].names).toHaveLength(150);
  });

  it('tells an export what can be made of it', () => {
    const expected = { reason: 'secret', detail: 'x', code: 'CREDENTIALS' }, rowCounts = { tickets: 3 };
    expect(exportRestoreVerdict({ formats: ['csv'], exclusions: [expected], rowCounts }).verdict).toBe('none');
    expect(exportRestoreVerdict({ formats: ['amp'], exclusions: [expected], rowCounts })).toEqual({ verdict: 'full', reasons: [] });
    expect(exportRestoreVerdict({ formats: ['amp', 'csv'], rowCounts, exclusions: [expected, { reason: 'deferred', detail: 'x', code: 'RECORDS_NOT_CARRIED', entity: 'tags' },
      { reason: 'deferred', detail: 'x', code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'materials' }] })).toMatchObject({ verdict: 'partial', reasons: [{ category: 'money' }, { category: 'records' }] });
    // Nothing is missing from the package, but the calendar does not come back as it was.
    expect(exportRestoreVerdict({ formats: ['amp'], exclusions: [expected], rowCounts: { tickets: 3, calendar_entries: 2, meetings: 0 } }))
      .toMatchObject({ verdict: 'partial', reasons: [{ category: 'changed', code: 'ARRIVES_UNSCHEDULED', entity: 'calendar_entries', count: 2 }] });
  });

  it('takes neither a PDF made for the export nor a missing one for lost data', () => {
    const rows = [row('invoice-pdfs-rendered', '3 invoices'), row('invoice-pdf-missing:a', 'No PDF', 'attachment_unreadable')];
    expect(rows.map(readStatement)).toEqual([{ code: 'INVOICE_PDFS_RENDERED' }, { code: 'INVOICE_PDF_MISSING' }]);
    expect(gapsOf(...rows)).toEqual([]);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts: { invoices: 4, 'invoices.pdf_missing': 1 }, exclusions: rows.map(item => ({ reason: item.reason, detail: item.detail, ...readStatement(item) })) }).verdict).toBe('full');
  });

  it('does not let a package say what an import changes', () => {
    expect(gapsOf(row('stated:ARRIVES_OFF:time_rules:4:#1', 'My own words'))).toEqual([{ category: 'unknown', reason: 'deferred', detail: 'My own words' }]);
  });

  it('says how many tickets arrive with their clock paused, and counts no other', () => {
    expect(hasUnfinishedClock({ policy_package_record_id: 'service_policies:a', sla_resolution_at: null })).toBe(true);
    expect(hasUnfinishedClock({ policy_package_record_id: 'service_policies:a', sla_resolution_at: '2026-11-03T10:00:00.000Z' })).toBe(false);
    // No policy, or a package from before 2.10.
    for (const ticket of [{ policy_package_record_id: null }, { title: 'Printer' }]) expect(hasUnfinishedClock(ticket)).toBe(false);
    expect(changedOnArrival({ tickets: 40, [UNFINISHED_CLOCKS]: 3 })).toEqual([{ category: 'changed', reason: 'deferred', detail: 'tickets: ARRIVES_PAUSED', code: 'ARRIVES_PAUSED', entity: 'tickets', count: 3 }]);
    expect(changedOnArrival({ tickets: 40, [UNFINISHED_CLOCKS]: 0 })).toEqual([]);
  });

  it('still reads what an older export left out of the records and areas this build carries', () => {
    for (const area of ['tags', 'custom_fields', 'marketplace_renewals']) expect(readStatement(row(`not-carried:records:${area}`))).toEqual({ code: 'RECORDS_NOT_CARRIED', entity: area });
    for (const entity of ['people', 'work_boards', 'projects', 'locations']) expect(ACCEPTABLE_EXCLUSIONS.has(`not-carried:details:${entity}`), entity).toBe(true);
    expect(readStatement(row('not-carried:details:tickets', `tickets: the records travel without ${UNCARRIED_DETAIL_LABELS.due_date}.`))).toEqual({ code: 'DETAILS_NOT_CARRIED', entity: 'tickets', fields: 'due_date' });
  });
});
