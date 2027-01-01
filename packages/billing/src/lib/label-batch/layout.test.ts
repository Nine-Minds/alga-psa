import { describe, expect, it } from 'vitest';
import { recordUrl, type LabelViewModel } from '@alga-psa/types';

import { composeLabelSheets } from './composeLabelSheets';
import {
  LabelLayoutError,
  isWorksheetLabelTemplate,
  planLabelBatch,
  resolveCommonTemplatePageSize,
  resolveLabelBatchPdfOptions,
  resolveTemplateDeclaredPageSizeMm,
  resolveWorksheetDesignSizeMm,
  WORKSHEET_MIN_WIDTH_MM,
  type GridLayout,
} from './layout';
import { LabelRenderError, assertCanonicalLabelUrl } from './renderLabelBatchHtml';

const grid = (overrides: Partial<GridLayout> = {}): GridLayout => ({
  kind: 'grid',
  paper: 'Letter',
  columns: 2,
  rows: 5,
  unit: 'in',
  labelWidth: 4,
  labelHeight: 2,
  marginTop: 0.5,
  marginLeft: 0.156,
  gutterX: 0.188,
  gutterY: 0,
  ...overrides,
});

describe('planLabelBatch', () => {
  it('one-per-page: every label is its own page of the label size, in order', () => {
    const geometry = planLabelBatch({ kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } }, 3);
    expect(geometry.sheets).toBe(3);
    expect(geometry.placements.map((p) => p.sheet)).toEqual([0, 1, 2]);
    expect(geometry.pageWidthMm).toBeCloseTo(101.6);
    expect(resolveLabelBatchPdfOptions(geometry)).toMatchObject({
      width: '101.6mm',
      height: '50.8mm',
      preferCSSPageSize: true,
      margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
    });
  });

  describe('full-page worksheet geometry', () => {
    const letter = { printSettings: { paperPreset: 'Letter' as const } };

    it('uses the Letter preset when no custom page size is set', () => {
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', letter)).toEqual({ widthMm: 215.9, heightMm: 279.4 });
      expect(resolveCommonTemplatePageSize([{ labelClass: 'ticket-work-tag' as const, metadata: letter }])).toEqual({ width: 215.9, height: 279.4, unit: 'mm' });
    });

    it('accepts A4 by its own right: the gate is the A4 width floor, not a Letter comparison', () => {
      const a4 = { printSettings: { paperPreset: 'A4' as const } };
      expect(WORKSHEET_MIN_WIDTH_MM).toBe(210);
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', a4)).toEqual({ widthMm: 210, heightMm: 297 });
      expect(resolveTemplateDeclaredPageSizeMm(a4)).toEqual({ widthMm: 210, heightMm: 297 });
      expect(isWorksheetLabelTemplate('ticket-work-tag', a4)).toBe(true);
      expect(resolveCommonTemplatePageSize([{ labelClass: 'ticket-work-tag' as const, metadata: a4 }])).toEqual({ width: 210, height: 297, unit: 'mm' });
      // A4 and Letter templates can share one auto-selected print run only when they agree on a page.
      expect(resolveCommonTemplatePageSize([{ labelClass: 'ticket-work-tag' as const, metadata: a4 }, { labelClass: 'ticket-work-tag' as const, metadata: letter }])).toBeNull();
    });

    it('accepts equivalent Letter dimensions expressed in different units', () => {
      const custom = {
        ...letter,
        printSettings: { paperPreset: 'Letter' as const, customPageSize: { width: 8.5, height: 11, unit: 'in' as const } },
      };
      expect(resolveCommonTemplatePageSize([{ labelClass: 'ticket-work-tag' as const, metadata: custom }, { labelClass: 'ticket-work-tag' as const, metadata: letter }])).toEqual(custom.printSettings.customPageSize);
    });

    it('accepts larger portrait pages but treats landscape and square designs as tags', () => {
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', { printSettings: { paperPreset: 'Legal' } })).toEqual({ widthMm: 215.9, heightMm: 355.6 });
      for (const width of [11, 12]) {
        expect(resolveWorksheetDesignSizeMm('ticket-work-tag', {
          printSettings: { customPageSize: { width, height: 11, unit: 'in' } },
        })).toBeNull();
      }
    });

    it('only treats ticket work tags as worksheets; other label classes on portrait paper stay fixed labels', () => {
      const a4 = { printSettings: { paperPreset: 'A4' as const } };
      for (const labelClass of ['asset-identity', 'stock-unit-identity', 'staging-container', 'rma-work-tag'] as const) {
        expect(isWorksheetLabelTemplate(labelClass, letter)).toBe(false);
        expect(isWorksheetLabelTemplate(labelClass, a4)).toBe(false);
        expect(resolveWorksheetDesignSizeMm(labelClass, letter)).toBeNull();
        // Without an explicit custom page there is no worksheet page to prefer: the default roll applies.
        expect(resolveCommonTemplatePageSize([{ labelClass, metadata: letter }])).toBeNull();
      }
      expect(isWorksheetLabelTemplate(undefined, letter)).toBe(false);
    });

    it('treats missing, thermal and too-narrow page sizes as tags rather than exposing worksheet data', () => {
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', undefined)).toBeNull();
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', {})).toBeNull();
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', {
        printSettings: { paperPreset: 'Letter', customPageSize: { width: 4, height: 2, unit: 'in' } },
      })).toBeNull();
      // A5 (148 mm) is narrower than the A4 floor: a slip, not worksheet paper.
      expect(resolveWorksheetDesignSizeMm('ticket-work-tag', {
        printSettings: { customPageSize: { width: 148, height: 210, unit: 'mm' } },
      })).toBeNull();
    });

    it('a custom ticket-work-tag template on tag-sized paper claims its own cell, not the worksheet page', () => {
      // An explicit custom size always wins (the thermal-label rule), so a 2 x 1 in template prints
      // one-per-page at 2 x 1 in; it is never treated as a worksheet and never forces the roll.
      const tagSized = { printSettings: { customPageSize: { width: 2, height: 1, unit: 'in' as const } } };
      expect(isWorksheetLabelTemplate('ticket-work-tag', tagSized)).toBe(false);
      expect(resolveCommonTemplatePageSize([{ labelClass: 'ticket-work-tag' as const, metadata: tagSized }]))
        .toEqual({ width: 2, height: 1, unit: 'in' });
      // Mixed batches are strict the other way: a tag-sized template disagrees with a Letter worksheet.
      expect(resolveCommonTemplatePageSize([
        { labelClass: 'ticket-work-tag' as const, metadata: letter },
        { labelClass: 'ticket-work-tag' as const, metadata: tagSized },
      ])).toBeNull();
    });
  });

  it('grid: row-major order, spilling onto further sheets', () => {
    const geometry = planLabelBatch(grid({ columns: 2, rows: 2, labelWidth: 3, labelHeight: 2 }), 5);
    expect(geometry.sheets).toBe(2);
    expect(geometry.placements.map((p) => [p.sheet, p.row, p.column])).toEqual([
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
      [0, 1, 1],
      [1, 0, 0],
    ]);
    const [a, b] = geometry.placements;
    expect(b.leftMm - a.leftMm).toBeCloseTo((3 + 0.188) * 25.4);
    expect(a.topMm).toBeCloseTo(0.5 * 25.4);
  });

  it('grid: Letter, A4 and Legal sheets resolve to their real sizes', () => {
    expect(planLabelBatch(grid({ columns: 1, rows: 1 }), 1).pageHeightMm).toBeCloseTo(279.4);
    expect(planLabelBatch(grid({ paper: 'A4', columns: 1, rows: 1 }), 1).pageWidthMm).toBe(210);
    expect(planLabelBatch(grid({ paper: 'Legal', columns: 1, rows: 1 }), 1).pageHeightMm).toBeCloseTo(355.6);
  });

  it('rejects a grid that does not fit the paper instead of clipping it', () => {
    expect(() => planLabelBatch(grid({ columns: 3 }), 1)).toThrow(LabelLayoutError);
    expect(() => planLabelBatch(grid({ rows: 6 }), 1)).toThrow(/tall/);
  });

  it('rejects empty batches and nonsense numbers', () => {
    expect(() => planLabelBatch(grid(), 0)).toThrow(LabelLayoutError);
    expect(() => planLabelBatch(grid({ columns: 0 }), 1)).toThrow(LabelLayoutError);
    expect(() => planLabelBatch(grid({ gutterX: -1 }), 1)).toThrow(LabelLayoutError);
    expect(() => planLabelBatch({ kind: 'one-per-page', pageSize: { width: 1, height: 1, unit: 'mm' } }, 1)).toThrow(
      LabelLayoutError,
    );
  });
});

describe('resolveCommonTemplatePageSize', () => {
  it('returns the size a thermal label template declares (62 x 80 mm, 29 x 90 mm)', () => {
    const brother = { width: 62, height: 80, unit: 'mm' } as const;
    expect(resolveCommonTemplatePageSize([brother])).toEqual(brother);
    expect(resolveCommonTemplatePageSize([brother, { ...brother }])).toEqual(brother);
    const small = { width: 29, height: 90, unit: 'mm' } as const;
    expect(resolveCommonTemplatePageSize([small, small])).toEqual(small);
  });

  it('agrees across units within 0.01 mm (4 x 2 in is 101.6 x 50.8 mm)', () => {
    const inches = { width: 4, height: 2, unit: 'in' } as const;
    expect(resolveCommonTemplatePageSize([inches, { width: 101.6, height: 50.8, unit: 'mm' }])).toEqual(inches);
    expect(resolveCommonTemplatePageSize([inches, { width: 101.62, height: 50.8, unit: 'mm' }])).toBeNull();
  });

  it('is null when the templates disagree, when one declares no size, and when none is declared', () => {
    const brother = { width: 62, height: 80, unit: 'mm' } as const;
    expect(resolveCommonTemplatePageSize([brother, { width: 62, height: 100, unit: 'mm' }])).toBeNull();
    expect(resolveCommonTemplatePageSize([brother, undefined])).toBeNull();
    expect(resolveCommonTemplatePageSize([brother, null])).toBeNull();
    expect(resolveCommonTemplatePageSize([])).toBeNull();
  });

  it('is null for a size outside the 10 - 1200 mm range or of the wrong shape', () => {
    expect(resolveCommonTemplatePageSize([{ width: 9, height: 80, unit: 'mm' }])).toBeNull();
    expect(resolveCommonTemplatePageSize([{ width: 62, height: 1300, unit: 'mm' }])).toBeNull();
    expect(resolveCommonTemplatePageSize([{ width: 62, height: 80, unit: 'cm' } as never])).toBeNull();
    expect(resolveCommonTemplatePageSize([{ width: Number.NaN, height: 80, unit: 'mm' }])).toBeNull();
  });
});

describe('composeLabelSheets', () => {
  const cell = (n: number, designed?: { widthMm: number; heightMm: number }) => ({
    html: `<p>cell-${n}</p>`,
    css: '.same{color:#000}',
    designedSizeMm: designed ?? null,
  });

  it('keeps input order, emits the @page rule and dedupes shared css', () => {
    const { html } = composeLabelSheets([cell(0), cell(1), cell(2)], grid());
    expect(html).toContain('@page { size: 215.9mm 279.4mm; margin: 0; }');
    expect(html.indexOf('cell-0')).toBeLessThan(html.indexOf('cell-1'));
    expect(html.indexOf('cell-1')).toBeLessThan(html.indexOf('cell-2'));
    expect(html.match(/\.same\{color:#000\}/g)).toHaveLength(1);
  });

  it('adds no padding of its own: the rendered markup already carries the template margin', () => {
    const { html } = composeLabelSheets([cell(0)], grid());
    expect(html).toMatch(/<div class="label-cell"[^>]*style="[^"]*"/);
    expect(html).not.toMatch(/class="label-cell"[^>]*padding/);
  });

  it('refuses a template designed for a bigger label than its cell, with a code the dialog can read', () => {
    const tooSmall = () =>
      composeLabelSheets([cell(0, { widthMm: 101.6, heightMm: 50.8 })], grid({ labelWidth: 2.625, labelHeight: 1 }));
    expect(tooSmall).toThrow(/designed for/);
    try {
      tooSmall();
    } catch (error) {
      expect((error as LabelLayoutError).code).toBe('template-size-mismatch');
    }
  });

  it('places a design SMALLER than its cell, instead of refusing it', () => {
    // A 2.125 x 1 in product label in a 4 x 2 in cell: nothing here refuses it — it is laid out at the
    // cell's own origin at its designed size, lining up with no label on the sheet. The print dialog is
    // therefore the only place that can warn about it (labels.dialog.smallerThanLayoutWarning).
    const { html, geometry } = composeLabelSheets([cell(0, { widthMm: 53.975, heightMm: 25.4 })], grid());
    expect(html).toContain(`width:${101.6}mm;height:${50.8}mm;`);
    expect([geometry.placements[0].widthMm, geometry.placements[0].heightMm]).toEqual([101.6, 50.8]);
  });

  it('accepts a 62 x 80 mm template on a page of its own declared size', () => {
    const { geometry } = composeLabelSheets(
      [cell(0, { widthMm: 62, heightMm: 80 })],
      { kind: 'one-per-page', pageSize: { width: 62, height: 80, unit: 'mm' } },
    );
    expect([geometry.pageWidthMm, geometry.pageHeightMm]).toEqual([62, 80]);
  });

  it('refuses a flow page margin that is not a number from 0 to a quarter of the page', () => {
    const a4 = { kind: 'one-per-page' as const, pageSize: { width: 210, height: 297, unit: 'mm' as const } };
    const flow = (flowMarginMm: number) => ({ ...cell(0), flow: true, flowMarginMm });
    expect(composeLabelSheets([flow(10)], a4).html).toContain('margin: 10mm');
    expect(composeLabelSheets([flow(52.5)], a4).html).toContain('label-cell-flow');
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 52.6]) {
      expect(() => composeLabelSheets([flow(bad)], a4)).toThrow(LabelLayoutError);
    }
  });

  it('reports flow sections only when a cell can continue onto further pages', () => {
    const a4 = { kind: 'one-per-page' as const, pageSize: { width: 210, height: 297, unit: 'mm' as const } };
    expect(composeLabelSheets([cell(0), cell(1)], a4).hasFlowSections).toBe(false);
    expect(composeLabelSheets([cell(0), { ...cell(1), flow: true, flowMarginMm: 10 }], a4).hasFlowSections).toBe(true);
  });
});

describe('assertCanonicalLabelUrl', () => {
  const base: LabelViewModel = {
    labelClass: 'ticket-work-tag',
    entityType: 'ticket',
    recordId: 'abc',
    url: recordUrl('ticket', 'abc', 'https://psa.example.com'),
    identifier: 'T-1',
    code128Value: null,
    title: null,
    clientName: null,
    detail: null,
    secondaryIdentifier: null,
    serialSuffix: null,
  };

  it('accepts the canonical recordUrl', () => {
    expect(() => assertCanonicalLabelUrl(base)).not.toThrow();
  });

  it.each([
    ['a query token', `${base.url}?token=secret`],
    ['a fragment', `${base.url}#x`],
    ['another record', recordUrl('ticket', 'zzz', 'https://psa.example.com')],
    ['another type', recordUrl('asset', 'abc', 'https://psa.example.com')],
    ['not a URL', '/msp/tickets/abc'],
  ])('rejects %s', (_name, url) => {
    expect(() => assertCanonicalLabelUrl({ ...base, url })).toThrow(LabelRenderError);
  });
});
