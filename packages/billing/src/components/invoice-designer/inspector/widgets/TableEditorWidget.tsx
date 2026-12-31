import { isBilledTimeCollection } from '../../utils/billedTimeUi';
import { humanizeCollectionBindingLabel } from '../../../../lib/invoice-template-ast/collectionDescriptors';
import React, { useCallback, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import { exportWorkspaceToTemplateAst } from '../../ast/workspaceAst';
import type { DesignerNode } from '../../state/designerStore';
import { createEmptyDesignerTransformWorkspace, useInvoiceDesignerStore } from '../../state/designerStore';
import { hasDesignerTransforms } from '../../transforms/transformWorkspace';
import { resolveDesignerDocumentKind } from '../../utils/documentKind';
import { getNodeMetadata } from '../../utils/nodeProps';
import { normalizeCssLength } from '../normalizers';
import { StandardLabelControl } from './StandardLabelControl';
import { ValueLabelsEditor } from './ValueLabelsEditor';
import { suggestValueLabels } from '../../utils/valueLabelSuggestions';
import type { TemplateI18nText } from '@alga-psa/types';
import {
  isColumnHeaderTranslatable,
  resolveAutoTranslation,
  TRANSLATION_OPT_OUT_KEY,
  type TranslatableRef,
} from '../../utils/translatableText';
import { findStandardDocumentLabelByText } from '../../../../lib/invoice-template-ast/standardDocumentLabels';
import { resolveDocumentCanonicalBindings } from '../../fields/documentBindingCatalog';
import { resolveCollectionDescriptor, resolveColumnPresetsForBinding, resolveExtraBindingKeySuggestions } from '../../../../lib/invoice-template-ast/collectionDescriptors';
export { buildTicketGroupColumnPresets, buildTimeEntryColumnPresets, resolveColumnPresetsForBinding, resolveExtraBindingKeySuggestions } from '../../../../lib/invoice-template-ast/collectionDescriptors';
import { generateUUID } from '@alga-psa/core';

const createLocalId = () => generateUUID();

type ColumnPreset = ReturnType<typeof resolveColumnPresetsForBinding>[number];

type Props = {
  node: DesignerNode;
};

type ColumnModel = {
  id: string;
  header?: string;
  key?: string;
  type?: string;
  width?: number;
} & Record<string, unknown>;

type BorderPreset = 'list' | 'boxed' | 'grid' | 'none' | 'custom';

const sanitizeJsonValue = (value: unknown): unknown => {
  if (typeof value === 'undefined') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return undefined;

  if (Array.isArray(value)) {
    return value.map((entry) => {
      const sanitized = sanitizeJsonValue(entry);
      return typeof sanitized === 'undefined' ? null : sanitized;
    });
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
      const sanitized = sanitizeJsonValue(entry);
      return typeof sanitized === 'undefined' ? [] : ([[key, sanitized]] as const);
    });
    return Object.fromEntries(entries);
  }

  return value;
};

const sanitizeColumnsForPatch = (columns: ColumnModel[]): ColumnModel[] =>
  columns
    .map((column) => sanitizeJsonValue(column))
    .filter(
      (column): column is ColumnModel =>
        typeof column === 'object' &&
        column !== null &&
        !Array.isArray(column) &&
        typeof (column as { id?: unknown }).id === 'string'
      );

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const resolveTableSourceBindingId = (metadata: Record<string, unknown>): string =>
  asTrimmedString(metadata.collectionBindingKey) ||
  asTrimmedString(metadata.collectionPath) ||
  asTrimmedString(metadata.bindingKey) ||
  asTrimmedString(metadata.path) ||
  'items';

const readColumnInlineStyle = (column: ColumnModel): Record<string, unknown> => {
  const style = column.style;
  if (typeof style !== 'object' || style === null || Array.isArray(style)) return {};
  const inline = (style as { inline?: unknown }).inline;
  return typeof inline === 'object' && inline !== null && !Array.isArray(inline) ? (inline as Record<string, unknown>) : {};
};

/**
 * Column width and alignment live in the column's inline style, which is what
 * the document renders; the legacy pixel `width` is dropped on first edit.
 */
const withColumnInlineStyle = (
  column: ColumnModel,
  key: 'width' | 'textAlign',
  value: string | undefined
): Partial<ColumnModel> => {
  const inline = { ...readColumnInlineStyle(column) };
  if (value === undefined) {
    delete inline[key];
  } else {
    inline[key] = value;
  }
  const existingStyle =
    typeof column.style === 'object' && column.style !== null && !Array.isArray(column.style)
      ? (column.style as Record<string, unknown>)
      : {};
  const nextStyle: Record<string, unknown> = { ...existingStyle };
  if (Object.keys(inline).length > 0) {
    nextStyle.inline = inline;
  } else {
    delete nextStyle.inline;
  }
  return { style: Object.keys(nextStyle).length > 0 ? nextStyle : undefined, width: undefined };
};

// "auto" is the unsized default, so it clears the width instead of storing it.
const normalizeColumnWidthInput = (raw: string): string | undefined =>
  raw.trim() === 'auto' ? undefined : normalizeCssLength(raw);

const getUniqueStrings = (values: Array<string | undefined | null>): string[] =>
  Array.from(new Set(values.map((value) => asTrimmedString(value)).filter(Boolean)));

export const TableEditorWidget: React.FC<Props> = ({ node }) => {
  const { t } = useTranslation('msp/invoicing');
  const setNodeProp = useInvoiceDesignerStore((state) => state.setNodeProp);
  const unsetNodeProp = useInvoiceDesignerStore((state) => state.unsetNodeProp);
  const nodes = useInvoiceDesignerStore((state) => state.nodes);
  const rootId = useInvoiceDesignerStore((state) => state.rootId);
  const transforms = useInvoiceDesignerStore((state) => state.transforms);
  const snapToGrid = useInvoiceDesignerStore((state) => state.snapToGrid);
  const gridSize = useInvoiceDesignerStore((state) => state.gridSize);
  const showGuides = useInvoiceDesignerStore((state) => state.showGuides);
  const showRulers = useInvoiceDesignerStore((state) => state.showRulers);
  const canvasScale = useInvoiceDesignerStore((state) => state.canvasScale);

  const collectionAst = useMemo(() => {
    const workspaceWithoutTransforms = {
      rootId,
      nodesById: Object.fromEntries(
        nodes.map((entry) => [
          entry.id,
          {
            id: entry.id,
            type: entry.type,
            props: entry.props,
            children: entry.children,
          },
        ])
      ),
      transforms: createEmptyDesignerTransformWorkspace(),
      snapToGrid,
      gridSize,
      showGuides,
      showRulers,
      canvasScale,
    };

    return exportWorkspaceToTemplateAst(workspaceWithoutTransforms);
  }, [rootId, nodes, snapToGrid, gridSize, showGuides, showRulers, canvasScale]);

  const metadata = useMemo(() => getNodeMetadata(node), [node]);
  const [expandedColumnId, setExpandedColumnId] = useState<string | null>(null);
  const sourceBindingId = useMemo(() => resolveTableSourceBindingId(metadata), [metadata]);
  // Presets follow the bound collection so ticket/time tables offer their own
  // columns (Ticket | Description | Hours | Rate | Amount) via quick-add.
  const columnPresets = useMemo(
    () => resolveCollectionDescriptor(sourceBindingId, transforms, collectionAst)?.presets(t) ?? [],
    [t, sourceBindingId, transforms, collectionAst]
  );
  const isGroupedTransformsOutput = useMemo(() => {
    if (sourceBindingId !== transforms.outputBindingId || !hasDesignerTransforms(transforms)) {
      return false;
    }

    return transforms.operations.some((operation) => operation.type === 'group');
  }, [sourceBindingId, transforms, collectionAst]);

  const columns: ColumnModel[] = useMemo(() => {
    const raw = (metadata as { columns?: unknown }).columns;
    return Array.isArray(raw) ? (raw as ColumnModel[]).filter((col) => typeof col?.id === 'string') : [];
  }, [metadata]);

  const collectionBindingOptions = useMemo(() => {
    const baseAst = collectionAst;
    const options: Array<{ value: string; label: string }> = [];

    if (hasDesignerTransforms(transforms)) {
      options.push({
        value: transforms.sourceBindingId,
        label: t('invoiceDesigner.tableEditor.bindings.transformsSource', {
          defaultValue: '{{binding}} (transforms source)',
          binding: transforms.sourceBindingId,
        }),
      });
      options.push({
        value: transforms.outputBindingId,
        label: t('invoiceDesigner.tableEditor.bindings.transformsOutput', {
          defaultValue: '{{binding}} (transforms output)',
          binding: transforms.outputBindingId,
        }),
      });
    }

    // The exported workspace only registers collections that are already in
    // use, which would make new data sources undiscoverable, so the document
    // type's canonical catalog is always offered (for invoices: line items,
    // recurring / one-time splits, location groups, and the billed-time
    // ticketGroups / timeEntries snapshot collections). It is listed before the
    // layout's own bindings so its friendly names win the de-duplication below.
    options.push(
      ...Object.entries(resolveDocumentCanonicalBindings(resolveDesignerDocumentKind(nodes)).collections ?? {}).map(
        ([bindingId, binding]) => ({
          value: binding.path,
          label: humanizeCollectionBindingLabel(bindingId, binding.path, t),
        })
      )
    );

    // Catalog options carry the collection's data PATH, not its binding id:
    // `metadata.collectionBindingKey` is a path everywhere else (AST import
    // writes denormalized paths, presets write paths), and export registers
    // the binding by path — so a raw id like `lineItems` would be registered
    // as a bogus `collection.lineItems` path the evaluator cannot resolve.
    // Ids that equal their path (timeEntries, ticketGroups, …) are unaffected.
    options.push(
      ...Object.entries(baseAst.bindings?.collections ?? {}).map(([bindingId, binding]) => ({
        value: binding.path,
        label: humanizeCollectionBindingLabel(bindingId, binding.path, t),
      }))
    );

    if (!options.some((option) => option.value === sourceBindingId)) {
      options.unshift({
        value: sourceBindingId,
        label: humanizeCollectionBindingLabel(sourceBindingId, sourceBindingId, t),
      });
    }

    return options
      .filter((option, index, array) => array.findIndex((candidate) => candidate.value === option.value) === index)
      .sort((left, right) => left.label.localeCompare(right.label));
  }, [
    canvasScale,
    gridSize,
    nodes,
    rootId,
    showGuides,
    showRulers,
    snapToGrid,
    sourceBindingId,
    t,
    transforms,
    collectionAst,
  ]);

  const bindingKeySuggestions = useMemo(() => {
    const rawSuggestions = getUniqueStrings([
      ...columnPresets.map((preset) => preset.key),
      ...(resolveCollectionDescriptor(sourceBindingId, transforms, collectionAst)?.fields.map((field) => `item.${field.name}`) ?? []),
      ...columns.map((column) => asTrimmedString(column.key)),
    ]);

    if (!isGroupedTransformsOutput) {
      return rawSuggestions;
    }

    const aggregateSuggestions = transforms.operations
      .filter((operation) => operation.type === 'aggregate')
      .flatMap((operation) => operation.aggregations.map((aggregation) => `item.aggregates.${aggregation.id}`));

    return getUniqueStrings([
      'item.key',
      'item.items',
      ...aggregateSuggestions,
    ]);
  }, [columnPresets, columns, isGroupedTransformsOutput, sourceBindingId, transforms, collectionAst]);

  const resolvedBorderPreset: BorderPreset = useMemo(() => {
    const preset = (metadata as { tableBorderPreset?: unknown }).tableBorderPreset;
    return preset === 'list' || preset === 'boxed' || preset === 'grid' || preset === 'none' ? preset : 'custom';
  }, [metadata]);

  const tableBorderConfig = useMemo(() => {
    if (resolvedBorderPreset === 'list') return { outer: false, rowDividers: true, columnDividers: false };
    if (resolvedBorderPreset === 'boxed') return { outer: true, rowDividers: true, columnDividers: false };
    if (resolvedBorderPreset === 'grid') return { outer: true, rowDividers: true, columnDividers: true };
    if (resolvedBorderPreset === 'none') return { outer: false, rowDividers: false, columnDividers: false };

    return {
      outer: (metadata as { tableOuterBorder?: unknown }).tableOuterBorder !== false,
      rowDividers: (metadata as { tableRowDividers?: unknown }).tableRowDividers !== false,
      columnDividers: (metadata as { tableColumnDividers?: unknown }).tableColumnDividers === true,
    };
  }, [metadata, resolvedBorderPreset]);

  const updateColumns = useCallback(
    (next: ColumnModel[], commit: boolean) => {
      setNodeProp(node.id, 'metadata.columns', sanitizeColumnsForPatch(next), commit);
    },
    [node.id, setNodeProp]
  );

  const updateColumn = useCallback(
    (columnId: string, patch: Partial<ColumnModel>, commit: boolean) => {
      updateColumns(
        columns.map((column) => (column.id === columnId ? { ...column, ...patch } : column)),
        commit
      );
    },
    [columns, updateColumns]
  );

  // Column ids surface in the saved layout, so they stay readable: the preset's
  // id (or "column"), suffixed only when the table already has one.
  const appendColumn = useCallback(
    (nextColumn: Omit<ColumnModel, 'id'>, baseId: string) => {
      const takenIds = new Set(columns.map((column) => column.id));
      let id = baseId;
      for (let suffix = 2; takenIds.has(id); suffix += 1) {
        id = `${baseId}-${suffix}`;
      }
      updateColumns([...columns, { id, ...nextColumn }], true);
      setExpandedColumnId(id);
    },
    [columns, updateColumns]
  );

  const handleAddColumn = useCallback(() => {
    appendColumn({
      header: t('invoiceDesigner.tableEditor.columns.newColumnHeader', { defaultValue: 'New Column' }),
      key: 'item.field',
      type: 'text',
    }, 'column');
  }, [appendColumn, t]);

  const handleAddPresetColumn = useCallback(
    (presetId: string) => {
      const preset = columnPresets.find((candidate) => candidate.id === presetId);
      if (!preset) {
        return;
      }
      const standardHeader = findStandardDocumentLabelByText(preset.header ?? '');
      const nextColumn: Omit<ColumnModel, 'id'> = {
        header: preset.header,
        // A header that is a standard label renders in each recipient's language.
        ...(standardHeader ? { __astHeaderI18n: standardHeader } : {}),
        key: preset.key,
        type: preset.type,
      };
      if (preset.lines && preset.lines.length > 0) {
        nextColumn.lines = preset.lines.map((line) => ({
          id: line.id,
          key: line.key,
          ...(line.style ? { style: line.style } : {}),
        }));
      }
      appendColumn(nextColumn, preset.id);
    },
    [appendColumn, columnPresets]
  );

  const updateColumnLines = useCallback(
    (columnId: string, lines: Array<Record<string, unknown>> | undefined, commit: boolean) => {
      updateColumn(columnId, { lines }, commit);
    },
    [updateColumn]
  );

  const handleAddColumnLine = useCallback(
    (columnId: string) => {
      const column = columns.find((candidate) => candidate.id === columnId);
      if (!column) {
        return;
      }
      const existing = Array.isArray(column.lines) ? (column.lines as Array<Record<string, unknown>>) : [];
      updateColumnLines(
        columnId,
        [...existing, { id: createLocalId(), key: 'item.field' }],
        true
      );
    },
    [columns, updateColumnLines]
  );

  const handleRemoveColumnLine = useCallback(
    (columnId: string, lineId: string) => {
      const column = columns.find((candidate) => candidate.id === columnId);
      if (!column) {
        return;
      }
      const existing = Array.isArray(column.lines) ? (column.lines as Array<Record<string, unknown>>) : [];
      updateColumnLines(
        columnId,
        existing.filter((line) => String(line.id) !== lineId),
        true
      );
    },
    [columns, updateColumnLines]
  );

  const handleRemoveColumn = useCallback(
    (columnId: string) => updateColumns(columns.filter((column) => column.id !== columnId), true),
    [columns, updateColumns]
  );

  const handleMoveColumn = useCallback(
    (columnId: string, direction: -1 | 1) => {
      const index = columns.findIndex((column) => column.id === columnId);
      if (index < 0) {
        return;
      }
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= columns.length) {
        return;
      }
      const next = [...columns];
      const [moved] = next.splice(index, 1);
      if (!moved) {
        return;
      }
      next.splice(targetIndex, 0, moved);
      updateColumns(next, true);
    },
    [columns, updateColumns]
  );

  const applyTableBorderPreset = useCallback(
    (preset: BorderPreset) => {
      const patch: Array<[string, unknown]> =
        preset === 'list'
          ? [
              ['metadata.tableBorderPreset', 'list'],
              ['metadata.tableOuterBorder', false],
              ['metadata.tableRowDividers', true],
              ['metadata.tableColumnDividers', false],
            ]
          : preset === 'boxed'
            ? [
                ['metadata.tableBorderPreset', 'boxed'],
                ['metadata.tableOuterBorder', true],
                ['metadata.tableRowDividers', true],
                ['metadata.tableColumnDividers', false],
              ]
            : preset === 'grid'
              ? [
                  ['metadata.tableBorderPreset', 'grid'],
                  ['metadata.tableOuterBorder', true],
                  ['metadata.tableRowDividers', true],
                  ['metadata.tableColumnDividers', true],
                ]
              : preset === 'none'
                ? [
                    ['metadata.tableBorderPreset', 'none'],
                    ['metadata.tableOuterBorder', false],
                    ['metadata.tableRowDividers', false],
                    ['metadata.tableColumnDividers', false],
                  ]
                : [['metadata.tableBorderPreset', 'custom']];

      patch.forEach(([path, value], index) => {
        setNodeProp(node.id, path, value, index === patch.length - 1);
      });
    },
    [node.id, setNodeProp]
  );

  const tableHeaderFontWeight = (metadata as { tableHeaderFontWeight?: unknown }).tableHeaderFontWeight;
  const resolvedHeaderWeight =
    tableHeaderFontWeight === 'normal' ||
    tableHeaderFontWeight === 'medium' ||
    tableHeaderFontWeight === 'semibold' ||
    tableHeaderFontWeight === 'bold'
      ? tableHeaderFontWeight
      : 'semibold';

  const panelClass = 'rounded-lg border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-3 py-2.5 shadow-sm space-y-2';

  return (
    <div className="space-y-field">
      {/* Header with quick-add */}
      <div className="space-y-2">
        <div className="rounded-lg border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-3 py-2.5 shadow-sm space-y-2">
          <div>
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t('invoiceDesigner.tableEditor.sourceBinding.title', { defaultValue: 'Source binding' })}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('invoiceDesigner.tableEditor.sourceBinding.description', {
                defaultValue: 'Bind this table to a raw collection or the authored transforms output.',
              })}
            </p>
          </div>
          <CustomSelect
            showPlaceholderInDropdown={false}
            id="designer-table-source-binding"
            options={collectionBindingOptions}
            value={sourceBindingId}
            onValueChange={(value: string) => {
              // `setNodeProp(..., undefined)` is rejected by patchOps (non-json-value), which
              // would leave the preserved AST binding id in place and silently discard the
              // user's new selection on save — key removal must go through `unsetNodeProp`.
              unsetNodeProp(node.id, 'metadata.__astTableSourceBindingId', true);
              setNodeProp(node.id, 'metadata.collectionBindingKey', value, true);
            }}
            size="sm"
          />
        </div>

        <div className="flex items-center justify-between">
          <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
            {t('invoiceDesigner.tableEditor.columns.title', { defaultValue: 'Table columns' })}
          </p>
          <CreateButton
            id="designer-add-column"
            variant="outline"
            size="xs"
            onClick={handleAddColumn}
            label={t('invoiceDesigner.tableEditor.columns.add', { defaultValue: 'Add column' })}
          />
        </div>
        {!isGroupedTransformsOutput && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-slate-400 dark:text-slate-500 shrink-0">
              {t('invoiceDesigner.tableEditor.columns.quickAdd', { defaultValue: 'Quick add:' })}
            </span>
            {columnPresets.map((preset) => (
              <button
                key={preset.id}
                id={`designer-add-column-preset-${preset.id}`}
                type="button"
                className="inline-flex h-6 items-center rounded-md border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-2 text-[11px] font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-500 transition-colors"
                onClick={() => handleAddPresetColumn(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Table style */}
      <div className={panelClass}>
        <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
          {t('invoiceDesigner.tableEditor.style.title', { defaultValue: 'Table style' })}
        </p>
        <div className="grid grid-cols-2 gap-field">
          <div>
            <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
              {t('invoiceDesigner.tableEditor.style.borderPreset', { defaultValue: 'Border preset' })}
            </label>
            <CustomSelect
              showPlaceholderInDropdown={false}
              id="designer-table-border-preset"
              options={[
                { value: 'list', label: t('invoiceDesigner.tableEditor.borderPresets.list', { defaultValue: 'List' }) },
                { value: 'boxed', label: t('invoiceDesigner.tableEditor.borderPresets.boxed', { defaultValue: 'Boxed' }) },
                { value: 'grid', label: t('invoiceDesigner.tableEditor.borderPresets.grid', { defaultValue: 'Grid' }) },
                { value: 'none', label: t('invoiceDesigner.tableEditor.borderPresets.none', { defaultValue: 'None' }) },
                { value: 'custom', label: t('invoiceDesigner.tableEditor.borderPresets.custom', { defaultValue: 'Custom' }) },
              ]}
              value={resolvedBorderPreset}
              onValueChange={(value: string) => applyTableBorderPreset(value as BorderPreset)}
              size="sm"
            />
          </div>
          <div>
            <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
              {t('invoiceDesigner.tableEditor.style.headerWeight', { defaultValue: 'Header weight' })}
            </label>
            <CustomSelect
              showPlaceholderInDropdown={false}
              id="designer-table-header-weight"
              options={[
                { value: 'normal', label: t('invoiceDesigner.tableEditor.headerWeights.normal', { defaultValue: 'Normal' }) },
                { value: 'medium', label: t('invoiceDesigner.tableEditor.headerWeights.medium', { defaultValue: 'Medium' }) },
                { value: 'semibold', label: t('invoiceDesigner.tableEditor.headerWeights.semibold', { defaultValue: 'Semibold' }) },
                { value: 'bold', label: t('invoiceDesigner.tableEditor.headerWeights.bold', { defaultValue: 'Bold' }) },
              ]}
              value={resolvedHeaderWeight}
              onValueChange={(value: string) => setNodeProp(node.id, 'metadata.tableHeaderFontWeight', value, true)}
              size="sm"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-toolbar gap-y-1">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer">
            <input
              id="designer-table-border-outer"
              type="checkbox"
              className="rounded border-slate-300 dark:border-slate-600"
              checked={tableBorderConfig.outer}
              onChange={(event) => {
                setNodeProp(node.id, 'metadata.tableBorderPreset', 'custom', false);
                setNodeProp(node.id, 'metadata.tableOuterBorder', event.target.checked, true);
              }}
            />
            {t('invoiceDesigner.tableEditor.style.borderOuter', { defaultValue: 'Outer' })}
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer">
            <input
              id="designer-table-border-rows"
              type="checkbox"
              className="rounded border-slate-300 dark:border-slate-600"
              checked={tableBorderConfig.rowDividers}
              onChange={(event) => {
                setNodeProp(node.id, 'metadata.tableBorderPreset', 'custom', false);
                setNodeProp(node.id, 'metadata.tableRowDividers', event.target.checked, true);
              }}
            />
            {t('invoiceDesigner.tableEditor.style.borderRows', { defaultValue: 'Rows' })}
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer">
            <input
              id="designer-table-border-columns"
              type="checkbox"
              className="rounded border-slate-300 dark:border-slate-600"
              checked={tableBorderConfig.columnDividers}
              onChange={(event) => {
                setNodeProp(node.id, 'metadata.tableBorderPreset', 'custom', false);
                setNodeProp(node.id, 'metadata.tableColumnDividers', event.target.checked, true);
              }}
            />
            {t('invoiceDesigner.tableEditor.style.borderColumns', { defaultValue: 'Columns' })}
          </label>
        </div>
      </div>

      {/* Column list */}
      {columns.length === 0 && (
        <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[rgb(var(--color-background))] p-empty text-center text-xs text-slate-500 dark:text-slate-400">
          {t('invoiceDesigner.tableEditor.columns.empty', {
            defaultValue: 'No columns defined. Add at least one column.',
          })}
        </div>
      )}

      <div className="space-y-field">
        {columns.map((column, index) => (
          <div key={column.id} className="rounded-lg border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-3 py-2.5 shadow-sm space-y-1.5">
            <div className="flex items-center justify-between gap-1">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-medium text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                  {index + 1}
                </span>
                <button
                  type="button"
                  id={`designer-column-toggle-${column.id}`}
                  aria-expanded={expandedColumnId === column.id}
                  className="min-w-0 truncate text-left text-[11px] text-slate-600 dark:text-slate-300 hover:underline"
                  onClick={() => setExpandedColumnId((current) => (current === column.id ? null : column.id))}
                >
                  <span className="font-semibold">{column.header || t('invoiceDesigner.tableEditor.columns.itemLabel', { defaultValue: 'Column' })}</span>
                  <span className="text-slate-400">
                    {' · '}
                    {[column.key, column.type, asTrimmedString(readColumnInlineStyle(column).width)].filter(Boolean).join(' · ')}
                  </span>
                </button>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <Button
                  id={`designer-move-column-up-${column.id}`}
                  variant="outline"
                  size="icon"
                  aria-label={t('invoiceDesigner.tableEditor.columns.moveUp', {
                    defaultValue: 'Move {{column}} up',
                    column: column.header || column.id,
                  })}
                  disabled={index === 0}
                  className="h-6 w-6 text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                  onClick={() => handleMoveColumn(column.id, -1)}
                >
                  ↑
                </Button>
                <Button
                  id={`designer-move-column-down-${column.id}`}
                  variant="outline"
                  size="icon"
                  aria-label={t('invoiceDesigner.tableEditor.columns.moveDown', {
                    defaultValue: 'Move {{column}} down',
                    column: column.header || column.id,
                  })}
                  disabled={index === columns.length - 1}
                  className="h-6 w-6 text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                  onClick={() => handleMoveColumn(column.id, 1)}
                >
                  ↓
                </Button>
                <Button
                  id={`designer-remove-column-${column.id}`}
                  variant="outline"
                  size="icon"
                  aria-label={t('invoiceDesigner.tableEditor.columns.remove', {
                    defaultValue: 'Remove {{column}}',
                    column: column.header || column.id,
                  })}
                  className="h-6 w-6 text-slate-400 hover:text-destructive hover:bg-destructive/10"
                  onClick={() => handleRemoveColumn(column.id)}
                >
                  ×
                </Button>
              </div>
            </div>
            {/* Collapsed to one summary line; the full editor opens on demand. */}
            {expandedColumnId === column.id && (
              <>
            <div>
              <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
                {t('invoiceDesigner.tableEditor.columns.header', { defaultValue: 'Header' })}
              </label>
              <Input
                id={`column-header-${column.id}`}
                size="sm"
                containerClassName="w-full"
                value={column.header ?? ''}
                onChange={(event) => updateColumn(column.id, { header: event.target.value }, false)}
                onBlur={(event) => {
                  const header = event.target.value;
                  const ref = resolveAutoTranslation(header, column[TRANSLATION_OPT_OUT_KEY]);
                  updateColumn(column.id, ref ? { header: ref.defaultValue, __astHeaderI18n: ref } : { header }, true);
                }}
                placeholder={t('invoiceDesigner.tableEditor.columns.headerPlaceholder', { defaultValue: 'Header label' })}
                className="text-xs"
              />
              <StandardLabelControl
                domId={`column-header-translation-${column.id}`}
                translation={isColumnHeaderTranslatable(column) ? (column.__astHeaderI18n as TranslatableRef) : null}
                onUseStandardLabel={(ref) =>
                  updateColumn(column.id, { header: ref.defaultValue, __astHeaderI18n: ref, [TRANSLATION_OPT_OUT_KEY]: undefined }, true)
                }
                onUseFixedText={() => updateColumn(column.id, { __astHeaderI18n: undefined, [TRANSLATION_OPT_OUT_KEY]: true }, true)}
              />
            </div>
            <div>
              <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
                {t('invoiceDesigner.tableEditor.columns.bindingKey', { defaultValue: 'Binding key' })}
              </label>
              <Input
                id={`column-key-${column.id}`}
                size="sm"
                containerClassName="w-full"
                value={column.key ?? ''}
                onChange={(event) => updateColumn(column.id, { key: event.target.value }, false)}
                onBlur={(event) => updateColumn(column.id, { key: event.target.value }, true)}
                placeholder="item.field"
                className="text-xs font-code"
              />
              {bindingKeySuggestions.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {bindingKeySuggestions.slice(0, 8).map((suggestion) => (
                    <button
                      key={`${column.id}-${suggestion}`}
                      type="button"
                      className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                      onClick={() => updateColumn(column.id, { key: suggestion }, true)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {(() => {
              const hasLines = Array.isArray(column.lines) && (column.lines as Array<Record<string, unknown>>).length > 0;
              return (
                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
                      {t('invoiceDesigner.tableEditor.columns.stackedLines', { defaultValue: 'Stacked lines' })}
                    </label>
                    <div className="flex items-center gap-1">
                      <CreateButton
                        id={`add-stacked-line-${column.id}`}
                        type="button"
                        variant="outline"
                        size="xs"
                        className="min-h-0 gap-1 rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 [&_svg]:h-3 [&_svg]:w-3"
                        onClick={() => handleAddColumnLine(column.id)}
                        label={t('invoiceDesigner.tableEditor.columns.addLine', { defaultValue: 'Add line' })}
                      />
                      {hasLines && (
                        <button
                          id={`clear-stacked-lines-${column.id}`}
                          type="button"
                          className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                          onClick={() => updateColumnLines(column.id, undefined, true)}
                        >
                          {t('invoiceDesigner.tableEditor.columns.clearLines', { defaultValue: 'Single line' })}
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="mb-label text-[10px] text-slate-400 dark:text-slate-500">
                    {t('invoiceDesigner.tableEditor.columns.stackedLinesHint', {
                      defaultValue: 'Each non-empty line renders on its own row. When all lines are empty the column’s binding key above is shown.',
                    })}
                  </p>
                  {hasLines && (
                    <div className="space-y-fact">
                      {(column.lines as Array<Record<string, unknown>>).map((line, lineIndex) => {
                        const lineId = String(line.id);
                        return (
                          <div key={lineId} className="flex items-center gap-1">
                            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-medium text-slate-400 tabular-nums">
                              {lineIndex + 1}
                            </span>
                            <Input
                              id={`column-line-key-${column.id}-${lineId}`}
                              size="sm"
                              containerClassName="w-full"
                              value={asTrimmedString(line.key)}
                              onChange={(event) => {
                                const next = (column.lines as Array<Record<string, unknown>>).map((entry) =>
                                  String(entry.id) === lineId ? { ...entry, key: event.target.value } : entry
                                );
                                updateColumnLines(column.id, next, false);
                              }}
                              onBlur={(event) => {
                                const next = (column.lines as Array<Record<string, unknown>>).map((entry) =>
                                  String(entry.id) === lineId ? { ...entry, key: event.target.value } : entry
                                );
                                updateColumnLines(column.id, next, true);
                              }}
                              placeholder="item.field"
                              className="text-xs font-code"
                            />
                            <button
                              id={`remove-stacked-line-${column.id}-${lineId}`}
                              type="button"
                              aria-label={t('invoiceDesigner.tableEditor.columns.removeLine', {
                                defaultValue: 'Remove line {{index}}',
                                index: lineIndex + 1,
                              })}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:text-destructive hover:bg-destructive/10"
                              onClick={() => handleRemoveColumnLine(column.id, lineId)}
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}
            <ValueLabelsEditor
              domId={`column-${column.id}`}
              valueLabels={column.valueLabels as Record<string, TemplateI18nText> | undefined}
              suggestions={suggestValueLabels(column.key)}
              onChange={(next) => updateColumn(column.id, { valueLabels: next }, true)}
            />
            <div className="grid grid-cols-2 gap-field">
              <div>
                <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
                  {t('invoiceDesigner.tableEditor.columns.type', { defaultValue: 'Type' })}
                </label>
                <CustomSelect
                  showPlaceholderInDropdown={false}
                  id={`column-type-${column.id}`}
                  options={[
                    { value: 'text', label: t('invoiceDesigner.tableEditor.columnTypes.text', { defaultValue: 'Text' }) },
                    { value: 'number', label: t('invoiceDesigner.tableEditor.columnTypes.number', { defaultValue: 'Number' }) },
                    { value: 'currency', label: t('invoiceDesigner.tableEditor.columnTypes.currency', { defaultValue: 'Currency' }) },
                    { value: 'date', label: t('invoiceDesigner.tableEditor.columnTypes.date', { defaultValue: 'Date' }) },
                  ]}
                  value={column.type ?? 'text'}
                  onValueChange={(value: string) => updateColumn(column.id, { type: value }, true)}
                  size="sm"
                />
              </div>
              <div>
                <label className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label">
                  {t('invoiceDesigner.tableEditor.columns.align', { defaultValue: 'Align' })}
                </label>
                <CustomSelect
                  showPlaceholderInDropdown={false}
                  id={`column-align-${column.id}`}
                  options={[
                    { value: 'default', label: t('invoiceDesigner.tableEditor.columnAlign.default', { defaultValue: 'Default' }) },
                    { value: 'left', label: t('invoiceDesigner.tableEditor.columnAlign.left', { defaultValue: 'Left' }) },
                    { value: 'center', label: t('invoiceDesigner.tableEditor.columnAlign.center', { defaultValue: 'Center' }) },
                    { value: 'right', label: t('invoiceDesigner.tableEditor.columnAlign.right', { defaultValue: 'Right' }) },
                  ]}
                  value={asTrimmedString(readColumnInlineStyle(column).textAlign) || 'default'}
                  onValueChange={(value: string) =>
                    updateColumn(column.id, withColumnInlineStyle(column, 'textAlign', value === 'default' ? undefined : value), true)
                  }
                  size="sm"
                />
              </div>
              <div className="col-span-2">
                <label
                  htmlFor={`column-width-${column.id}`}
                  className="text-[10px] font-medium text-slate-500 dark:text-slate-400 block mb-label"
                >
                  {t('invoiceDesigner.tableEditor.columns.width', { defaultValue: 'Width' })}
                </label>
                <Input
                  id={`column-width-${column.id}`}
                  key={`column-width-${column.id}-${asTrimmedString(readColumnInlineStyle(column).width)}`}
                  size="sm"
                  containerClassName="w-full"
                  defaultValue={asTrimmedString(readColumnInlineStyle(column).width)}
                  placeholder={t('invoiceDesigner.tableEditor.columns.widthPlaceholder', { defaultValue: 'auto | 50% | 120px' })}
                  onBlur={(event) =>
                    updateColumn(column.id, withColumnInlineStyle(column, 'width', normalizeColumnWidthInput(event.target.value)), true)
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      updateColumn(
                        column.id,
                        withColumnInlineStyle(column, 'width', normalizeColumnWidthInput(event.currentTarget.value)),
                        true
                      );
                    }
                  }}
                  className="text-xs tabular-nums"
                />
              </div>
            </div>
              </>
            )}
          </div>
        ))}
      </div>

      {/* Collapsible key reference */}
      <details className="text-[11px]">
        <summary className="text-slate-500 dark:text-slate-400 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-300 py-1">
          {t('invoiceDesigner.tableEditor.reference.title', { defaultValue: 'Field key reference' })}
        </summary>
        <div className="mt-fact space-y-0.5">
          {bindingKeySuggestions.map((suggestion) => (
            <div
              key={`binding-${suggestion}`}
              className="flex items-center justify-between rounded px-2 py-0.5 bg-slate-50 dark:bg-[rgb(var(--color-background))]"
            >
              <Code className="text-[11px] text-slate-600 dark:text-slate-400">{suggestion}</Code>
              <span className="text-[10px] text-slate-400 dark:text-slate-500">
                {suggestion.startsWith('item.aggregates.')
                  ? t('invoiceDesigner.tableEditor.reference.transformAggregate', { defaultValue: 'Transform aggregate' })
                  : suggestion === 'item.key'
                    ? t('invoiceDesigner.tableEditor.reference.groupedRowKey', { defaultValue: 'Grouped row key' })
                    : suggestion === 'item.items'
                      ? t('invoiceDesigner.tableEditor.reference.groupedRowItems', { defaultValue: 'Grouped row items' })
                      : t('invoiceDesigner.tableEditor.reference.availableBinding', { defaultValue: 'Available binding' })}
              </span>
            </div>
          ))}
          {!isGroupedTransformsOutput &&
            columnPresets.map((preset) => (
              <div key={`legend-${preset.id}`} className="flex items-center justify-between rounded px-2 py-0.5 bg-slate-50 dark:bg-[rgb(var(--color-background))]">
                <Code className="text-[11px] text-slate-600 dark:text-slate-400">{preset.key}</Code>
                <span className="text-[10px] text-slate-400 dark:text-slate-500">{preset.description}</span>
              </div>
            ))}
        </div>
      </details>
    </div>
  );
};
