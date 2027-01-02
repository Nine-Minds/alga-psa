import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const servicePath = resolve(__dirname, '../../../lib/api/services/TicketService.ts');
const source = readFileSync(servicePath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('ticket service documents and materials tenant-scoped query contract', () => {
  it('uses structural tenant scoping for document and material helper roots', () => {
    const uploadSection = sectionBetween('async uploadTicketDocument', '  async downloadTicketDocument');
    const downloadSection = sectionBetween('async downloadTicketDocument', '  async deleteTicketDocument');
    const deleteSection = sectionBetween('async deleteTicketDocument', '  async getTicketMaterials');
    const materialsSection = sectionBetween('async getTicketMaterials', '  async addTicketMaterial');
    const addMaterialSection = sectionBetween('async addTicketMaterial', '  private async getDocumentById');
    const getDocumentSection = sectionBetween('private async getDocumentById', '  private async getTicketMaterialById');
    const getMaterialSection = sectionBetween('private async getTicketMaterialById', '  private assertValidTicketId');
    // The type lookup and folder lookup moved onto the shared upload core (documents/attachDocument.ts, entityAdapters.ts).
    const documentTypeSection = readFileSync(resolve(__dirname, '../../../lib/api/services/documents/attachDocument.ts'), 'utf8');
    const folderSource = readFileSync(resolve(__dirname, '../../../lib/api/services/documents/entityAdapters.ts'), 'utf8');

    expect(uploadSection).toMatch(/authorizeTarget:.*this.authorizeLockedTicket\(trx, context, ticketId, 'update'\)/);
    expect(folderSource).toContain(".table('document_folders')");
    expect(uploadSection).not.toContain('.where({ ticket_id: ticketId, tenant: context.tenant })');
    expect(uploadSection).not.toMatch(/tenant:\s*context\.tenant,\s*entity_id:\s*ticketId,\s*entity_type:\s*'ticket',\s*folder_path:\s*'\/Tickets\/Attachments'/s);

    expect(downloadSection).toContain("tenantScopedTable(knex, 'documents as d', context.tenant)");
    expect(downloadSection).not.toContain("'d.tenant': context.tenant");

    expect(deleteSection).toContain("tenantScopedTable(knex, 'documents as d', context.tenant)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'document_associations', context.tenant)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'documents', context.tenant)");
    expect(deleteSection).not.toContain("'d.tenant': context.tenant");
    expect(deleteSection).not.toContain('.where({ association_id: doc.association_id, tenant: context.tenant })');
    expect(deleteSection).not.toContain('.where({ document_id: documentId, tenant: context.tenant })');

    // Reads delegate to the core listMaterials (tenant-scoped via tenantDb there), the same path the UI uses.
    expect(materialsSection).toContain("listMaterials(knex, context.tenant, 'ticket', ticketId)");
    expect(materialsSection).not.toContain("'tm.tenant': context.tenant");

    // addTicketMaterial delegates to the canonical materials service (F048);
    // tenant scoping is asserted on that root below.
    expect(addMaterialSection).toContain('addMaterial(');
    // The caller's record authorization runs in the transaction that inserts the material.
    expect(addMaterialSection).toMatch(/withTransaction\(knex, async \(trx\) => \{\s*await authorize\(trx\);\s*return add\(trx\);/);
    expect(addMaterialSection).toContain('context.tenant');
    expect(addMaterialSection).not.toContain('.where({ ticket_id: ticketId, tenant: context.tenant })');
    expect(addMaterialSection).not.toMatch(/\.where\(\{\s*tenant:\s*context\.tenant,\s*service_id:\s*data\.service_id/s);

    const materialsLibSource = readFileSync(
      resolve(__dirname, '../../../../../packages/inventory/src/lib/materials.ts'),
      'utf8',
    );
    expect(materialsLibSource).toContain('.where({ tenant, [cfg.parentPk]: input.parent_id })');
    expect(materialsLibSource).toMatch(/\.where\(\{\s*tenant,\s*service_id:\s*input\.service_id,\s*item_kind:\s*'product'\s*\}\)/);

    expect(getDocumentSection).toContain("tenantScopedTable(knex, 'documents as d', context.tenant)");
    expect(getDocumentSection).not.toContain("'d.tenant': context.tenant");

    expect(getMaterialSection).toContain('this.getTicketMaterials(ticketId, context)');
    expect(getMaterialSection).not.toContain("'tm.tenant': context.tenant");

    // Catalog cost stays out of the REST shape (GET and, via the reload, POST).
    expect(materialsSection).toContain('catalog_unit_cost: _cost');
    expect(materialsSection).toContain('catalog_cost_currency: _costCurrency');
    expect(materialsSection).toContain('LEVERAGE: pattern rest-material-cost-strip');
    expect(getMaterialSection).not.toContain('catalog_unit_cost');
    expect(addMaterialSection).toContain('this.getTicketMaterialById(');

    // S6: the billing fields are forwarded to the core, which owns validation.
    expect(addMaterialSection).toContain('billing_mode: data.billing_mode');
    expect(addMaterialSection).toContain('contract_id: data.contract_id ?? null');
    expect(addMaterialSection).toContain('asset_ownership: data.asset_ownership ?? null');
    expect(materialsLibSource).toContain('as asset_ownership');
    expect(materialsLibSource).toContain("sm.movement_type = 'consume'");

    expect(documentTypeSection).toContain("db.table('document_types')");
    expect(documentTypeSection).not.toContain('.where({ tenant, type_name: mimeType })');
    expect(documentTypeSection).not.toContain('.where({ tenant, type_name: generalType })');
  });
});
