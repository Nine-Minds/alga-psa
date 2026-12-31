import { describe, expect, it } from 'vitest';

import type { DesignerNode } from '../state/designerStore';
import { resolveFieldPreviewScaffold, resolveLabelPreviewScaffold } from './previewScaffolds';

const createNode = (overrides: Partial<DesignerNode>): DesignerNode => ({
  id: overrides.id ?? 'node-' + Math.random().toString(36).slice(2, 7),
  type: overrides.type ?? 'field',
  props: overrides.props ?? {
    name: 'Node',
    metadata: {},
    style: { width: '200px', height: '48px' },
  },
  position: overrides.position ?? { x: 0, y: 0 },
  size: overrides.size ?? { width: 200, height: 48 },
  baseSize: overrides.baseSize ?? overrides.size ?? { width: 200, height: 48 },
  canRotate: overrides.canRotate ?? true,
  rotation: overrides.rotation ?? 0,
  allowResize: overrides.allowResize ?? true,
  layoutPresetId: overrides.layoutPresetId,
  parentId: overrides.parentId ?? null,
  children: overrides.children ?? [],
  allowedChildren: overrides.allowedChildren ?? [],
});

describe('previewScaffolds', () => {
  it('returns contextual invoice number placeholder from bindingKey when field value is empty', () => {
    const node = createNode({
      type: 'field',
      props: {
        name: 'Field 1',
        metadata: {
          bindingKey: 'invoice.number',
          previewValue: '',
        },
      },
    });

    const preview = resolveFieldPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(true);
    expect(preview.text).toBe('INV-000123');
  });

  it('returns date scaffold for due date bindingKey context', () => {
    const dueDate = createNode({
      type: 'field',
      props: {
        name: 'Field 2',
        metadata: {
          bindingKey: 'invoice.dueDate',
        },
      },
    });

    expect(resolveFieldPreviewScaffold(dueDate).text).toBe('MM/DD/YYYY');
  });

  it('does not let generic invoice-number placeholder override due date context', () => {
    const dueDate = createNode({
      type: 'field',
      props: {
        name: 'Field',
        metadata: {
          bindingKey: 'invoice.dueDate',
          placeholder: 'Invoice Number',
        },
      },
    });

    expect(resolveFieldPreviewScaffold(dueDate).text).toBe('MM/DD/YYYY');
  });

  it('returns date scaffold for issue/due date metadata label context', () => {
    const dueDate = createNode({
      type: 'field',
      props: {
        name: 'Any Layer Name',
        metadata: {
          bindingKey: '',
          label: 'Due Date',
        },
      },
    });
    const issueDate = createNode({
      type: 'field',
      props: {
        name: 'Any Layer Name',
        metadata: {
          bindingKey: '',
          label: 'Issue Date',
        },
      },
    });

    expect(resolveFieldPreviewScaffold(dueDate).text).toBe('MM/DD/YYYY');
    expect(resolveFieldPreviewScaffold(issueDate).text).toBe('MM/DD/YYYY');
  });

  it('returns optional scaffold for purchase order bindingKey context', () => {
    const node = createNode({
      type: 'field',
      props: {
        name: 'Field 3',
        metadata: {
          bindingKey: 'invoice.purchaseOrder',
        },
      },
    });

    const preview = resolveFieldPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(true);
    expect(preview.text).toBe('Optional');
  });

  it('does not let generic invoice-number placeholder override PO context', () => {
    const node = createNode({
      type: 'field',
      props: {
        name: 'Field',
        metadata: {
          bindingKey: 'invoice.poNumber',
          placeholder: 'Invoice Number',
        },
      },
    });

    const preview = resolveFieldPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(true);
    expect(preview.text).toBe('Optional');
  });

  it('hides placeholder immediately when field has metadata.previewValue', () => {
    const node = createNode({
      type: 'field',
      props: {
        name: 'Invoice Number',
        metadata: {
          bindingKey: 'invoice.number',
          previewValue: 'INV-2026-0099',
        },
      },
    });

    const preview = resolveFieldPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(false);
    expect(preview.text).toBe('INV-2026-0099');
  });

  it('metadata.previewValue takes precedence over contextual scaffold', () => {
    const node = createNode({
      type: 'field',
      props: {
        name: 'Invoice Number',
        metadata: {
          bindingKey: 'invoice.number',
          previewValue: 'INV-2026-1001',
        },
      },
    });

    const preview = resolveFieldPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(false);
    expect(preview.text).toBe('INV-2026-1001');
  });

  it('shows contextual label placeholder only when label text is empty', () => {
    const emptyLabelNode = createNode({
      type: 'label',
      props: {
        name: 'Layer Name',
        metadata: {
          text: '',
        },
      },
    });
    const populatedLabelNode = createNode({
      type: 'label',
      props: {
        name: 'Layer Name',
        metadata: {
          text: 'PO Number',
        },
      },
    });

    const emptyPreview = resolveLabelPreviewScaffold(emptyLabelNode);
    const populatedPreview = resolveLabelPreviewScaffold(populatedLabelNode);

    expect(emptyPreview.isPlaceholder).toBe(true);
    expect(emptyPreview.text).toBe('Label');
    expect(populatedPreview.isPlaceholder).toBe(false);
    expect(populatedPreview.text).toBe('PO Number');
  });

  it('uses metadata.label for label text when metadata.text is empty', () => {
    const node = createNode({
      type: 'label',
      props: {
        name: 'label 12',
        metadata: {
          text: '',
          label: 'Billing Contact',
        },
      },
    });

    const preview = resolveLabelPreviewScaffold(node);
    expect(preview.isPlaceholder).toBe(false);
    expect(preview.text).toBe('Billing Contact');
  });

  it('writes its own placeholders in the language of the reader and leaves authored text alone', () => {
    const t = (key: string) => `[${key}]`;
    const field = (metadata: Record<string, unknown>) => createNode({ type: 'field', props: { name: 'Field', metadata } });

    expect(resolveFieldPreviewScaffold(field({}), 'USD', undefined, t).text).toBe('[designer.canvas.sampleValue]');
    expect(resolveFieldPreviewScaffold(field({ bindingKey: 'invoice.poNumber' }), 'USD', undefined, t).text)
      .toBe('[designer.canvas.optionalValue]');
    expect(resolveFieldPreviewScaffold(field({ previewValue: true }), 'USD', undefined, t).text).toBe('[designer.canvas.sampleYes]');
    expect(resolveFieldPreviewScaffold(field({ previewValue: 'Yes' }), 'USD', undefined, t).text).toBe('Yes');
    expect(resolveLabelPreviewScaffold(createNode({ type: 'label', props: { name: 'Label', metadata: {} } }), t).text)
      .toBe('[designer.schema.panels.label-style.fields.text.placeholder]');
  });
});
