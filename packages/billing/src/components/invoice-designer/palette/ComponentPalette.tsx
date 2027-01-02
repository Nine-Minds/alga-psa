/* eslint-disable custom-rules/no-feature-to-feature-imports -- Invoice designer palette uses shared expression-authoring utilities to enumerate available template fields */
import React, { useMemo, useState } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { type SharedExpressionPathOption } from '@alga-psa/workflows/expression-authoring';
import { COMPONENT_CATALOG, ComponentDefinition } from '../constants/componentCatalog';
import { LAYOUT_PRESETS } from '../constants/presets';
import { OutlineView } from './OutlineView';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import clsx from 'clsx';
import { useInvoiceDesignerStore } from '../state/designerStore';
import { resolveDesignerDocumentKind } from '../utils/documentKind';
import { type InvoiceFieldCategory } from '../fields/fieldCatalog';
import { buildDocumentExpressionPathOptions, describeBindingOption } from '../fields/documentBindingCatalog';
import { designerLabelFallback, designerFieldTranslationKey } from '../fields/fieldTranslationKey';
import { getNodeName } from '../utils/nodeProps';

interface PaletteProps {
  onSearch?: (query: string) => void;
  /** `after` asks to place the block after the selection even when a container is selected. */
  onInsertComponent?: (componentType: ComponentDefinition['type'], options?: { after?: boolean }) => void;
  onInsertPreset?: (presetId: string) => void;
  onInsertTemplateVariable?: (bindingPath: string) => void;
}

const groupByCategory = (components: ComponentDefinition[]) => {
  return components.reduce<Record<string, ComponentDefinition[]>>((acc, component) => {
    if (!acc[component.category]) {
      acc[component.category] = [];
    }
    acc[component.category].push(component);
    return acc;
  }, {});
};

const paletteGroups = groupByCategory(COMPONENT_CATALOG);

// Work tags are fixed-size labels composed onto sheets by the label batch
// pipeline, so a page break has nothing to break.
const LABEL_HIDDEN_COMPONENT_TYPES = new Set<ComponentDefinition['type']>(['page-break']);

type TemplateVariableOption = {
  path: string;
  label: string;
  category: InvoiceFieldCategory;
  description: string;
};

const toTemplateVariableOption = (option: SharedExpressionPathOption): TemplateVariableOption | null => {
  const described = describeBindingOption(option);
  if (!described) return null;
  return { path: option.path, ...described };
};

const groupTemplateVariablesByCategory = (variables: TemplateVariableOption[]) =>
  variables.reduce<Record<InvoiceFieldCategory, TemplateVariableOption[]>>((acc, variable) => {
    if (!acc[variable.category]) {
      acc[variable.category] = [] as TemplateVariableOption[];
    }
    acc[variable.category].push(variable);
    return acc;
  }, {} as Record<InvoiceFieldCategory, TemplateVariableOption[]>);

type PaletteDragData =
  | {
      source: 'component';
      componentType: ComponentDefinition['type'];
    }
  | {
      source: 'preset';
      presetId: string;
    };

interface CompactPaletteRowProps {
  draggableId: string;
  draggableData: PaletteDragData;
  label: string;
  description: string;
  icon: string;
  dataComponentType?: string;
  addAutomationId?: string;
  addAriaLabel?: string;
  onAdd?: (options: { after: boolean }) => void;
}

const CompactPaletteRow: React.FC<CompactPaletteRowProps> = ({
  draggableId,
  draggableData,
  label,
  description,
  icon,
  dataComponentType,
  addAutomationId,
  addAriaLabel,
  onAdd,
}) => {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: draggableId,
    data: draggableData,
  });

  return (
    <div
      ref={setNodeRef}
      className={clsx(
        'group w-full cursor-grab active:cursor-grabbing rounded border p-inset transition-colors',
        isDragging
          ? 'opacity-60 border-dashed border-slate-300 dark:border-slate-600 bg-white dark:bg-[rgb(var(--color-card))]'
          : 'border-slate-200 dark:border-slate-600 bg-white dark:bg-[rgb(var(--color-card))] hover:bg-blue-50/40 dark:hover:bg-blue-900/20 hover:border-blue-200 dark:hover:border-blue-700 focus-within:bg-blue-50/40 dark:focus-within:bg-blue-900/20 focus-within:border-blue-300 dark:focus-within:border-blue-700'
      )}
      data-component-type={dataComponentType}
      {...listeners}
      {...attributes}
      title={description}
    >
      <div className="flex items-center justify-between gap-toolbar">
        <div className="min-w-0 flex flex-1 items-center gap-toolbar">
          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded bg-slate-100 dark:bg-slate-700 text-[9px] font-semibold text-slate-600 dark:text-slate-300">
            {icon}
          </span>
          <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">{label}</span>
          <span className="hidden truncate text-[10px] text-slate-400 group-hover:inline">{description}</span>
        </div>
        {onAdd && (
          <button
            type="button"
            id={addAutomationId}
            className="h-5 w-5 shrink-0 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-[11px] font-semibold leading-none text-slate-600 dark:text-slate-400 transition-colors hover:bg-slate-100 dark:hover:bg-slate-700 group-hover:border-blue-400 group-hover:bg-blue-50 dark:group-hover:bg-blue-900/30 group-hover:text-blue-700 dark:group-hover:text-blue-400 group-focus-within:border-blue-400 group-focus-within:bg-blue-50 dark:group-focus-within:bg-blue-900/30 group-focus-within:text-blue-700 dark:group-focus-within:text-blue-400"
            data-automation-id={addAutomationId}
            aria-label={addAriaLabel}
            title={addAriaLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onAdd({ after: event.shiftKey });
            }}
          >
            +
          </button>
        )}
      </div>
    </div>
  );
};

interface TemplateVariableRowProps {
  option: TemplateVariableOption;
  onInsert?: (bindingPath: string) => void;
}

const TemplateVariableRow: React.FC<TemplateVariableRowProps> = ({ option, onInsert }) => {
  const { t } = useTranslation('msp/invoicing');
  const token = `{{${option.path}}}`;
  const automationKey = option.path.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const translatedLabel = t(designerFieldTranslationKey(option.path, 'label'), { defaultValue: designerLabelFallback(option.label) });
  const translatedDescription = t(designerFieldTranslationKey(option.path, 'description'), { defaultValue: option.description, path: option.path });
  return (
    <button
      id={`designer-template-variable-${automationKey}`}
      type="button"
      className={clsx(
        'w-full rounded border px-inset-x py-list-row text-left transition-colors',
        'border-slate-200 dark:border-slate-600 bg-white dark:bg-[rgb(var(--color-card))]',
        'hover:bg-blue-50/40 dark:hover:bg-blue-900/20 hover:border-blue-200 dark:hover:border-blue-700',
        'focus:outline-none focus:ring-2 focus:ring-blue-500/40'
      )}
      onClick={() => onInsert?.(option.path)}
      title={translatedDescription}
      data-automation-id={`designer-template-variable-${automationKey}`}
    >
      <div className="flex items-center justify-between gap-toolbar">
        <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">{translatedLabel}</span>
        <span className="shrink-0 rounded bg-slate-100 px-fact py-title text-[10px] font-code text-slate-600 dark:bg-slate-700 dark:text-slate-300">
          {token}
        </span>
      </div>
      <p className="mt-fact text-[10px] text-slate-500 dark:text-slate-400">{translatedDescription}</p>
    </button>
  );
};

export const ComponentPalette: React.FC<PaletteProps> = ({
  onInsertComponent,
  onInsertPreset,
  onInsertTemplateVariable,
}) => {
  const { t } = useTranslation('msp/invoicing');
  const nodes = useInvoiceDesignerStore((state) => state.nodes);
  const documentKind = useMemo(() => resolveDesignerDocumentKind(nodes), [nodes]);
  const [activeTab, setActiveTab] = useState<'blocks' | 'presets' | 'fields'>('blocks');
  const selectedNodeId = useInvoiceDesignerStore((state) => state.selectedNodeId);
  const insertPlacement = useInvoiceDesignerStore((state) => state.insertPlacement);
  const setInsertPlacement = useInvoiceDesignerStore((state) => state.setInsertPlacement);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((node) => node.id === selectedNodeId) ?? null : null),
    [nodes, selectedNodeId]
  );
  const selectedIsContainer = Boolean(
    selectedNode && selectedNode.type !== 'page' && selectedNode.type !== 'document' && selectedNode.allowedChildren.length > 0
  );
  const selectedName = selectedNode ? getNodeName(selectedNode) || selectedNode.type : '';
  const insertTargetDescription = !selectedNode || selectedNode.type === 'page' || selectedNode.type === 'document'
    ? t('designer.palette.insertTarget.page', { defaultValue: 'New blocks go at the end of the page.' })
    : selectedIsContainer && insertPlacement === 'inside'
      ? t('designer.palette.insertTarget.inside', { defaultValue: 'New blocks go inside {{name}}.', name: selectedName })
      : t('designer.palette.insertTarget.after', { defaultValue: 'New blocks go right after {{name}}.', name: selectedName });
  const [searchQuery, setSearchQuery] = useState('');

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const kindPaletteGroups = useMemo<Record<string, ComponentDefinition[]>>(() => {
    if (documentKind !== 'work-tag') {
      return paletteGroups;
    }
    return groupByCategory(COMPONENT_CATALOG.filter((component) => !LABEL_HIDDEN_COMPONENT_TYPES.has(component.type)));
  }, [documentKind]);

  const filteredPaletteGroups = useMemo<Record<string, ComponentDefinition[]>>(() => {
    if (!normalizedQuery) {
      return kindPaletteGroups;
    }
    return Object.entries(kindPaletteGroups).reduce<Record<string, ComponentDefinition[]>>((acc, [category, components]) => {
      const filtered = components.filter((component) => {
        const haystack = `${component.label} ${component.description}`.toLowerCase();
        return haystack.includes(normalizedQuery);
      });
      if (filtered.length > 0) {
        acc[category] = filtered;
      }
      return acc;
    }, {});
  }, [normalizedQuery, kindPaletteGroups]);

  const filteredPresets = useMemo(() => {
    return LAYOUT_PRESETS.filter((preset) =>
      (!preset.documentKind || preset.documentKind === documentKind) &&
      `${preset.label} ${preset.description}`.toLowerCase().includes(normalizedQuery)
    );
  }, [normalizedQuery, documentKind]);

  const templateVariableGroups = useMemo(() => {
    const pathOptions = buildDocumentExpressionPathOptions({
      mode: 'template',
      includeRootPaths: false,
      documentKind,
    });

    const variables = pathOptions
      .map(toTemplateVariableOption)
      .filter((option): option is TemplateVariableOption => option !== null);

    return groupTemplateVariablesByCategory(variables);
  }, [documentKind]);

  const filteredTemplateVariableGroups = useMemo<Record<string, TemplateVariableOption[]>>(() => {
    if (!normalizedQuery) {
      return templateVariableGroups;
    }
    return Object.entries(templateVariableGroups).reduce<Record<string, TemplateVariableOption[]>>(
      (acc, [category, variables]) => {
        const filtered = variables.filter((option) => {
          const label = t(designerFieldTranslationKey(option.path, 'label'), { defaultValue: designerLabelFallback(option.label) });
          const description = t(designerFieldTranslationKey(option.path, 'description'), { defaultValue: option.description, path: option.path });
          const haystack = `${label} ${option.path} ${description}`.toLowerCase();
          return haystack.includes(normalizedQuery);
        });
        if (filtered.length > 0) {
          acc[category] = filtered;
        }
        return acc;
      },
      {}
    );
  }, [normalizedQuery, templateVariableGroups, t]);

  return (
    <div className="flex flex-col h-full min-h-0 border-r border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-card))]">
      <div className="border-b border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] p-inset">
        <div className="flex gap-toolbar">
          <button
            className={clsx(
              'pb-line text-[11px] font-semibold tracking-wide border-b-2 transition-colors',
              activeTab === 'blocks' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'
            )}
            onClick={() => setActiveTab('blocks')}
          >
            {t('designer.palette.tabs.blocks', { defaultValue: 'BLOCKS' })}
          </button>
          <button
            className={clsx(
              'pb-line text-[11px] font-semibold tracking-wide border-b-2 transition-colors',
              activeTab === 'presets' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'
            )}
            onClick={() => setActiveTab('presets')}
          >
            {t('designer.palette.tabs.presets', { defaultValue: 'PRESETS' })}
          </button>
          <button
            className={clsx(
              'pb-line text-[11px] font-semibold tracking-wide border-b-2 transition-colors',
              activeTab === 'fields' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'
            )}
            onClick={() => setActiveTab('fields')}
          >
            {t('designer.palette.tabs.fields', { defaultValue: 'FIELDS' })}
          </button>
        </div>
        <input
          type="text"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          className="mt-head h-control w-full rounded border border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-[rgb(var(--color-background))] px-control-x text-xs text-slate-700 dark:text-slate-300 outline-none focus:border-blue-400"
          placeholder={
            activeTab === 'blocks'
              ? t('designer.palette.search.blocks', { defaultValue: 'Search blocks...' })
              : activeTab === 'presets'
                ? t('designer.palette.search.presets', { defaultValue: 'Search presets...' })
                : t('designer.palette.search.fields', { defaultValue: 'Search fields...' })
          }
          data-automation-id="designer-palette-search"
        />
      </div>
      
      {/* The list keeps a floor of its own: in a short palette (a layout editor fitted to a
          small window) the outline below yields its space rather than squeezing the list,
          and the + buttons stay on screen. */}
      <div className="flex-1 min-h-[7rem] overflow-y-auto" data-automation-id="designer-palette-list-pane">
        {activeTab === 'blocks' ? (
          <div className="px-inset-x py-list-row space-y-head">
            <div
              className="rounded border border-slate-200 dark:border-slate-600 bg-white dark:bg-[rgb(var(--color-card))] p-inset space-y-fact"
              data-automation-id="designer-palette-insert-target"
            >
              <p className="text-[11px] text-slate-600 dark:text-slate-300" aria-live="polite">{insertTargetDescription}</p>
              {selectedIsContainer && (
                <div className="grid grid-cols-2 gap-toolbar" role="radiogroup" aria-label={t('designer.palette.insertTarget.label', { defaultValue: 'Where new blocks go' })}>
                  {(['inside', 'after'] as const).map((placement) => (
                    <button
                      key={placement}
                      type="button"
                      role="radio"
                      aria-checked={insertPlacement === placement}
                      id={`designer-insert-placement-${placement}`}
                      className={clsx(
                        'h-control rounded border text-[11px] transition-colors',
                        insertPlacement === placement
                          ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                          : 'border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                      )}
                      onClick={() => setInsertPlacement(placement)}
                    >
                      {placement === 'inside'
                        ? t('designer.palette.insertTarget.insideOption', { defaultValue: 'Inside it' })
                        : t('designer.palette.insertTarget.afterOption', { defaultValue: 'After it' })}
                    </button>
                  ))}
                </div>
              )}
              {selectedIsContainer && insertPlacement === 'inside' && (
                <p className="text-[10px] text-slate-400 dark:text-slate-500">
                  {t('designer.palette.insertTarget.shiftHint', { defaultValue: 'Shift+click + to add after it instead.' })}
                </p>
              )}
            </div>
            {Object.entries(filteredPaletteGroups).map(([category, components]) => (
              <section key={category}>
                <h4 className="px-fact pb-fact text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {t(`designer.palette.categories.${category.toLowerCase()}`, { defaultValue: category })}
                </h4>
                {components.map((component) => {
                  const translatedLabel = t(`designer.blocks.${component.type}.label`, { defaultValue: component.label });
                  return (
                    <CompactPaletteRow
                      key={component.type}
                      draggableId={`component-${component.type}`}
                      draggableData={{ source: 'component', componentType: component.type }}
                      label={translatedLabel}
                      description={t(`designer.blocks.${component.type}.description`, { defaultValue: component.description })}
                      icon={component.category.charAt(0)}
                      dataComponentType={component.type}
                      addAutomationId={`designer-palette-add-${component.type}`}
                      addAriaLabel={t('designer.palette.addAriaLabel', { defaultValue: 'Add {{label}}', label: translatedLabel })}
                      onAdd={onInsertComponent ? ({ after }) => onInsertComponent(component.type, { after }) : undefined}
                    />
                  );
                })}
              </section>
            ))}
            {Object.keys(filteredPaletteGroups).length === 0 && (
              <p className="px-fact text-xs text-slate-500">{t('designer.palette.noBlocksMatch', { defaultValue: 'No blocks match this search.' })}</p>
            )}
          </div>
        ) : activeTab === 'presets' ? (
          <div className="px-inset-x py-list-row">
            <div className="rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-900/20 p-inset shadow-[inset_3px_0_0_0_rgb(59,130,246)]">
              <p className="mb-title px-fact text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
                {t('designer.palette.presets.sectionTitle', { defaultValue: 'Macro templates' })}
              </p>
              <p className="mb-head px-fact text-[11px] text-blue-700/80 dark:text-blue-400/80">{t('designer.palette.presets.sectionDescription', { defaultValue: 'Preset bundles for common invoice sections.' })}</p>
              <div className="space-y-fact">
                {filteredPresets.map((preset) => {
                  const translatedLabel = t(`designer.presets.${preset.id}.label`, { defaultValue: preset.label });
                  return (
                    <CompactPaletteRow
                      key={preset.id}
                      draggableId={`preset-${preset.id}`}
                      draggableData={{ source: 'preset', presetId: preset.id }}
                      label={translatedLabel}
                      description={t(`designer.presets.${preset.id}.description`, { defaultValue: preset.description })}
                      icon="P"
                      addAutomationId={`designer-palette-add-preset-${preset.id}`}
                      addAriaLabel={t('designer.palette.addAriaLabel', { defaultValue: 'Add {{label}}', label: translatedLabel })}
                      onAdd={onInsertPreset ? () => onInsertPreset(preset.id) : undefined}
                    />
                  );
                })}
                {filteredPresets.length === 0 && (
                  <p className="px-fact text-xs text-blue-700/80">{t('designer.palette.noPresetsMatch', { defaultValue: 'No presets match this search.' })}</p>
                )}
              </div>
            </div>
          </div>
        ) : activeTab === 'fields' ? (
          <div className="px-inset-x py-list-row space-y-head">
            <p className="px-fact text-[11px] text-slate-500 dark:text-slate-400">
              {t('designer.palette.fields.insertHint', { defaultValue: 'Click a field to insert into the focused text input.' })}
            </p>
            {Object.entries(filteredTemplateVariableGroups).map(([category, variables]) => (
              <section key={category}>
                <h4 className="px-fact pb-fact text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {t(`designer.palette.fields.categories.${category.toLowerCase().replace(/\s+/g, '-')}`, { defaultValue: designerLabelFallback(category) })}
                </h4>
                <div className="space-y-fact">
                  {variables.map((option) => (
                    <TemplateVariableRow
                      key={option.path}
                      option={option}
                      onInsert={onInsertTemplateVariable}
                    />
                  ))}
                </div>
              </section>
            ))}
            {Object.keys(filteredTemplateVariableGroups).length === 0 && (
              <p className="px-fact text-xs text-slate-500">{t('designer.palette.noFieldsMatch', { defaultValue: 'No fields match this search.' })}</p>
            )}
          </div>
        ) : null}
      </div>
      {/* The outline stays visible while adding blocks: select a target here, then press +.
          It asks for 42% of the palette but can give all of it back (min-h-0): a short
          palette splits in favour of the block list, which keeps the floor above. */}
      <div
        className={clsx(
          'flex flex-col border-t border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))]',
          outlineOpen ? 'h-[42%] min-h-0' : ''
        )}
        data-automation-id="designer-palette-outline-pane"
      >
        <button
          type="button"
          id="designer-outline-toggle"
          aria-expanded={outlineOpen}
          className="flex shrink-0 items-center justify-between px-inset-x py-list-row text-[11px] font-semibold tracking-wide text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          onClick={() => setOutlineOpen((open) => !open)}
        >
          <span>{t('designer.palette.tabs.outline', { defaultValue: 'OUTLINE' })}</span>
          <span aria-hidden>{outlineOpen ? '▾' : '▸'}</span>
        </button>
        {outlineOpen && (
          <div className="flex min-h-0 flex-1 flex-col">
            <OutlineView />
          </div>
        )}
      </div>
    </div>
  );
};
