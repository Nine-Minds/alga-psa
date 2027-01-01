import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_ALLOWLISTED_TABLES, AMP_LIMITS, AMP_218_COLUMNS, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';

let storage: LocalStorageProvider, db: Knex, directory: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async (tenant: string) => ({ knex: db, tenant }),
}));

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import Quote from '@alga-psa/billing/models/quote';
import { captureQuoteDecisionSnapshot, loadQuoteDecisionSnapshot } from '@alga-psa/billing/services/quoteDecisionSnapshots';
import { loadPublicQuoteContent } from '@alga-psa/billing/services/publicQuoteView';
import { PDFGenerationService } from '@alga-psa/billing/services/pdfGenerationService';
import { getStandardQuoteTemplateAstByCode, STANDARD_QUOTE_DEFAULT_CODE } from '@alga-psa/billing/lib/quote-template-ast/standardTemplates';
import { hashQuoteDecisionSnapshot } from '@alga-psa/billing/lib/quoteDecisionSnapshotIntegrity';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

beforeAll(async () => {
  db = openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-quote-snapshot-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpXqgAAAABJRU5ErkJggg==', 'base64');
const names = ['user', 'client', 'contact', 'location', 'serviceType', 'service', 'layout', 'builtIn',
  'accepted', 'rejected', 'unsigned', 'item', 'discount', 'otherItem', 'logo', 'logoDocument', 'picture'] as const;
type Ids = Record<typeof names[number], string>;

/**
 * A tenant with a quote accepted on its own layout, one rejected on a built-in layout and one decided before
 * snapshots existed. The signed content is captured by the product's own writer.
 */
async function seed(): Promise<{ tenant: string; id: Ids }> {
  const tenant = randomUUID();
  const id = Object.fromEntries(names.map(name => [name, randomUUID()])) as Ids;
  const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  await db('tenants').insert({ tenant, client_name: 'Signing MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await insert('users', { user_id: id.user, username: id.user, email: `${id.user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  await insert('clients', { client_id: id.client, client_name: 'Customer', default_currency_code: 'USD' });
  await insert('contacts', { contact_name_id: id.contact, client_id: id.client, full_name: 'Casey Buyer', email: 'casey@example.invalid' });
  await insert('client_locations', { location_id: id.location, client_id: id.client, location_name: 'Office', address_line1: '1 Main St', city: 'Boston', country_code: 'US', country_name: 'United States' });
  await insert('service_types', { id: id.serviceType, name: 'Support' });
  await insert('service_catalog', { service_id: id.service, service_name: 'Support hour', custom_service_type_id: id.serviceType, billing_method: 'hourly', unit_code: 'hour' });

  for (const [file, document] of [[id.logo, id.logoDocument], [id.picture, null]] as const) {
    const path = `${tenant}/${file}.png`;
    await storage.upload(PNG, path, { mime_type: 'image/png' });
    await insert('external_files', { file_id: file, file_name: `${file}.png`, original_name: 'mark.png', mime_type: 'image/png', file_size: PNG.length, storage_path: path, uploaded_by_id: id.user });
    if (document) {
      await insert('documents', { document_id: document, document_name: 'Logo', user_id: id.user, created_by: id.user, file_id: file, mime_type: 'image/png' });
      await insert('document_associations', { association_id: randomUUID(), document_id: document, entity_type: 'client', entity_id: id.client, is_entity_logo: true });
    }
  }
  await insert('tenant_settings', { settings: { branding: { logoUrl: `/api/documents/view/${id.logo}` } } });

  const layout = getStandardQuoteTemplateAstByCode(STANDARD_QUOTE_DEFAULT_CODE)!;
  (layout.layout as unknown as { children: unknown[] }).children.unshift({ id: 'seal', type: 'image', src: { type: 'literal', value: `/api/documents/view/${id.picture}` } });
  await insert('quote_document_templates', { template_id: id.layout, name: 'Signed layout', version: 1, templateAst: JSON.stringify(layout) });
  id.builtIn = (await db('standard_quote_document_templates').where({ standard_quote_document_template_code: STANDARD_QUOTE_DEFAULT_CODE }).first('template_id')).template_id;

  for (const [quoteId, number, status, template] of [[id.accepted, 'Q-1', 'accepted', id.layout], [id.rejected, 'Q-2', 'rejected', id.builtIn], [id.unsigned, 'Q-3', 'accepted', null]] as const) {
    await insert('quotes', { quote_id: quoteId, quote_number: number, title: 'Support', client_id: id.client, contact_id: id.contact, currency_code: 'USD', subtotal: 9000, total_amount: 9000, status, template_id: template,
      terms_and_conditions_block: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Net 15', styles: {} }] }, { type: 'image', props: { url: `/api/documents/view/${id.picture}` } }]) });
  }
  const line = (quote_item_id: string, quote_id: string, extra: Record<string, unknown>) => insert('quote_items', { quote_item_id, quote_id, description: 'Support', quantity: 1, unit_price: 10000, total_price: 10000, net_amount: 10000, ...extra });
  await line(id.item, id.accepted, { service_id: id.service, service_name: 'Support hour', location_id: id.location, image_file_id: id.picture });
  await line(id.discount, id.accepted, { description: 'Goodwill', unit_price: -1000, total_price: -1000, net_amount: -1000, is_discount: true, discount_type: 'fixed', applies_to_item_id: id.item, applies_to_service_id: id.service, display_order: 1 });
  await line(id.otherItem, id.rejected, { service_id: id.service, location_id: id.location });

  for (const [quoteId, decision] of [[id.accepted, 'accepted'], [id.rejected, 'rejected'], [id.unsigned, 'accepted']] as const) {
    await db.transaction(async trx => {
      const snapshot = quoteId === id.unsigned ? {} : await captureQuoteDecisionSnapshot(trx, tenant, (await Quote.getById(trx, tenant, quoteId))!,
        decision === 'accepted' ? { signerName: 'Casey Buyer', signerEmail: 'casey@example.invalid', acceptedAt: '2026-09-02T10:00:00Z', method: 'email_link', signerContactId: id.contact } : null,
        { version: '1', text: 'I agree', hash: 'agreement-hash' });
      await trx('quote_decisions').insert({ tenant, decision_id: randomUUID(), quote_id: quoteId, decision, method: 'email_link', contact_id: id.contact, signer_name: 'Casey Buyer',
        comment: decision === 'rejected' ? 'Too expensive' : null, decided_at: '2026-09-02T10:00:00Z', ...snapshot });
    });
  }
  return { tenant, id };
}

async function exportPackage(tenant: string) {
  const path = join(directory, `${randomUUID()}.amp`), notes: WorkspaceExclusionNote[] = [];
  const service = new AmpExportService(db, tenant);
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
  });
  const reader = new AmpSqliteReader(path);
  try {
    const blocking = notes.filter(note => !['RECORDS_NOT_CARRIED', 'DETAILS_NOT_CARRIED'].includes(note.code)).map(note => `${note.code}:${note.entity}:${note.fields}`);
    return { path, blocking, decisions: reader.allRows('quote_decisions'), version: reader.manifestRows()[0]!.format_version };
  } finally { reader.close(); }
}

async function transfer(path: string) {
  const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
  const preflight = await preflightWorkspaceTransfer(db, path, target);
  expect(preflight).toMatchObject({ state: 'ready', issues: [] });
  const digest = preflight.package.sha256;
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
  try {
    await installer.dispatch(target, migrationJobId, digest, async data => {
      const id = randomUUID();
      await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
      return id;
    });
  } finally { vi.unstubAllEnvs(); }
  const own = (table: string) => db(table).where({ tenant: target });
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { target, own, activate: () => installer.activate(target, migrationJobId, digest) };
}

/** The same package with its decisions changed, as somebody holding the file could write it. */
async function rewrite(path: string, change: (row: Record<string, unknown>) => void, formatVersion?: string): Promise<string> {
  const rewritten = join(directory, `${randomUUID()}.amp`), reader = new AmpSqliteReader(path);
  try {
    const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of AMP_ALLOWLISTED_TABLES) if (table !== 'amp_manifest') rows[table] = reader.allRows(table as AmpTable);
    rows.quote_decisions.forEach(change);
    const files = await Promise.all(reader.attachmentDigests().map(async sha256 => {
      const filePath = join(directory, sha256);
      await copyFile(reader.attachmentPath(sha256)!, filePath);
      return { sha256, size: reader.attachmentSize(sha256)!, filePath };
    }));
    new AmpPackageBuilder(rewritten).write({ ...manifest, format_version: formatVersion ?? manifest.format_version } as never, rows, files);
    return rewritten;
  } finally { reader.close(); }
}

const decisionOf = (tenant: string, quoteId: string) => db('quote_decisions').where({ tenant, quote_id: quoteId }).first();
const content = async (tenant: string, quoteId: string) => {
  const loaded = await loadQuoteDecisionSnapshot(db, tenant, quoteId);
  if (loaded.kind !== 'snapshot') throw new Error('No snapshot');
  return loaded.content;
};
/** The signed copy as the PDF renderer lays it out, with its pictures embedded. */
async function signedHtml(tenant: string, quoteId: string): Promise<string> {
  const service = new PDFGenerationService(tenant) as unknown as { getQuoteHtml(options: { quoteId: string; userId: string }): Promise<{ htmlContent: string }> };
  return (await service.getQuoteHtml({ quoteId, userId: randomUUID() })).htmlContent;
}

/** Every record of the source that the signed content names, with the identity it has at the destination. */
async function identities(tenant: string, target: string, id: Ids): Promise<Array<[string, string]>> {
  const one = async (table: string, column: string, where: Record<string, unknown>) => (await db(table).where({ tenant: target, ...where }).first(column))[column] as string;
  const quote = await one('quotes', 'quote_id', { quote_number: 'Q-1' });
  const logo = await one('documents', 'file_id', { document_name: 'Logo' });
  const item = await db('quote_items').where({ tenant: target, quote_id: quote, is_discount: false }).first();
  return [
    [id.accepted, quote],
    [id.rejected, await one('quotes', 'quote_id', { quote_number: 'Q-2' })],
    [id.client, await one('clients', 'client_id', {})],
    [id.contact, await one('contacts', 'contact_name_id', {})],
    [id.location, await one('client_locations', 'location_id', {})],
    [id.service, await one('service_catalog', 'service_id', {})],
    [id.item, item.quote_item_id],
    [id.discount, await one('quote_items', 'quote_item_id', { quote_id: quote, is_discount: true })],
    [id.otherItem, await one('quote_items', 'quote_item_id', { description: 'Support', quote_id: await one('quotes', 'quote_id', { quote_number: 'Q-2' }) })],
    [id.layout, await one('quote_document_templates', 'template_id', { name: 'Signed layout' })],
    [id.logo, logo],
    [id.picture, item.image_file_id],
  ];
}

describe('signed quote content in a workspace transfer', () => {
  it('arrives as signed, verified by the product loader, naming only destination records', async () => {
    const { tenant: source, id } = await seed();
    const before = { accepted: await content(source, id.accepted), rejected: await content(source, id.rejected) };
    const html = await signedHtml(source, id.accepted);
    // The content really names records, the layout and files, so the comparison below means something.
    const signed = JSON.stringify(before.accepted);
    for (const key of ['accepted', 'client', 'contact', 'location', 'service', 'item', 'layout', 'logo', 'picture'] as const) expect(signed, key).toContain(id[key]);
    expect(before.rejected.pdf.templateId).toBe(id.builtIn);
    expect(html).toContain('data:image/png;base64,');

    const exported = await exportPackage(source);
    expect(exported.blocking).toEqual([]);
    expect(exported.version).toBe('2.18.0');
    // The package holds the content and hash made at signing.
    const acceptedRow = exported.decisions.find(row => String(row.quote_package_record_id).endsWith(id.accepted))!;
    expect(JSON.parse(String(acceptedRow.snapshot_content))).toEqual(before.accepted);
    expect(acceptedRow.snapshot_hash).toBe((await decisionOf(source, id.accepted)).snapshot_hash);

    const { target, own, activate } = await transfer(exported.path);
    const mapped = await identities(source, target, id);
    const quote = new Map(mapped);
    const restored = async (value: unknown) => mapped.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(value));
    for (const [key, quoteId] of [['accepted', id.accepted], ['rejected', id.rejected]] as const) {
      const here = quote.get(quoteId)!;
      const loaded = await content(target, here);
      const expected = JSON.parse(await restored(before[key]));
      // A built-in layout has another id in each installation; here both tenants share one.
      expect(loaded, key).toEqual(expected);
      const row = await decisionOf(target, here);
      expect(row.snapshot_version).toBe(1);
      expect(row.snapshot_id).toBe((await decisionOf(source, quoteId)).snapshot_id);
      expect(row.snapshot_hash).toBe(hashQuoteDecisionSnapshot(expected));
      expect(row.snapshot_hash).not.toBe((await decisionOf(source, quoteId)).snapshot_hash);
      for (const [from] of mapped) expect(JSON.stringify(loaded), from).not.toContain(from);
      expect((await loadPublicQuoteContent(db, target, here))).toMatchObject({ decisionContent: 'snapshot', view: expected.view, snapshotImages: expected.images });
    }
    expect((await loadQuoteDecisionSnapshot(db, target, quote.get(id.rejected)!))).toMatchObject({ rejectionReason: 'Too expensive' });
    // Text, amounts, pictures, agreement, signer and layout render as they did.
    expect(await signedHtml(target, quote.get(id.accepted)!)).toBe(html);

    const unsigned = await own('quote_decisions').where({ quote_id: (await own('quotes').where({ quote_number: 'Q-3' }).first()).quote_id }).first();
    expect(unsigned).toMatchObject({ snapshot_id: null, snapshot_version: null, snapshot_content: null, snapshot_hash: null });

    // Activation compares the restored content again.
    const row = await decisionOf(target, quote.get(id.accepted)!);
    const altered = { ...row.snapshot_content, agreement: { ...row.snapshot_content.agreement, text: 'Changed' } };
    await own('quote_decisions').where({ decision_id: row.decision_id }).update({ snapshot_content: JSON.stringify(altered), snapshot_hash: hashQuoteDecisionSnapshot(altered) });
    await expect(activate()).rejects.toThrow('quote_decisions.snapshot_content');
    await own('quote_decisions').where({ decision_id: row.decision_id }).update({ snapshot_content: JSON.stringify(row.snapshot_content), snapshot_hash: row.snapshot_hash });
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('keeps the identity of a record that was deleted after signing', async () => {
    const { tenant: source, id } = await seed();
    await db('external_files').where({ tenant: source, file_id: id.picture }).update({ is_deleted: true });
    // Nothing live names the picture any more; only the signed copy does.
    await db('quote_items').where({ tenant: source, quote_item_id: id.item }).update({ image_file_id: null });
    await db('quotes').where({ tenant: source }).update({ terms_and_conditions_block: null });
    await db('quote_document_templates').where({ tenant: source }).update({ templateAst: JSON.stringify(getStandardQuoteTemplateAstByCode(STANDARD_QUOTE_DEFAULT_CODE)) });

    const exported = await exportPackage(source);
    expect(exported.blocking).toEqual([]);
    const { own } = await transfer(exported.path);
    const here = (await own('quotes').where({ quote_number: 'Q-1' }).first()).quote_id;
    const loaded = await content((await own('quotes').first()).tenant, here);
    expect(loaded.pdf.templateAst.layout).toMatchObject({ children: expect.arrayContaining([expect.objectContaining({ id: 'seal', src: { type: 'literal', value: `/api/documents/view/${id.picture}` } })]) });
    expect(loaded.pdf.viewModel.quote_id).toBe(here);
  }, 240_000);

  it('refuses to export content that is damaged, too large, or names a record left out', async () => {
    const { tenant: source, id } = await seed();
    const original = await decisionOf(source, id.accepted);
    const put = (snapshot_content: unknown, snapshot_hash: string) => db('quote_decisions').where({ tenant: source, decision_id: original.decision_id })
      .update({ snapshot_content: JSON.stringify(snapshot_content), snapshot_hash });
    const oversized = { ...original.snapshot_content, images: { 'item-0': `data:image/png;base64,${'A'.repeat(AMP_LIMITS.contentBytes)}` } };
    for (const [name, value, hash] of [
      ['damaged', { ...original.snapshot_content, agreement: { version: '1', text: 'I never agreed', hash: 'agreement-hash' } }, original.snapshot_hash],
      ['oversized', oversized, hashQuoteDecisionSnapshot(oversized)],
    ] as const) {
      await put(value, hash);
      const exported = await exportPackage(source);
      expect(exported.blocking, name).toEqual(['FINANCIAL_HISTORY_UNSUPPORTED:quote_decisions:signed_content']);
      // All four fields leave together; the other decisions keep theirs.
      const rows = exported.decisions.map(row => [row.snapshot_id, row.snapshot_version, row.snapshot_content, row.snapshot_hash].filter(field => field != null).length);
      expect(rows.sort(), name).toEqual([0, 0, 4]);
      expect((await preflightWorkspaceTransfer(db, exported.path, randomUUID())).issues.map(issue => issue.code), name).toEqual(['TRANSFER_EXCLUSIONS']);
    }
    await put(original.snapshot_content, original.snapshot_hash);

    // Filed with a billing plan, the logo is withheld from the export although it still exists.
    await db('document_associations').insert({ tenant: source, association_id: randomUUID(), document_id: id.logoDocument, entity_type: 'billing_plan', entity_id: randomUUID() });
    expect((await exportPackage(source)).blocking).toContain('FINANCIAL_HISTORY_UNSUPPORTED:quote_decisions:record_links');
  }, 240_000);

  it('refuses a package whose signed content was altered or cut before any workspace exists', async () => {
    const { tenant: source, id } = await seed();
    const { path } = await exportPackage(source);
    const changes: Array<[string, (row: Record<string, unknown>) => void]> = [
      ['altered', row => { if (row.snapshot_content) row.snapshot_content = String(row.snapshot_content).replaceAll('Casey Buyer', 'Someone Else'); }],
      ['renamed record', row => { if (row.snapshot_content) row.snapshot_content = String(row.snapshot_content).replaceAll(id.client, randomUUID()); }],
      ['partial', row => { row.snapshot_hash = null; }],
      ['unknown version', row => { if (row.snapshot_content) row.snapshot_version = 2; }],
    ];
    for (const [name, change] of changes) {
      const altered = await rewrite(path, change), target = randomUUID();
      const preflight = await preflightWorkspaceTransfer(db, altered, target);
      expect(preflight.issues.map(issue => issue.code), name).toEqual(['TRANSFER_SNAPSHOT_INVALID']);
      await expect(new AmpWorkspaceImportService(db).importPackage({ packagePath: altered, targetTenant: target, name: 'Refused', email: 'admin@example.invalid', transfer: true, expectedDigest: preflight.package.sha256 }))
        .rejects.toThrow('TRANSFER_SNAPSHOT_INVALID');
      expect(await db('tenants').where({ tenant: target }).first(), name).toBeUndefined();
    }
  }, 240_000);

  it('still imports a package from before 2.18, without signed content', async () => {
    const { tenant: source } = await seed();
    const { path } = await exportPackage(source);
    const older = await rewrite(path, row => { for (const column of AMP_218_COLUMNS.quote_decisions) delete row[column]; }, '2.13.0');
    const { own, activate } = await transfer(older);
    expect((await own('quote_decisions')).map(row => [row.snapshot_id, row.snapshot_version, row.snapshot_content, row.snapshot_hash])).toEqual(Array(3).fill([null, null, null, null]));
    expect((await activate()).state).toBe('activated');
  }, 240_000);
});
