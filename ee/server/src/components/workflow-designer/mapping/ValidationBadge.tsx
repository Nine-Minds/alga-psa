'use client';

import React, { useState } from 'react';
import { CheckCircle, AlertTriangle, XCircle, Circle, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { PublishError } from '@alga-psa/workflows/runtime';

export type ValidationStatus = 'valid' | 'warning' | 'error' | 'incomplete';

export interface ValidationBadgeProps {
  /**
   * Validation errors for this step
   */
  errors: PublishError[];

  /**
   * Number of mapped fields (for display)
   */
  mappedCount?: number;

  /**
   * Total required fields (for display)
   */
  requiredCount?: number;

  /**
   * Callback to open mapping editor
   */
  onOpenEditor?: () => void;

  /**
   * Whether the step has any mappings configured
   */
  hasMappings?: boolean;

  /**
   * Size variant
   */
  size?: 'sm' | 'md';
}

/**
 * Determine validation status from errors
 */
const getValidationStatus = (
  errors: PublishError[],
  hasMappings?: boolean
): ValidationStatus => {
  const errorCount = errors.filter(e => e.severity === 'error').length;
  const warningCount = errors.filter(e => e.severity === 'warning').length;

  if (errorCount > 0) return 'error';
  if (warningCount > 0) return 'warning';
  if (hasMappings === false) return 'incomplete';
  return 'valid';
};

/**
 * Get icon for validation status
 */
const getStatusIcon = (status: ValidationStatus, size: 'sm' | 'md') => {
  const iconClass = size === 'sm' ? 'w-3.5 h-3.5' : 'w-4 h-4';

  switch (status) {
    case 'valid':
      return <CheckCircle className={`${iconClass} text-green-600`} />;
    case 'warning':
      return <AlertTriangle className={`${iconClass} text-warning`} />;
    case 'error':
      return <XCircle className={`${iconClass} text-destructive`} />;
    case 'incomplete':
      return <Circle className={`${iconClass} text-gray-400`} />;
  }
};

/**
 * Get badge styling for validation status
 */
const getStatusStyle = (status: ValidationStatus): string => {
  switch (status) {
    case 'valid':
      return 'bg-success/15 text-success border-success/30';
    case 'warning':
      return 'bg-warning/15 text-warning-foreground border-warning/30';
    case 'error':
      return 'bg-destructive/15 text-destructive border-destructive/30';
    case 'incomplete':
      return 'bg-gray-500/15 text-gray-600 border-gray-500/30';
  }
};

const STATUS_LABEL_DEFAULTS: Record<ValidationStatus, string> = {
  valid: 'Valid',
  warning: 'Warnings',
  error: 'Errors',
  incomplete: 'Incomplete',
};

/**
 * ValidationBadge component
 *
 * Displays validation status with hover tooltip showing detailed error information.
 * Supports four states: valid (green), warning (yellow), error (red), incomplete (gray).
 */
export const ValidationBadge: React.FC<ValidationBadgeProps> = ({
  errors,
  mappedCount,
  requiredCount,
  onOpenEditor,
  hasMappings,
  size = 'sm'
}) => {
  const { t } = useTranslation('msp/workflows');
  const [expanded, setExpanded] = useState(false);
  const [showTooltip, setShowTooltip] = useState(false);

  const status = getValidationStatus(errors, hasMappings);
  const statusLabel = t(`validationBadge.status.${status}`, { defaultValue: STATUS_LABEL_DEFAULTS[status] });
  const errorList = errors.filter(e => e.severity === 'error');
  const warningList = errors.filter(e => e.severity === 'warning');

  const handleBadgeClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (errors.length > 0) {
      setExpanded(!expanded);
    } else if (onOpenEditor) {
      onOpenEditor();
    }
  };

  return (
    <div
      className="relative inline-block"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      {/* Badge */}
      <button
        onClick={handleBadgeClick}
        className={`
          inline-flex items-center gap-toolbar px-inset-x py-title rounded-full border text-xs font-medium
          transition-colors cursor-pointer hover:opacity-80
          ${getStatusStyle(status)}
        `}
      >
        {getStatusIcon(status, size)}
        {errors.length > 0 ? (
          <span>{errors.length}</span>
        ) : mappedCount !== undefined && requiredCount !== undefined ? (
          <span>{mappedCount}/{requiredCount}</span>
        ) : (
          <span>{statusLabel}</span>
        )}
        {errors.length > 0 && (
          expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />
        )}
      </button>

      {/* Hover Tooltip */}
      {showTooltip && !expanded && errors.length === 0 && (
        <div className="absolute z-50 bottom-full left-1/2 -translate-x-1/2 mb-head w-48 p-inset bg-gray-900 text-white text-xs rounded-lg shadow-lg">
          <div className="text-center">
            {status === 'valid' && t('validationBadge.tooltip.valid', { defaultValue: 'All required inputs are mapped' })}
            {status === 'incomplete' && t('validationBadge.tooltip.incomplete', { defaultValue: 'Configure input mappings' })}
            {mappedCount !== undefined && requiredCount !== undefined && (
              <div className="mt-fact text-gray-300">
                {t('validationBadge.tooltip.mappingCount', {
                  defaultValue: '{{mapped}} of {{required}} required fields mapped',
                  mapped: mappedCount,
                  required: requiredCount,
                })}
              </div>
            )}
          </div>
          {onOpenEditor && (
            <button
              onClick={(e) => { e.stopPropagation(); onOpenEditor(); }}
              className="mt-head w-full flex items-center justify-center gap-toolbar py-fact bg-gray-800 hover:bg-gray-700 rounded text-gray-200"
            >
              <ExternalLink className="w-3 h-3" />
              {t('validationBadge.openEditor', { defaultValue: 'Open mapping editor' })}
            </button>
          )}
          <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-2 h-2 bg-gray-900 rotate-45" />
        </div>
      )}

      {/* Expanded Error Details */}
      {expanded && errors.length > 0 && (
        <div className="absolute z-50 top-full left-0 mt-fact w-72 bg-white dark:bg-[rgb(var(--color-card))] border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-lg shadow-lg overflow-hidden">
          {/* Error list */}
          {errorList.length > 0 && (
            <div className="p-inset border-b border-gray-100">
              <div className="flex items-center gap-toolbar text-xs font-semibold text-destructive mb-label">
                <XCircle className="w-3 h-3" />
                {t('validationBadge.errorsHeading', {
                  defaultValue: 'Errors ({{count}})',
                  count: errorList.length,
                })}
              </div>
              <ul className="space-y-fact">
                {errorList.slice(0, 5).map((err, i) => (
                  <li key={i} className="text-xs text-gray-700 pl-indent">
                    <span className="font-identifier text-destructive">{err.code}</span>
                    <span className="mx-fact">-</span>
                    <span>{err.message}</span>
                    {err.stepPath && (
                      <div className="text-gray-400 font-identifier text-[10px] truncate">
                        {err.stepPath}
                      </div>
                    )}
                  </li>
                ))}
                {errorList.length > 5 && (
                  <li className="text-xs text-gray-500 pl-indent">
                    {t('validationBadge.moreErrors', {
                      defaultValue: '+{{count}} more errors',
                      count: errorList.length - 5,
                    })}
                  </li>
                )}
              </ul>
            </div>
          )}

          {/* Warning list */}
          {warningList.length > 0 && (
            <div className="p-inset border-b border-gray-100">
              <div className="flex items-center gap-toolbar text-xs font-semibold text-warning mb-label">
                <AlertTriangle className="w-3 h-3" />
                {t('validationBadge.warningsHeading', {
                  defaultValue: 'Warnings ({{count}})',
                  count: warningList.length,
                })}
              </div>
              <ul className="space-y-fact">
                {warningList.slice(0, 3).map((warn, i) => (
                  <li key={i} className="text-xs text-gray-700 pl-indent">
                    <span className="font-identifier text-warning">{warn.code}</span>
                    <span className="mx-fact">-</span>
                    <span>{warn.message}</span>
                  </li>
                ))}
                {warningList.length > 3 && (
                  <li className="text-xs text-gray-500 pl-indent">
                    {t('validationBadge.moreWarnings', {
                      defaultValue: '+{{count}} more warnings',
                      count: warningList.length - 3,
                    })}
                  </li>
                )}
              </ul>
            </div>
          )}

          {/* Quick action */}
          {onOpenEditor && (
            <div className="p-inset bg-gray-50">
              <button
                onClick={(e) => { e.stopPropagation(); onOpenEditor(); }}
                className="w-full flex items-center justify-center gap-toolbar py-list-row bg-primary-600 hover:bg-primary-700 text-white text-xs rounded"
              >
                <ExternalLink className="w-3 h-3" />
                {t('validationBadge.openEditor', { defaultValue: 'Open mapping editor' })}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ValidationBadge;
