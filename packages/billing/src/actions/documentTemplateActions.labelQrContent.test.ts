import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LabelClass, LabelHideableField, TemplateAst } from '@alga-psa/types';

const saveCustomDocumentTemplate = vi.fn();
const renderTemplateAstHtmlDocument = vi.fn();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(),
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('../lib/document-templates/storage', () => ({
  deleteCustomDocumentTemplate: vi.fn(),
  getCustomDocumentTemplate: vi.fn(),
  listDocumentTemplates: vi.fn(),
  saveCustomDocumentTemplate: (...args: any[]) => saveCustomDocumentTemplate(...args),
  setDefaultAssignment: vi.fn(),
}));

vi.mock('../lib/adapters/tenantPartyAdapter', () => ({
  fetchTenantParty: vi.fn(async () => null),
}));

vi.mock('../lib/invoice-template-ast/server-render', () => ({
  renderTemplateAstHtmlDocument: (...args: any[]) => renderTemplateAstHtmlDocument(...args),
}));

vi.mock('../services/pdfGenerationService', () => ({
  createPDFGenerationService: () => ({ resolveRenderCountry: vi.fn(async () => 'US') }),
}));

// The real evaluator and the real standard templates: the designer must refuse exactly what the
// print path refuses, so the rule is exercised through the same bindings a tenant clone carries.
const importActions = () => import('./documentTemplateActions');

type QrValue = { type: 'binding'; bindingId: string } | { type: 'literal'; value: string };

async function templateWithQr(
  standardCode: string,
  labelClass: LabelClass,
  value: QrValue,
  hiddenFields?: LabelHideableField[],
): Promise<TemplateAst> {
  const { getStandardLabelTemplateAstByCode } = await import('../lib/label-template-ast/standardTemplates');
  const ast = getStandardLabelTemplateAstByCode(standardCode)!;
  const qr = findQr(ast.layout);
  expect(qr).not.toBeNull();
  qr!.value = value;
  ast.metadata = {
    ...ast.metadata,
    labelClass,
    ...(hiddenFields ? { labelSettings: { hiddenFields } } : {}),
  } as TemplateAst['metadata'];
  return ast;
}

function findQr(node: any): any | null {
  if (node?.type === 'barcode' && node.symbology === 'qr') return node;
  for (const child of node?.children ?? []) {
    const found = findQr(child);
    if (found) return found;
  }
  return null;
}

const save = async (templateAst: TemplateAst) => {
  const { saveDocumentTemplate } = await importActions();
  return saveDocumentTemplate('work-tag', { name: 'Clone', templateAst });
};

const preview = async (templateAst: TemplateAst) => {
  const { runAuthoritativeTemplatePreview } = await importActions();
  return runAuthoritativeTemplatePreview('work-tag', templateAst);
};

describe('label QR content rule in the designer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveCustomDocumentTemplate.mockImplementation(async (_knex, _tenant, _type, input: any) => input);
    renderTemplateAstHtmlDocument.mockResolvedValue('<html></html>');
  });

  it('saves a QR that carries the record link', async () => {
    const ast = await templateWithQr('standard-asset-label', 'asset-identity', { type: 'binding', bindingId: 'recordUrl' });
    expect(await save(ast)).toMatchObject({ success: true });
    expect(saveCustomDocumentTemplate).toHaveBeenCalledTimes(1);
  });

  it('refuses to save a QR that carries anything else, naming the node', async () => {
    const ast = await templateWithQr('standard-asset-label', 'asset-identity', { type: 'binding', bindingId: 'clientName' });
    const result = await save(ast);

    expect(result).toMatchObject({
      messageKey: 'msp/billing:errors.documentTemplate.labelQrContent',
      messageParams: { node: findQr(ast.layout).id },
    });
    expect((result as any).actionError).toMatch(/may only encode the record link;/);
    // Nothing is written: the template the warehouse would fail on never reaches the tenant's list.
    expect(saveCustomDocumentTemplate).not.toHaveBeenCalled();
  });

  it("saves a product label QR that carries the product's SKU", async () => {
    const ast = await templateWithQr('standard-product-label-qr', 'product-identity', { type: 'binding', bindingId: 'productSku' });
    expect(await save(ast)).toMatchObject({ success: true });
  });

  it('refuses a literal on a product label and says the SKU is the only relaxation', async () => {
    const ast = await templateWithQr('standard-product-label-qr', 'product-identity', { type: 'literal', value: 'secret' });
    const result = await save(ast);

    expect(result).toMatchObject({ messageKey: 'msp/billing:errors.documentTemplate.labelQrContentProduct' });
    expect((result as any).actionError).toMatch(/record link or the product's SKU/);
    expect(saveCustomDocumentTemplate).not.toHaveBeenCalled();
  });

  it('judges the QR on the same model the print path evaluates, hidden fields included', async () => {
    // The manufacturer barcode is not allowed QR content...
    const shown = await templateWithQr('standard-product-label-qr', 'product-identity', { type: 'binding', bindingId: 'productBarcode' });
    expect(await save(shown)).toMatchObject({ messageKey: 'msp/billing:errors.documentTemplate.labelQrContentProduct' });

    // ...but hidden it resolves to nothing, exactly as on paper, where the empty code is the prepass's
    // business and not this rule's.
    const hidden = await templateWithQr(
      'standard-product-label-qr',
      'product-identity',
      { type: 'binding', bindingId: 'productBarcode' },
      ['productManufacturerBarcode'],
    );
    expect(await save(hidden)).toMatchObject({ success: true });
  });

  it('shows the same refusal in the preview instead of a label that looks fine', async () => {
    const ok = await templateWithQr('standard-product-label-qr', 'product-identity', { type: 'binding', bindingId: 'recordUrl' });
    expect(await preview(ok)).toEqual({ html: '<html></html>' });

    const bad = await templateWithQr('standard-asset-label', 'asset-identity', { type: 'literal', value: 'https://example.com/anything' });
    const result = await preview(bad);

    expect(result).toMatchObject({ messageKey: 'msp/billing:errors.documentTemplate.labelQrContent' });
    expect(renderTemplateAstHtmlDocument).toHaveBeenCalledTimes(1);
  });
});

it('rejects the same class field on document save and preview before rendering', async () => {
  saveCustomDocumentTemplate.mockClear();
  renderTemplateAstHtmlDocument.mockClear();
  const ast = await templateWithQr('standard-asset-label', 'asset-identity', { type: 'binding', bindingId: 'recordUrl' });
  ast.styles = { classes: { heading: { width: 'wide enough' } } };
  const saved = await save(ast);
  const previewed = await preview(ast);
  expect(saved).toMatchObject({
    success: false,
    fieldErrors: [expect.objectContaining({ path: 'styles.classes.heading.width' })],
  });
  expect(previewed).toMatchObject({ fieldErrors: (saved as { fieldErrors: unknown }).fieldErrors });
  expect(previewed).not.toHaveProperty('html');
  expect(saveCustomDocumentTemplate).not.toHaveBeenCalled();
  expect(renderTemplateAstHtmlDocument).not.toHaveBeenCalled();
});
