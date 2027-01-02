'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code as CodeIcon,
  Copy,
  Eye,
  EyeOff,
  FileJson,
  Info,
} from 'lucide-react';
import { toast } from 'react-hot-toast';

import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code, CodeBlock } from '@alga-psa/ui/components/Code';

import { getWorkflowSaveAsDisplayPath } from './workflowSaveAsPath';

import {
  extractSchemaFields,
  type ActionRegistryItem,
  type JsonSchema,
  type SchemaField,
} from './workflowDataContext';

const SchemaFieldRow: React.FC<{
  field: SchemaField;
  pathPrefix: string;
  depth?: number;
  onCopyPath?: (path: string) => void;
}> = ({ field, pathPrefix, depth = 0, onCopyPath }) => {
  const { t } = useTranslation('msp/workflows');
  const [expanded, setExpanded] = useState(depth < 2);
  const [copied, setCopied] = useState(false);
  const [showTooltip, setShowTooltip] = useState(false);
  const hasChildren = field.children && field.children.length > 0;
  const fullPath = pathPrefix ? `${pathPrefix}.${field.name}` : field.name;

  const handleCopy = () => {
    const exprPath = `\${${fullPath}}`;
    navigator.clipboard.writeText(exprPath);
    setCopied(true);
    onCopyPath?.(exprPath);
    setTimeout(() => setCopied(false), 2000);
  };

  const typeColor = {
    string: 'text-green-600',
    number: 'text-blue-600',
    integer: 'text-blue-600',
    boolean: 'text-purple-600',
    object: 'text-orange-600',
    array: 'text-cyan-600'
  }[field.type] ?? 'text-gray-600';

  const hasConstraints = field.constraints && Object.keys(field.constraints).length > 0;
  const constraintLines: string[] = [];
  if (field.constraints) {
    if (field.constraints.enum) {
      const preview = field.constraints.enum.slice(0, 5).map(v => JSON.stringify(v)).join(', ');
      const suffix = field.constraints.enum.length > 5 ? '...' : '';
      constraintLines.push(t('schemaReference.constraints.values', {
        defaultValue: 'Values: {{list}}{{suffix}}',
        list: preview,
        suffix,
      }));
    }
    if (field.constraints.minimum !== undefined) {
      constraintLines.push(t('schemaReference.constraints.min', {
        defaultValue: 'Min: {{value}}',
        value: field.constraints.minimum,
      }));
    }
    if (field.constraints.maximum !== undefined) {
      constraintLines.push(t('schemaReference.constraints.max', {
        defaultValue: 'Max: {{value}}',
        value: field.constraints.maximum,
      }));
    }
    if (field.constraints.minLength !== undefined) {
      constraintLines.push(t('schemaReference.constraints.minLength', {
        defaultValue: 'Min length: {{value}}',
        value: field.constraints.minLength,
      }));
    }
    if (field.constraints.maxLength !== undefined) {
      constraintLines.push(t('schemaReference.constraints.maxLength', {
        defaultValue: 'Max length: {{value}}',
        value: field.constraints.maxLength,
      }));
    }
    if (field.constraints.pattern) {
      constraintLines.push(t('schemaReference.constraints.pattern', {
        defaultValue: 'Pattern: {{value}}',
        value: field.constraints.pattern,
      }));
    }
    if (field.constraints.format) {
      constraintLines.push(t('schemaReference.constraints.format', {
        defaultValue: 'Format: {{value}}',
        value: field.constraints.format,
      }));
    }
    if (field.constraints.examples) {
      constraintLines.push(t('schemaReference.constraints.examples', {
        defaultValue: 'Examples: {{list}}',
        list: field.constraints.examples.slice(0, 3).map(v => JSON.stringify(v)).join(', '),
      }));
    }
  }
  if (field.defaultValue !== undefined) {
    constraintLines.push(t('schemaReference.constraints.default', {
      defaultValue: 'Default: {{value}}',
      value: JSON.stringify(field.defaultValue),
    }));
  }

  return (
    <div className="text-xs">
      <div
        className={`flex items-center gap-toolbar py-fact px-fact rounded hover:bg-gray-50 group ${depth > 0 ? 'ml-toolbar' : ''}`}
        style={{ paddingLeft: depth > 0 ? `${depth * 12}px` : undefined }}
      >
        {hasChildren ? (
          <Button
            id={`schema-field-toggle-${fullPath}`}
            onClick={() => setExpanded(!expanded)}
            variant="ghost"
            size="icon-xs"
          >
            {expanded ? (
              <ChevronDown className="w-3 h-3 text-gray-500" />
            ) : (
              <ChevronRight className="w-3 h-3 text-gray-500" />
            )}
          </Button>
        ) : (
          <span className="w-control-xs shrink-0" />
        )}

        <span className="font-medium text-gray-800">{field.name}</span>
        {field.required && <span className="text-destructive">*</span>}
        <span
          className={`${typeColor} relative ${hasConstraints || field.defaultValue !== undefined ? 'cursor-help underline decoration-dotted' : ''}`}
          onMouseEnter={() => setShowTooltip(true)}
          onMouseLeave={() => setShowTooltip(false)}
        >
          <Code>{field.type}</Code>
          {showTooltip && constraintLines.length > 0 && (
            <div className="absolute left-0 top-full mt-fact z-50 bg-gray-900 text-white text-[10px] p-inset rounded shadow-lg whitespace-nowrap">
              {constraintLines.map((line, index) => (
                <div key={`${field.name}-constraint-${index}`}>{line}</div>
              ))}
            </div>
          )}
        </span>
        {field.nullable && (
          <span className="text-gray-400">
            {t('schemaReference.nullableSuffix', { defaultValue: '| null' })}
          </span>
        )}

        <Button
          id={`schema-field-copy-${fullPath}`}
          onClick={handleCopy}
          variant="ghost"
          size="icon-xs"
          className="ml-auto opacity-0 group-hover:opacity-100"
          title={t('schemaReference.copyPathTitle', {
            defaultValue: 'Copy {{path}}',
            path: fullPath,
          })}
        >
          {copied ? (
            <Check className="w-3 h-3 text-green-600" />
          ) : (
            <Copy className="w-3 h-3 text-gray-500" />
          )}
        </Button>
      </div>

      {field.description && (
        <div className="text-gray-500 text-[10px] ml-indent pl-fact" style={{ paddingLeft: depth > 0 ? `${depth * 12 + 12}px` : undefined }}>
          {field.description}
        </div>
      )}

      {hasChildren && expanded && (
        <div className="border-l border-gray-200 ml-toolbar">
          {(field.children ?? []).map((child) => (
            <SchemaFieldRow
              key={child.name}
              field={child}
              pathPrefix={fullPath}
              depth={depth + 1}
              onCopyPath={onCopyPath}
            />
          ))}
        </div>
      )}
    </div>
  );
};

const SchemaReferenceSection: React.FC<{
  title: string;
  icon?: React.ReactNode;
  fields: SchemaField[];
  pathPrefix: string;
  defaultExpanded?: boolean;
  emptyMessage?: string;
  onCopyPath?: (path: string) => void;
  headerExtra?: React.ReactNode;
}> = ({ title, icon, fields, pathPrefix, defaultExpanded = false, emptyMessage, onCopyPath, headerExtra }) => {
  const { t } = useTranslation('msp/workflows');
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copiedAll, setCopiedAll] = useState(false);
  const resolvedEmptyMessage = emptyMessage ?? t('schemaReference.noFields', { defaultValue: 'No fields' });

  const getAllPaths = (fieldList: SchemaField[], prefix: string): string[] => {
    const paths: string[] = [];
    for (const field of fieldList) {
      const fullPath = `\${${prefix}.${field.name}}`;
      paths.push(fullPath);
      if (field.children) {
        paths.push(...getAllPaths(field.children, `${prefix}.${field.name}`));
      }
    }
    return paths;
  };

  const handleCopyAllPaths = (event: React.MouseEvent) => {
    event.stopPropagation();
    const allPaths = getAllPaths(fields, pathPrefix);
    navigator.clipboard.writeText(allPaths.join('\n'));
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 2000);
    // The paths are on the clipboard already; onCopyPath would overwrite them with this message.
    toast.success(t('schemaReference.pathsCopied', {
      count: allPaths.length,
      defaultValue_one: '{{count}} path copied',
      defaultValue_other: '{{count}} paths copied',
    }), { duration: 1500 });
  };

  return (
    <div className="border border-gray-200 rounded-md overflow-hidden">
      <Button
        id={`schema-section-toggle-${pathPrefix}`}
        onClick={() => setExpanded(!expanded)}
        variant="ghost"
        size="row"
        className="bg-gray-50 font-normal"
      >
        {expanded ? (
          <ChevronDown className="w-4 h-4 text-gray-500" />
        ) : (
          <ChevronRight className="w-4 h-4 text-gray-500" />
        )}
        {icon}
        <span className="text-xs font-semibold text-gray-700">{title}</span>
        <Badge variant="default" className="ml-auto text-[10px]">
          {fields.length}
        </Badge>
        {headerExtra}
      </Button>

      {expanded && (
        <div className="p-inset bg-white dark:bg-[rgb(var(--color-card))] max-h-64 overflow-y-auto">
          {fields.length === 0 ? (
            <div className="text-xs text-gray-400 text-center py-list-row">{resolvedEmptyMessage}</div>
          ) : (
            <>
              <div className="flex justify-end mb-fact">
                <button
                  type="button"
                  onClick={handleCopyAllPaths}
                  className="text-[10px] text-gray-500 hover:text-gray-700 flex items-center gap-toolbar"
                  title={t('schemaReference.copyAllPathsTitle', { defaultValue: 'Copy all field paths' })}
                >
                  {copiedAll ? (
                    <>
                      <Check className="w-3 h-3 text-green-600" />
                      <span className="text-green-600">
                        {t('schemaReference.copied', { defaultValue: 'Copied!' })}
                      </span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>{t('schemaReference.copyAllPaths', { defaultValue: 'Copy all paths' })}</span>
                    </>
                  )}
                </button>
              </div>
              {fields.map((field) => (
                <SchemaFieldRow
                  key={field.name}
                  field={field}
                  pathPrefix={pathPrefix}
                  onCopyPath={onCopyPath}
                />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
};

export const ActionSchemaReference: React.FC<{
  action: ActionRegistryItem | undefined;
  saveAs?: string;
  outputSchemaOverride?: JsonSchema | null;
  onCopyPath?: (path: string) => void;
}> = ({ action, saveAs, outputSchemaOverride, onCopyPath }) => {
  const { t } = useTranslation('msp/workflows');
  const [showSchemaDetails, setShowSchemaDetails] = useState(false);
  const [showRawSchema, setShowRawSchema] = useState(false);

  useEffect(() => {
    if (!showSchemaDetails) {
      setShowRawSchema(false);
    }
  }, [showSchemaDetails]);

  if (!action) {
    return (
      <div className="text-xs text-gray-400 p-tile border border-dashed border-gray-200 rounded-md text-center">
        {t('schemaReference.selectAction', { defaultValue: 'Select an action to see its input/output schema' })}
      </div>
    );
  }

  const resolvedOutputSchema = outputSchemaOverride ?? action.outputSchema;
  const inputFields = extractSchemaFields(action.inputSchema, action.inputSchema);
  const outputFields = extractSchemaFields(resolvedOutputSchema, resolvedOutputSchema);
  const saveAsDisplayPath = getWorkflowSaveAsDisplayPath(saveAs);

  return (
    <div className="space-y-block">
      {action.ui?.description && (
        <div className="text-xs text-gray-600 bg-blue-500/10 p-inset rounded-md flex items-start gap-toolbar">
          <Info className="w-3.5 h-3.5 text-blue-500 mt-title flex-shrink-0" />
          <span>
            {t(`designer.actions.${action.id}.description`, { defaultValue: action.ui.description })}
          </span>
        </div>
      )}

      <div className="flex items-center justify-end">
        <button
          id={`workflow-step-schema-details-toggle-${action.id}`}
          type="button"
          onClick={() => setShowSchemaDetails((prev) => !prev)}
          className="text-[11px] text-gray-500 hover:text-gray-700 flex items-center gap-toolbar"
        >
          {showSchemaDetails ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
          {showSchemaDetails
            ? t('schemaReference.hideDetails', { defaultValue: 'Hide schema details' })
            : t('schemaReference.viewDetails', { defaultValue: 'View schema details' })}
        </button>
      </div>

      {showSchemaDetails && (
        <>
          <SchemaReferenceSection
            title={t('schemaReference.inputSchemaTitle', { defaultValue: 'Input schema' })}
            icon={<CodeIcon className="w-3.5 h-3.5 text-gray-500" />}
            fields={inputFields}
            pathPrefix="input"
            defaultExpanded={false}
            emptyMessage={t('schemaReference.noInputParameters', { defaultValue: 'No input parameters' })}
            onCopyPath={onCopyPath}
          />

          <SchemaReferenceSection
            title={t('schemaReference.outputSchemaTitle', { defaultValue: 'Output schema' })}
            icon={<FileJson className="w-3.5 h-3.5 text-gray-500" />}
            fields={outputFields}
            pathPrefix={saveAs ? saveAsDisplayPath : 'output'}
            defaultExpanded={false}
            emptyMessage={t('schemaReference.noOutputFields', { defaultValue: 'No output fields' })}
            onCopyPath={onCopyPath}
            headerExtra={
              saveAs ? (
                <span className="text-[10px] text-gray-500 font-normal">
                  → {saveAsDisplayPath}
                </span>
              ) : undefined
            }
          />

          {saveAs && (
            <div className="text-xs bg-success/10 border border-success/30 rounded-md p-inset flex items-center gap-toolbar">
              <Check className="w-3.5 h-3.5 text-success" />
              <span className="text-success">
                {t('schemaReference.outputAvailablePrefix', { defaultValue: 'Output available at' })}{' '}
                <Code boxed className="bg-success/15">${`{${saveAsDisplayPath}}`}</Code>
              </span>
            </div>
          )}

          <div className="flex items-center gap-toolbar">
            <button
              type="button"
              onClick={() => setShowRawSchema(!showRawSchema)}
              className="text-[10px] text-gray-500 hover:text-gray-700 flex items-center gap-toolbar"
            >
              {showRawSchema ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
              {showRawSchema
                ? t('schemaReference.hideRawJson', { defaultValue: 'Hide raw JSON Schema' })
                : t('schemaReference.showRawJson', { defaultValue: 'Show raw JSON Schema' })}
            </button>

            <button
              type="button"
              onClick={() => {
                const schema = {
                  actionId: action.id,
                  version: action.version,
                  inputSchema: action.inputSchema,
                  outputSchema: resolvedOutputSchema
                };
                const blob = new Blob([JSON.stringify(schema, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = `${action.id}-schema.json`;
                anchor.click();
                URL.revokeObjectURL(url);
              }}
              className="text-[10px] text-blue-500 hover:text-blue-700 flex items-center gap-toolbar"
              title={t('schemaReference.exportSchemaTitle', { defaultValue: 'Download schema as JSON file' })}
            >
              <FileJson className="w-3 h-3" />
              {t('schemaReference.exportSchema', { defaultValue: 'Export schema' })}
            </button>
          </div>

          {showRawSchema && (
            <CodeBlock className="text-[10px]">
              <div className="mb-fact text-[rgb(var(--color-text-500))]">{t('schemaReference.rawInputComment', { defaultValue: '// Input schema' })}</div>
              {JSON.stringify(action.inputSchema, null, 2)}
              <div className="mb-fact mt-fact text-[rgb(var(--color-text-500))]">{t('schemaReference.rawOutputComment', { defaultValue: '// Output schema' })}</div>
              {JSON.stringify(resolvedOutputSchema, null, 2)}
            </CodeBlock>
          )}
        </>
      )}
    </div>
  );
};
