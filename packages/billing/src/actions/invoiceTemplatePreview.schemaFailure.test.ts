import { describe, expect, it, vi } from 'vitest';
import type { TemplateAst } from '@alga-psa/types';
import { TEMPLATE_AST_VERSION } from '@alga-psa/types';

// Ensure schema failures surface as diagnostics and do not proceed to render output.
const invalidClassAst: TemplateAst = {
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  styles: {
    classes: {
      // Invalid identifier: `.` is disallowed by the safe CSS identifier rule.
      'bad.class': { color: 'red' },
    } as any,
  },
  layout: {
    id: 'root',
    type: 'document',
    children: [],
  },
};

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (handler: any) =>
    async (input: any) =>
      handler({ id: 'test-user', tenant: 'test-tenant' }, {}, input),
}));

// The action imports hasPermission from the /rbac subpath — a distinct module
// id from '@alga-psa/auth', so it needs its own mock or the real DB-backed
// check runs.
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async () => true,
}));

const { exportWorkspaceToTemplateAst } = vi.hoisted(() => ({ exportWorkspaceToTemplateAst: vi.fn() }));
vi.mock('../components/invoice-designer/ast/workspaceAst', () => ({ exportWorkspaceToTemplateAst }));

import { runAuthoritativeInvoiceTemplatePreview } from './invoiceTemplatePreview';

describe('runAuthoritativeInvoiceTemplatePreview', () => {
  const invalidWidthAst: TemplateAst = {
    ...invalidClassAst,
    styles: undefined,
    layout: { ...invalidClassAst.layout, style: { inline: { width: 'legacy-width', fontWeight: '700' } } },
  };

  const invalidImageAst: TemplateAst = {
    ...invalidClassAst,
    styles: undefined,
    layout: { id: 'legacy-image', type: 'image', src: { type: 'literal', value: 'file:///sample.png' } },
  };

  const invalidClassReferenceAst: TemplateAst = {
    ...invalidClassAst,
    styles: undefined,
    layout: { ...invalidClassAst.layout, style: { tokenIds: ['total', 'bad.class'] } },
  };

  it.each([
    [invalidClassAst, 'styles.classes.bad.class'],
    [invalidClassReferenceAst, 'layout.style.tokenIds.1'],
    [invalidWidthAst, 'layout.style.inline.width'],
    [invalidImageAst, 'layout.src'],
  ])('returns field diagnostics and no HTML/CSS for an invalid designer AST', async (ast, path) => {
    exportWorkspaceToTemplateAst.mockReturnValue(ast);
    const result = await runAuthoritativeInvoiceTemplatePreview({
      workspace: {
        rootId: 'root',
        // Non-empty to avoid the "workspace empty" early return.
        nodesById: {
          root: { id: 'root', type: 'document', props: {}, children: [] },
        },
      } as any,
      invoiceData: { invoiceNumber: 'INV-1', items: [] } as any,
    });

    expect(result.success).toBe(false);
    expect(result.compile.status).toBe('error');
    expect(result.compile.diagnostics).toEqual([expect.objectContaining({ kind: 'schema', path })]);

    // No render attempt should occur on schema failure.
    expect(result.render.status).toBe('idle');
    expect(result.render.html).toBeNull();
    expect(result.render.css).toBeNull();
  });
});

