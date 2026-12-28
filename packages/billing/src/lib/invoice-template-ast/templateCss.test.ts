import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import { evaluateTemplateAst } from './evaluator';
import { renderTemplateAstHtmlDocument } from './server-render';
import { validateTemplateAst } from './schema';

describe('template style validation', () => {
  const ast: TemplateAst = {
    kind: 'invoice-template-ast',
    version: TEMPLATE_AST_VERSION,
    styles: {
      classes: { heading: { color: '#fafafa', width: '12mm', fontFamily: '"JetBrains Mono", monospace' } },
      tokens: { accent: { id: 'accent', value: '#fafafa' } },
    },
    layout: { id: 'root', type: 'document', children: [] },
  };

  it('keeps supported values and emits a script-denying document policy', async () => {
    expect(validateTemplateAst(ast).success).toBe(true);
    const html = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}));
    expect(html).toContain('color: #fafafa; width: 12mm; font-family: "JetBrains Mono", monospace;');
    expect(html).toContain('--accent: #fafafa;');
    const document = new JSDOM(html).window.document;
    expect(document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'))
      .toContain("script-src 'none'");
  });

  it('returns field paths and omits invalid styles from older saved templates', async () => {
    const legacy = structuredClone(ast);
    legacy.styles!.classes!.heading.width = '2px; 3px';
    legacy.styles!.classes!['bad class'] = { color: 'green' };
    legacy.styles!.tokens!.accent.value = '<invalid>';
    const result = validateTemplateAst(legacy);
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected validation errors');
    expect(result.errors.map((error) => error.path)).toEqual(expect.arrayContaining([
      'styles.classes.heading.width',
      'styles.classes.bad class',
      'styles.tokens.accent.value',
    ]));
    const html = await renderTemplateAstHtmlDocument(legacy, evaluateTemplateAst(legacy, {}));
    const document = new JSDOM(html).window.document;
    expect(document.querySelectorAll('style')).toHaveLength(1);
    expect(document.querySelector('style')?.textContent).not.toContain('<');
    expect(html).not.toMatch(/2px; 3px|ast-bad|--accent:/);
    expect(html).toContain('color: #fafafa;');
  });
});

it.each(['color', 'width', 'fontFamily'] as const)('rejects malformed structure in a class %s value', (property) => {
  for (const value of ['red;', 'a{b', 'a}b', 'a<b', '"unfinished', 'a/*b', 'url(unsupported)', 'bad\\31']) {
    const ast: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      styles: { classes: { standard: { [property]: value } } },
      layout: { id: 'root', type: 'document', children: [] },
    };
    const validation = validateTemplateAst(ast);
    expect(validation.success).toBe(false);
    if (!validation.success) expect(validation.errors[0].path).toBe(`styles.classes.standard.${property}`);
  }
});
