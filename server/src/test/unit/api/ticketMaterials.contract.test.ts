import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readControllerSource(): string {
  const filePath = path.resolve(__dirname, '../../../lib/api/controllers/ApiTicketController.ts');
  return fs.readFileSync(filePath, 'utf8');
}

describe('Ticket materials controller contract', () => {
  it('authenticates reads and writes through the shared controller flow', () => {
    const source = readControllerSource();

    expect(source).toContain('getMaterials()');
    expect(source).toContain('addMaterial()');
    expect(source).toContain('const apiRequest = await this.authenticate(req);');
    expect(source).toContain("await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');");
    expect(source).toContain("await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');");
  });

  it('T034: validates POST bodies with createTicketMaterialSchema before calling the service', () => {
    const source = readControllerSource();

    expect(source).toContain('const validatedData = await this.validateData(apiRequest, createTicketMaterialSchema);');
    expect(source).toContain('const material = await this.ticketService.addTicketMaterial(ticketId, validatedData, apiRequest.context, async (trx)');
  });

  it('S6: the controller hands the validated body (incl. billing_mode/contract_id/asset_ownership) to the service unchanged', () => {
    const source = readControllerSource();
    const addMaterial = source.slice(source.indexOf('  addMaterial() {'), source.indexOf('  addComment() {'));
    // No field picking between validateData and the service: new fields cannot be dropped here.
    expect(addMaterial).not.toMatch(/billing_mode|contract_id|asset_ownership/);
    expect(addMaterial).toContain('addTicketMaterial(ticketId, validatedData');
  });

  it('S6: POST runs under the API-key user so the post-commit delivered-asset creation (createAsset server action) has a caller', () => {
    const source = readControllerSource();
    const addMaterial = source.slice(source.indexOf('  addMaterial() {'), source.indexOf('  addComment() {'));
    expect(addMaterial).toContain('return await this.runWithApiKeyContext(apiRequest, async () => {');
    expect(addMaterial).not.toContain('runWithTenant(');
  });
});
