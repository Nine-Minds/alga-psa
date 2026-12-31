import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { jsonReferenceKeys, mapJsonReferences } from '@alga-psa/jobs/lib/migrations/workspaceJsonReferences';

const root = resolve(__dirname, '../../../../..');
/** Columns a transfer maps identities in, under the names the product writes them by. */
const COLUMNS = new Set(['manual_line_metadata', 'template_metadata', 'bundle_presentation', 'work_item_snapshot', 'effective_pricing', 'effectivePricing', 'custom_fields']);
/** Hands the `payload` of a return's event to its writer through helpers of its own. */
const RETURN_TRANSITIONS = /warrantyTransitions\.ts$/;
const WRITES = /recordRmaEvent|quote_activities|QuoteActivity\.create|hour_block_audit|manual_line_metadata|template_metadata|quote_decisions|transitionQuoteStatus\(|effective_pricing|effectivePricing|external_tax_imports|inbound_webhook_payment/;
const IDENTITY = /(?:_ids?|[a-z]Ids?)$/;

/** Identity keys inside the documents one source file writes. */
function identityKeys(path: string): string[] {
  const text = readFileSync(resolve(root, path), 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const keys = new Set<string>();
  const collect = (node: ts.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && IDENTITY.test(node.name.getText())) keys.add(node.name.getText());
    // `next.tax_rate_id = …` inside a function that builds the document.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)
      && IDENTITY.test(node.left.name.text)) keys.add(node.left.name.text);
    ts.forEachChild(node, collect);
  };
  // Documents handed to a helper: which argument of which function is one.
  const helpers = new Map<string, number>();
  const declare = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const index = node.parameters.findIndex(parameter => parameter.name.getText() === 'metadata');
      if (index >= 0) helpers.set(node.name.text, index);
    }
    ts.forEachChild(node, declare);
  };
  declare(source);
  const history = /QuoteActivity\.create|hour_block_audit|quote_activities|quote_decisions|writeAudit|transitionQuoteStatus|recordRmaEvent|external_tax_imports/;
  const visit = (node: ts.Node, inHistory: boolean): void => {
    let inside = inHistory;
    if (ts.isCallExpression(node)) {
      inside ||= history.test(node.expression.getText());
      const index = helpers.get(node.expression.getText());
      if (index !== undefined && node.arguments[index]) collect(node.arguments[index]);
    }
    if (ts.isPropertyAssignment(node)) {
      const name = node.name.getText();
      if (COLUMNS.has(name) || (RETURN_TRANSITIONS.test(path) && name === 'payload') || (inside && ['metadata', 'details', 'selections', 'payload'].includes(name))) collect(node.initializer);
    }
    const builder = ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) ? node.name?.getText() ?? '' : '';
    if (/^(with|build)\w*(Metadata|Activity)$/.test(builder)) collect(node);
    ts.forEachChild(node, child => visit(child, inside));
  };
  visit(source, false);
  return [...keys];
}

/** The documents of marketplace pricing. Its services write them under the names of the columns, or build them apart. */
const MARKETPLACE_SERVICES = /ee\/server\/src\/lib\/integrations\/marketplace\/(?!profitabilityReadService|renewalWindowContracts|workflowOccurrenceContracts)/; // those answer a screen or start a workflow
const MARKETPLACE_DOCUMENT = /^(decision_?payload|impact_?summary|details|provenance|last_?good_?evidence)$/i, MARKETPLACE_BUILDER = /^build\w*(Payload|Details|Provenance|Summary)/;
function marketplaceKeys(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(resolve(root, path), 'utf8'), ts.ScriptTarget.Latest, true), keys = new Set<string>();
  const collect = (node: ts.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && IDENTITY.test(node.name.getText())) keys.add(node.name.getText());
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) && node.initializer && MARKETPLACE_DOCUMENT.test(node.name.getText())) collect(node.initializer);
    if (ts.isFunctionDeclaration(node) && MARKETPLACE_BUILDER.test(node.name?.getText() ?? '')) collect(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...keys];
}

const tracked = execFileSync('git', ['ls-files', ':(glob)packages/*/src/**', 'shared', 'server/src', 'ee/server/src', 'ee/packages'], { cwd: root, encoding: 'utf8', maxBuffer: 64_000_000 })
  .split('\n').filter(path => /\.tsx?$/.test(path) && !/\.d\.ts$|\.test\.|\/tests?\/|__tests__|packages\/jobs\/src\/lib\/migrations/.test(path));
const writers = tracked.filter(path => { try { return WRITES.test(readFileSync(resolve(root, path), 'utf8')); } catch { return false; } });

describe('identities inside billing documents', () => {
  it('knows every key the product writes one under', () => {
    const found = new Map(writers.map(path => [path, identityKeys(path)] as const).filter(([, keys]) => keys.length));
    // The scan itself has to see the shapes it exists for.
    expect([...new Set([...found.values()].flat())]).toEqual(expect.arrayContaining(
      ['tax_rate_id', 'message_id', 'time_entry_ids', 'supersededByQuoteId', 'releasedInvoiceId', 'decision_id', 'claim_id', 'source_invoice_id', 'source_item_id', 'asset_id', 'custody_id', 'vendor_id', 'revisionId', 'catalogPriceId', 'externalInvoiceId']));
    const missing = [...found].flatMap(([path, keys]) => keys.filter(key => !jsonReferenceKeys.has(key)).map(key => `${path}: ${key}`));
    expect(missing).toEqual([]);
  });

  it('knows every key marketplace pricing writes one under', () => {
    const found = new Map(tracked.filter(path => MARKETPLACE_SERVICES.test(path)).map(path => [path, marketplaceKeys(path)] as const));
    expect([...new Set([...found.values()].flat())]).toEqual(expect.arrayContaining(['costEntryId', 'supplierOfferId', 'policyVersionId', 'bindingId', 'invoiceId', 'observationIds']));
    expect([...found].flatMap(([path, keys]) => keys.filter(key => !jsonReferenceKeys.has(key)).map(key => `${path}: ${key}`))).toEqual([]);
  });

  it('keeps an identifier another system issued, and clears what stays behind', () => {
    const id = '8b7e2f0a-3c1d-4e5f-9a6b-7c8d9e0f1a2b';
    let unknown = 0;
    const map = (document: unknown) => mapJsonReferences('details', document, (entity, value) => `${entity}:${value}`, () => { unknown += 1; });
    expect(map({ message_id: id, deliveries: [{ email: 'a@example.invalid', message_id: id, link_id: id }] }))
      .toEqual({ message_id: id, deliveries: [{ email: 'a@example.invalid', message_id: id, link_id: null }] });
    expect(map({ tax_rate_id: id, time_entry_ids: [id], parent_type: 'project', parent_id: id, material_ids: [id], claim_id: id }))
      .toEqual({ tax_rate_id: `tax_rates:${id}`, time_entry_ids: [`time_records:${id}`], parent_type: 'project', parent_id: `projects:${id}`, material_ids: [`project_materials:${id}`], claim_id: null });
    expect(unknown).toBe(0);
    // The history of a return: its papers, the asset, and a serial number that happens to be a UUID.
    expect(map({ asset_id: id, custody_id: id, vendor_id: id, dead_unit_serial_number: id }))
      .toEqual({ asset_id: `assets:${id}`, custody_id: null, vendor_id: `suppliers:${id}`, dead_unit_serial_number: id });
    expect(mapJsonReferences('documents', [id], (entity, value) => `${entity}:${value}`)).toEqual([`documents:${id}`]);
    expect(unknown).toBe(0);
    expect(map({ shipment: id })).toEqual({ shipment: null });
    expect(unknown).toBe(1);
    // A price that was billed names a revision of one of two kinds. The package spells the kind out.
    const located = (document: unknown) => mapJsonReferences('effective_pricing', document, (entity, value) => `${entity}:${value}`, () => { unknown += 1; },
      targets => targets.find(target => target === 'assignment_unit_pricing_revisions'));
    expect(located({ revisionId: id, catalogPriceId: id, version: 2 })).toEqual({ revisionId: `assignment_unit_pricing_revisions:${id}`, catalogPriceId: `service_prices:${id}`, version: 2 });
    expect(map({ revisionId: id })).toEqual({ revisionId: null });
    expect(mapJsonReferences('effective_pricing', { revisionId: `unit_pricing_revisions:${id}` }, (entity, value) => value.replace(`${entity}:`, 'native '))).toEqual({ revisionId: `native ${id}` });
    expect(unknown).toBe(1);
  });

  it('carries what a client change did to the tax areas of a quote', () => {
    const id = '8b7e2f0a-3c1d-4e5f-9a6b-7c8d9e0f1a2b';
    let unknown = 0;
    expect(mapJsonReferences('details', {
      old_client_id: id, new_client_id: null,
      tax_area_changes: { changed: [{ quote_item_id: id, from: 'NY', to: 'CA' }], kept: [{ quote_item_id: id, tax_region: 'TX' }] },
      cleared_locations: [{ quote_item_id: id, location_id: id }],
    }, (entity, value) => `${entity}:${value}`, () => { unknown += 1; })).toEqual({
      old_client_id: `organizations:${id}`, new_client_id: null,
      tax_area_changes: { changed: [{ quote_item_id: `quote_items:${id}`, from: 'NY', to: 'CA' }], kept: [{ quote_item_id: `quote_items:${id}`, tax_region: 'TX' }] },
      cleared_locations: [{ quote_item_id: `quote_items:${id}`, location_id: `locations:${id}` }],
    });
    expect(unknown).toBe(0);
  });

  it('reads the default discounts of a contract template, and keeps what one was for when that is gone', () => {
    const id = '8b7e2f0a-3c1d-4e5f-9a6b-7c8d9e0f1a2b', none = '00000000-0000-0000-0000-000000000000';
    let unknown = 0;
    const map = (document: unknown, found = true) => mapJsonReferences('guidance', document, (entity, value) => found ? `${entity}:${value}` : null, () => { unknown += 1; });
    const discount = (more = {}) => ({ discount_name: 'Welcome', template_discount_key: id, contract_line_id: null, scope_service_id: null, ...more });
    const guidance = { usage_notes: 'Ask for the device count', recommended_services: [{ service_id: id, quantity: 2 }],
      default_discounts: [discount(), discount({ contract_line_id: id }), discount({ scope_service_id: id })] };
    expect(map(guidance)).toEqual({ ...guidance, recommended_services: [{ service_id: `services:${id}`, quantity: 2 }],
      default_discounts: [discount(), discount({ contract_line_id: `contract_template_lines:${id}` }), discount({ scope_service_id: `services:${id}` })] });
    expect(map(guidance, false)).toMatchObject({ recommended_services: [{ service_id: null }],
      default_discounts: [discount(), discount({ contract_line_id: none }), discount({ scope_service_id: none })] });
    expect(unknown).toBe(0);
  });
});

describe('identities inside settings', () => {
  const id = '8b7e2f0a-3c1d-4e5f-9a6b-7c8d9e0f1a2b', gone = '00000000-0000-0000-0000-000000000000';
  const map = (column: string, document: unknown) => mapJsonReferences(column, document, (entity, value) => entity === 'teams' ? null : `${entity}:${value}`);

  it('names the records of a setting, and leaves its words alone', () => {
    expect(map('ticket_display', { defaultFilters: { boardId: id, statusId: 'open', assignedToIds: ['me', id], assignedTeamIds: [id] }, dateTimeFormat: 'yyyy' }))
      .toEqual({ defaultFilters: { boardId: `work_boards:${id}`, statusId: 'open', assignedToIds: ['me', `people:${id}`], assignedTeamIds: [] }, dateTimeFormat: 'yyyy' });
    expect(map('settings', { branding: { logoUrl: `/api/documents/view/${id}?v=2` } })).toEqual({ branding: { logoUrl: `/api/documents/view/files:${id}?v=2` } });
  });

  it('never widens a condition whose record is gone', () => {
    const condition = (path: string, value: unknown) => ({ join: 'and', clauses: [{ path, operator: 'in', value }] });
    expect(map('applies_when', condition('board_id', [id]))).toEqual(condition('board_id', [`work_boards:${id}`]));
    expect(map('applies_when', condition('assigned_team_id', [id]))).toEqual(condition('assigned_team_id', [gone]));
    expect(map('applies_when', condition('title', id))).toEqual(condition('title', id));
    expect(map('organizations', [id])).toEqual([`organizations:${id}`]);
  });

  it('keeps an identity nobody named in a custom field', () => {
    expect(map('properties', { Region: 'North', serial: id, parent_client_id: id })).toEqual({ Region: 'North', serial: id, parent_client_id: `organizations:${id}` });
  });
});
