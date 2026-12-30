import { beforeEach, expect, it, vi } from 'vitest';
import { TEMPLATE_AST_VERSION, type IInvoiceTemplate, type TemplateAst } from '@alga-psa/types';
import { renderTemplateOnServer, saveInvoiceTemplate } from '../src/actions/invoiceTemplates';

const mocks = vi.hoisted(() => ({ save: vi.fn(), render: vi.fn(), getAllTemplates: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'editor', tenant: 'tenant' }, { tenant: 'tenant' }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (knex: unknown, run: (trx: unknown) => unknown) => run(knex),
}));
vi.mock('@alga-psa/billing/models/invoice', () => ({ default: { saveTemplate: mocks.save, getAllTemplates: mocks.getAllTemplates } }));
vi.mock('../src/lib/invoice-template-ast/server-render', () => ({ renderTemplateWithAssets: mocks.render }));

const base: TemplateAst = {
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  layout: { id: 'root', type: 'document', children: [] },
};

beforeEach(() => {
  mocks.save.mockReset().mockImplementation(async (_knex, _tenant, input) => input);
  mocks.render.mockReset();
  mocks.getAllTemplates.mockReset();
});

it.each([
  [{ ...base, layout: { ...base.layout, style: { inline: { width: 'legacy-width', fontWeight: '700' } } } }, 'layout.style.inline.width'],
  [{ ...base, styles: { classes: { title: { color: '12px' } } } }, 'styles.classes.title.color'],
  [{ ...base, styles: { classes: { 'bad.class': { color: 'red' } } } }, 'styles.classes.bad.class'],
  [{ ...base, layout: { ...base.layout, style: { tokenIds: ['total', 'bad.class'] } } }, 'layout.style.tokenIds.1'],
  [{ ...base, styles: { tokens: { main: { id: 'main', value: 'red; blue' } } } }, 'styles.tokens.main.value'],
  [{
    ...base,
    layout: { id: 'logo', type: 'image', src: { type: 'literal', value: 'file:///sample.png' } },
  }, 'layout.src'],
  [{
    ...base,
    layout: { id: 'logo', type: 'image', src: { type: 'literal', value: 'data:image/svg+xml;base64,PHN2Zy8+' } },
  }, 'layout.src'],
] as const)('rejects invalid invoice AST fields consistently in save and preview', async (ast, path) => {
  const templateAst = ast as TemplateAst;
  const saved = await saveInvoiceTemplate({ name: 'Template', templateAst } as IInvoiceTemplate);
  const preview = await renderTemplateOnServer(null, { invoiceNumber: 'INV-1' } as never, { templateAst });
  expect(saved).toMatchObject({ success: false, fieldErrors: [expect.objectContaining({ path })] });
  expect(preview).toMatchObject({ fieldErrors: (saved as { fieldErrors: unknown }).fieldErrors });
  expect(preview).not.toHaveProperty('html');
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.render).not.toHaveBeenCalled();
});

it('round-trips an ordinary valid invoice template', async () => {
  const result = await saveInvoiceTemplate({ name: 'Template', templateAst: base } as IInvoiceTemplate);
  expect(result).toMatchObject({ success: true, template: { templateAst: base } });
});

it.each([
  [{ ...base, styles: { classes: { 'bad.class': { color: ['red'] } } } }, 'styles.classes.bad.class.color'],
  [{ ...base, layout: { id: 'logo', type: 'image', src: { type: 'binding', bindingId: '' } } }, 'layout.src.bindingId'],
  [{ ...base, layout: { id: 'logo', type: 'image', src: { type: 'literal', value: 'file:///sample.png', extra: true } } }, 'layout.src'],
  [{ ...base, layout: { ...base.layout, style: { tokenIds: 'bad.class' } } }, 'layout.style.tokenIds'],
  [{ ...base, layout: { ...base.layout, style: { tokenIds: ['bad.class', 42] } } }, 'layout.style.tokenIds.1'],
  [{ ...base, styles: { tokens: { 'bad.token': { id: 'valid', value: 'red' } } } }, 'styles.tokens.bad.token'],
])('blocks structural and unrelated schema errors in a stored AST', async (templateAst, path) => {
  mocks.getAllTemplates.mockResolvedValue([{ template_id: 'stored', templateAst }]);
  const preview = await renderTemplateOnServer('stored', { invoiceNumber: 'INV-1' } as never);

  expect(preview).toMatchObject({ fieldErrors: [expect.objectContaining({ path })] });
  expect(mocks.getAllTemplates).toHaveBeenCalledOnce();
  expect(mocks.render).not.toHaveBeenCalled();
});
