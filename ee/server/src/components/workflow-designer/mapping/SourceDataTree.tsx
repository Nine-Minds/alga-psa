'use client';

import React, { useState, useMemo, useCallback } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { ChevronRight, ChevronDown, Package, Variable, Hash, ToggleLeft, List, Braces, FileText, AlertTriangle, Tag } from 'lucide-react';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import {
  TypeCompatibility,
  getTypeCompatibility,
  getCompatibilityClasses,
  getCompatibilityLabel
} from './typeCompatibility';

/**
 * Schema field structure for tree display
 */
export interface DataField {
  name: string;
  path: string;
  type: string;
  description?: string;
  required?: boolean;
  nullable?: boolean;
  children?: DataField[];
  source: 'payload' | 'vars' | 'meta' | 'error' | 'forEach';
  stepName?: string; // For vars - which step produced this
}

/**
 * Data context passed to the tree
 */
export interface DataTreeContext {
  payload: DataField[];
  vars: Array<{
    stepId: string;
    stepName: string;
    saveAs: string;
    fields: DataField[];
  }>;
  meta: DataField[];
  error: DataField[];
  forEach?: {
    itemVar: string;
    indexVar: string;
    itemType?: string;
    /** The loop's items expression, used to preview with its first item. */
    itemsExpr?: string;
  };
}

export interface SourceDataTreeProps {
  /**
   * Available data context
   */
  context: DataTreeContext;

  /**
   * Callback when a field is selected
   */
  onSelectField: (path: string) => void;

  /**
   * Currently selected path (for highlighting)
   */
  selectedPath?: string;

  /**
   * Whether the tree is disabled
   */
  disabled?: boolean;

  /**
   * Maximum height for scrollable container
   */
  maxHeight?: string;

  /**
   * Fixed height for the full tree container (enables aligned column heights)
   */
  height?: string;

  /**
   * §19.1 - Target field type for compatibility highlighting
   * When set, source fields will be color-coded by compatibility
   */
  targetType?: string;

  /**
   * Compact mode for inline reference browsing.
   */
  compact?: boolean;
}

// Type icons by field type
const getTypeIcon = (type: string) => {
  switch (type.toLowerCase()) {
    case 'string':
      return <FileText className="w-3.5 h-3.5 text-emerald-600" />;
    case 'number':
    case 'integer':
      return <Hash className="w-3.5 h-3.5 text-blue-600" />;
    case 'boolean':
      return <ToggleLeft className="w-3.5 h-3.5 text-purple-600" />;
    case 'array':
      return <List className="w-3.5 h-3.5 text-orange-600" />;
    case 'object':
      return <Braces className="w-3.5 h-3.5 text-gray-600" />;
    default:
      return <Variable className="w-3.5 h-3.5 text-gray-400" />;
  }
};

// Source icons by category
const getSourceIcon = (source: DataField['source']) => {
  switch (source) {
    case 'payload':
      return <Package className="w-4 h-4 text-indigo-600" />;
    case 'vars':
      return <Variable className="w-4 h-4 text-green-600" />;
    case 'meta':
      return <Tag className="w-4 h-4 text-gray-600" />;
    case 'error':
      return <AlertTriangle className="w-4 h-4 text-red-600" />;
    case 'forEach':
      return <List className="w-4 h-4 text-orange-600" />;
    default:
      return null;
  }
};

/**
 * Individual tree node component
 */
const TreeNode: React.FC<{
  field: DataField;
  depth: number;
  onSelect: (path: string) => void;
  selectedPath?: string;
  disabled?: boolean;
  searchQuery?: string;
  targetType?: string;
}> = ({
  field,
  depth,
  onSelect,
  selectedPath,
  disabled,
  searchQuery,
  targetType,
}) => {
  const { t } = useTranslation('msp/workflows');
  const [expanded, setExpanded] = useState(depth < 2);
  const hasChildren = field.children && field.children.length > 0;
  const isSelected = selectedPath === field.path;
  const isLeaf = !hasChildren;

  // §19.1 - Calculate type compatibility if target type is specified
  const compatibility = useMemo(() => {
    if (!targetType || !field.type) return null;
    return getTypeCompatibility(field.type, targetType);
  }, [field.type, targetType]);

  const compatClasses = compatibility ? getCompatibilityClasses(compatibility) : null;

  // Check if this node or any children match the search
  const matchesSearch = useCallback((f: DataField, query: string): boolean => {
    if (!query) return true;
    const q = query.toLowerCase();
    if (f.name.toLowerCase().includes(q)) return true;
    if (f.path.toLowerCase().includes(q)) return true;
    if (f.description?.toLowerCase().includes(q)) return true;
    return f.children?.some(c => matchesSearch(c, query)) ?? false;
  }, []);

  const visible = !searchQuery || matchesSearch(field, searchQuery);
  if (!visible) return null;

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    onSelect(field.path);
  };

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    setExpanded(!expanded);
  };

  // §19.1 - Determine if field should be dimmed based on compatibility
  const isDimmed = targetType && compatibility === TypeCompatibility.INCOMPATIBLE;

  return (
    <div className="select-none">
      <div
        onClick={handleClick}
        className={`
          flex items-center gap-toolbar py-fact px-inset-x rounded cursor-pointer group
          ${isSelected ? 'bg-primary-100 text-primary-800' : 'hover:bg-gray-100'}
          ${disabled ? 'opacity-50 cursor-not-allowed' : ''}
          ${isDimmed ? 'opacity-40' : ''}
        `}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        title={field.description || field.path}
      >
        {/* Expand/collapse toggle */}
        {hasChildren ? (
          <Button
            id={`source-field-toggle-${field.path}`}
            onClick={handleToggle}
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
          >
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-gray-500" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-gray-500" />
            )}
          </Button>
        ) : (
          <span className="w-control-xs shrink-0" />
        )}

        {/* Type icon */}
        {getTypeIcon(field.type)}

        {/* Field name */}
        <span className="text-sm font-medium text-gray-800 flex-1 truncate">
          {field.name}
        </span>

        {/* Type badge */}
        <span className="text-xs text-gray-400 hidden group-hover:inline">
          {field.type}
        </span>

        {/* §19.1 - Type compatibility badge */}
        {isLeaf && targetType && compatibility && (
          <Badge size="sm"
            className={`border-transparent ${compatClasses?.bg || ''} ${compatClasses?.text || ''}`}
            title={getCompatibilityLabel(compatibility, t)}
          >
            {compatibility === TypeCompatibility.EXACT ? '✓' :
             compatibility === TypeCompatibility.COERCIBLE ? '~' :
             compatibility === TypeCompatibility.INCOMPATIBLE ? '✗' : '?'}
          </Badge>
        )}

        {/* Required indicator */}
        {field.required && (
          <span className="text-destructive text-xs">*</span>
        )}

        {/* Nullable indicator */}
        {field.nullable && (
          <Badge className="text-[10px] bg-gray-100 text-gray-500">?</Badge>
        )}

      </div>

      {/* Children */}
      {hasChildren && expanded && (
        <div>
          {field.children!.map((child) => (
            <TreeNode
              key={child.path}
              field={child}
              depth={depth + 1}
              onSelect={onSelect}
              selectedPath={selectedPath}
              disabled={disabled}
              searchQuery={searchQuery}
              targetType={targetType}
            />
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * Section header for grouping data sources
 */
const SectionHeader: React.FC<{
  title: string;
  icon: React.ReactNode;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}> = ({ title, icon, count, expanded, onToggle }) => (
  <Button
    id={`source-section-toggle-${title}`}
    onClick={onToggle}
    variant="ghost"
    size="row"
    className="bg-gray-50 font-normal"
  >
    {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
    {icon}
    <span className="text-sm font-semibold text-gray-700 flex-1">{title}</span>
    <Badge className="text-xs bg-gray-200 text-gray-600">{count}</Badge>
  </Button>
);

/**
 * SourceDataTree component
 *
 * Visual tree browser for available workflow data context.
 * Shows payload fields, vars from previous steps, meta fields,
 * and error fields with expandable/collapsible tree structure.
 */
export const SourceDataTree: React.FC<SourceDataTreeProps> = ({
  context,
  onSelectField,
  selectedPath,
  disabled,
  maxHeight = '400px',
  height,
  targetType,
  compact = false,
}) => {
  const { t } = useTranslation('msp/workflows');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedSections, setExpandedSections] = useState({
    payload: true,
    vars: true,
    meta: false,
    error: false,
    forEach: true
  });

  const toggleSection = (section: keyof typeof expandedSections) => {
    setExpandedSections(prev => ({ ...prev, [section]: !prev[section] }));
  };

  const countFields = (fields: DataField[]): number => {
    return fields.reduce((acc, f) => acc + 1 + (f.children ? countFields(f.children) : 0), 0);
  };

  return (
    <div
      className="border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-lg bg-white dark:bg-[rgb(var(--color-card))] flex flex-col"
      style={height ? { height } : undefined}
    >
      {/* Search input */}
      <div className={`p-inset border-b border-gray-200 ${compact ? 'bg-gray-50/70' : ''}`}>
        <div className="relative">
          <SearchInput
            id="source-data-tree-search"
            placeholder={t('sourceDataTree.searchPlaceholder', { defaultValue: 'Search fields...' })}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onClear={() => setSearchQuery('')}
            className="text-sm w-full"
            disabled={disabled}
          />
        </div>
      </div>

      {/* Tree content */}
      <div
        className="overflow-y-auto flex-1"
        style={height ? undefined : { maxHeight }}
      >
        <div className="p-inset space-y-head">
          {/* Payload section */}
          {context.payload.length > 0 && (
            <div>
              <SectionHeader
                title={t('sourceDataTree.sections.payload', { defaultValue: 'Payload' })}
                icon={<Package className="w-4 h-4 text-indigo-600" />}
                count={countFields(context.payload)}
                expanded={expandedSections.payload}
                onToggle={() => toggleSection('payload')}
              />
              {expandedSections.payload && (
                <div className="mt-fact">
                  {context.payload.map(field => (
                    <TreeNode
                      key={field.path}
                      field={field}
                      depth={0}
                      onSelect={onSelectField}
                      selectedPath={selectedPath}
                      disabled={disabled}
                      searchQuery={searchQuery}
                      targetType={targetType}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Vars section (from previous steps) */}
          <div>
            <SectionHeader
              title={t('sourceDataTree.sections.vars', { defaultValue: 'Step outputs (vars)' })}
              icon={<Variable className="w-4 h-4 text-green-600" />}
              count={context.vars.reduce((acc, v) => acc + countFields(v.fields) + 1, 0)}
              expanded={expandedSections.vars}
              onToggle={() => toggleSection('vars')}
            />
            {expandedSections.vars && (
              <div className="mt-fact space-y-fact">
                {context.vars.length === 0 ? (
                  <div className="text-xs text-gray-500 px-inset-x py-list-row ml-indent">
                    {t('sourceDataTree.vars.emptyPrefix', { defaultValue: 'No vars yet. Use' })}{' '}
                    <span className="font-medium">{t('sourceDataTree.vars.saveOutput', { defaultValue: 'Save output' })}</span>{' '}
                    {t('sourceDataTree.vars.emptyConjunction', { defaultValue: 'or an' })}{' '}
                    <span className="font-medium">{t('sourceDataTree.vars.assignStep', { defaultValue: 'Set variables' })}</span>{' '}
                    {t('sourceDataTree.vars.emptySuffix', { defaultValue: 'step to populate' })}{' '}
                    <Code>vars.&lt;name&gt;</Code>.
                  </div>
                ) : (
                  context.vars.map(stepVar => {
                    const stepVarPath = `vars.${stepVar.saveAs}`;
                    return (
                      <div key={stepVar.stepId} className="border-l-2 border-success/30 ml-toolbar">
                        <div
                          onClick={() => !disabled && onSelectField(stepVarPath)}
                          className={`
                            flex items-center gap-toolbar py-fact px-inset-x rounded cursor-pointer group
                            ${selectedPath === stepVarPath ? 'bg-success/15' : 'hover:bg-muted'}
                            ${disabled ? 'opacity-50 cursor-not-allowed' : ''}
                          `}
                        >
                          <Braces className="w-3.5 h-3.5 text-green-600" />
                          <span className="text-sm font-medium text-gray-800">
                            {stepVarPath}
                          </span>
                          <span className="text-xs text-gray-500">
                            ({stepVar.stepName})
                          </span>
                        </div>
                        {stepVar.fields.map(field => (
                          <TreeNode
                            key={field.path}
                            field={field}
                            depth={1}
                            onSelect={onSelectField}
                            selectedPath={selectedPath}
                            disabled={disabled}
                            searchQuery={searchQuery}
                            targetType={targetType}
                          />
                        ))}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>

          {/* forEach context */}
          {context.forEach && (
            <div>
              <SectionHeader
                title={t('sourceDataTree.sections.loopContext', { defaultValue: 'Loop context' })}
                icon={<List className="w-4 h-4 text-orange-600" />}
                count={2}
                expanded={expandedSections.forEach}
                onToggle={() => toggleSection('forEach')}
              />
              {expandedSections.forEach && (
                <div className="mt-fact">
                  <div
                    onClick={() => !disabled && onSelectField(context.forEach!.itemVar)}
                    className={`
                      flex items-center gap-toolbar py-fact px-inset-x ml-indent rounded cursor-pointer
                      ${selectedPath === context.forEach.itemVar ? 'bg-orange-500/15' : 'hover:bg-gray-50'}
                    `}
                  >
                    {getTypeIcon(context.forEach.itemType || 'any')}
                    <span className="text-sm font-medium text-gray-800">
                      {context.forEach.itemVar}
                    </span>
                    <Badge className="text-xs bg-orange-500/15 text-orange-700">
                      {t('sourceDataTree.loop.currentItem', { defaultValue: 'current item' })}
                    </Badge>
                  </div>
                  <div
                    onClick={() => !disabled && onSelectField(context.forEach!.indexVar)}
                    className={`
                      flex items-center gap-toolbar py-fact px-inset-x ml-indent rounded cursor-pointer
                      ${selectedPath === context.forEach.indexVar ? 'bg-orange-500/15' : 'hover:bg-gray-50'}
                    `}
                  >
                    <Hash className="w-3.5 h-3.5 text-blue-600" />
                    <span className="text-sm font-medium text-gray-800">
                      {context.forEach.indexVar}
                    </span>
                    <Badge variant="info" className="text-xs">
                      {t('sourceDataTree.loop.loopIndex', { defaultValue: 'loop index' })}
                    </Badge>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Meta section */}
          {context.meta.length > 0 && (
            <div>
              <SectionHeader
                title={t('sourceDataTree.sections.workflowMeta', { defaultValue: 'Workflow meta' })}
                icon={<Tag className="w-4 h-4 text-gray-600" />}
                count={context.meta.length}
                expanded={expandedSections.meta}
                onToggle={() => toggleSection('meta')}
              />
              {expandedSections.meta && (
                <div className="mt-fact">
                  {context.meta.map(field => (
                    <TreeNode
                      key={field.path}
                      field={field}
                      depth={0}
                      onSelect={onSelectField}
                      selectedPath={selectedPath}
                      disabled={disabled}
                      searchQuery={searchQuery}
                      targetType={targetType}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Error section */}
          {context.error.length > 0 && (
            <div>
              <SectionHeader
                title={t('sourceDataTree.sections.errorContext', { defaultValue: 'Error context' })}
                icon={<AlertTriangle className="w-4 h-4 text-red-600" />}
                count={context.error.length}
                expanded={expandedSections.error}
                onToggle={() => toggleSection('error')}
              />
              {expandedSections.error && (
                <div className="mt-fact">
                  {context.error.map(field => (
                    <TreeNode
                      key={field.path}
                      field={field}
                      depth={0}
                      onSelect={onSelectField}
                      selectedPath={selectedPath}
                      disabled={disabled}
                      searchQuery={searchQuery}
                      targetType={targetType}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default SourceDataTree;
