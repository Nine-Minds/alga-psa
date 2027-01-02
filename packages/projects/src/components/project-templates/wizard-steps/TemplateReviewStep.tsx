'use client';

import React from 'react';
import { FileText, Layers, CheckSquare, Circle } from 'lucide-react';
import type { TemplateWizardData } from '../../../types/templateWizard';
import { getEffectiveTemplateStatusMappings } from '../../../lib/templateStatusMappingUtils';
import { useTranslation } from 'react-i18next';

interface TemplateReviewStepProps {
  data: TemplateWizardData;
  availableStatuses: Array<{ status_id: string; name: string; color?: string; is_closed?: boolean }>;
}

export function TemplateReviewStep({ data, availableStatuses }: TemplateReviewStepProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const totalTasks = data.tasks.length;
  const totalChecklistItems = data.checklist_items.length;
  // Convert from minutes (storage) to hours (display)
  const totalEstimatedHours = data.tasks.reduce(
    (sum, task) => sum + (task.estimated_hours ? Number(task.estimated_hours) / 60 : 0),
    0
  );

  // Helper to add transparency to hex color
  const addTransparency = (hex: string, alpha: number) => {
    // Remove # if present
    const cleanHex = hex.replace('#', '');
    // Convert hex to RGB
    const r = parseInt(cleanHex.substring(0, 2), 16);
    const g = parseInt(cleanHex.substring(2, 4), 16);
    const b = parseInt(cleanHex.substring(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  return (
    <div className="space-y-block">
      <div className="space-y-title">
        <h3 className="text-lg font-semibold">
          {t('templates.wizard.review.title', 'Review your template')}
        </h3>
        <p className="text-sm text-gray-600">
          {t('templates.wizard.review.description', 'Review your template details before creating. You can edit any section by going back.')}
        </p>
      </div>

      {/* Template Basics */}
      <div className="bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] rounded-lg p-tile">
        <div className="flex items-center gap-toolbar mb-head">
          <FileText className="w-5 h-5 text-purple-600" />
          <h4 className="font-semibold">
            {t('templates.wizard.review.templateInformation', 'Template information')}
          </h4>
        </div>
        <dl className="space-y-head text-sm">
          <div className="flex justify-between">
            <dt className="text-gray-600">{t('templates.wizard.review.name', 'Name:')}</dt>
            <dd className="font-medium">{data.template_name}</dd>
          </div>
          {data.description && (
            <div className="flex justify-between">
              <dt className="text-gray-600">
                {t('templates.wizard.review.descriptionLabel', 'Description:')}
              </dt>
              <dd className="font-medium text-right max-w-md">{data.description}</dd>
            </div>
          )}
          {data.category && (
            <div className="flex justify-between">
              <dt className="text-gray-600">{t('templates.wizard.review.category', 'Category:')}</dt>
              <dd className="font-medium">{data.category}</dd>
            </div>
          )}
        </dl>
      </div>

      {/* Status Columns */}
      {data.status_mappings.length > 0 && (
        <div className="bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] rounded-lg p-tile">
        <div className="flex items-center gap-toolbar mb-head">
          <Circle className="w-5 h-5 text-blue-600" />
          <h4 className="font-semibold">
            {t('templates.wizard.review.statusColumns', 'Status columns ({{count}})', {
              count: data.status_mappings.length,
            })}
          </h4>
        </div>
          <div className="flex flex-wrap gap-toolbar">
            {data.status_mappings
              .sort((a, b) => a.display_order - b.display_order)
              .map((mapping, index) => {
                // Get status name
                const statusName = mapping.status_id
                  ? availableStatuses.find(s => s.status_id === mapping.status_id)?.name || mapping.status_id
                  : mapping.custom_status_name;

                // Get status color - prefer system status color, then custom color, then default
                let statusColor = '#6B7280'; // default gray
                if (mapping.status_id) {
                  const systemStatus = availableStatuses.find(s => s.status_id === mapping.status_id);
                  statusColor = systemStatus?.color || '#6B7280';
                } else if (mapping.custom_status_color && mapping.custom_status_color !== '#6B7280') {
                  statusColor = mapping.custom_status_color;
                }

                return (
                  <div
                    key={mapping.temp_id}
                    className="flex items-center gap-toolbar p-inset rounded-full text-sm border-2"
                    style={{
                      backgroundColor: addTransparency(statusColor, 0.15),
                      borderColor: statusColor
                    }}
                  >
                    <Circle
                      className="w-3 h-3"
                      fill={statusColor}
                      stroke={statusColor}
                    />
                    <span className="font-medium">{statusName}</span>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {/* Tasks Summary */}
      <div className="bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] rounded-lg p-tile">
        <div className="flex items-center gap-toolbar mb-head">
          <CheckSquare className="w-5 h-5 text-orange-600" />
          <h4 className="font-semibold">{t('templates.wizard.review.tasksSummary', 'Tasks summary')}</h4>
        </div>
        <div className="grid grid-cols-3 gap-block text-center">
          <div className="p-tile bg-orange-500/10 rounded-lg">
            <div className="text-2xl font-bold text-orange-600">{totalTasks}</div>
            <div className="text-xs text-[rgb(var(--color-text-600))]">
              {t('templates.wizard.review.totalTasks', 'Total tasks')}
            </div>
          </div>
          <div className="p-tile bg-blue-500/10 rounded-lg">
            <div className="text-2xl font-bold text-blue-600">{totalChecklistItems}</div>
            <div className="text-xs text-[rgb(var(--color-text-600))]">
              {t('templates.wizard.review.checklistItems', 'Checklist items')}
            </div>
          </div>
          <div className="p-tile bg-green-500/10 rounded-lg">
            <div className="text-2xl font-bold text-green-600">
              {totalEstimatedHours.toFixed(1)}h
            </div>
            <div className="text-xs text-[rgb(var(--color-text-600))]">
              {t('templates.wizard.review.estimatedHours', 'Est. Hours')}
            </div>
          </div>
        </div>
      </div>

      {/* Task Details by Phase and Status */}
      {data.phases.length > 0 && data.tasks.length > 0 && (
        <div className="bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] rounded-lg p-tile">
          <h4 className="font-semibold mb-head">
            {t('templates.wizard.review.taskDetailsByPhase', 'Task details by phase')}
          </h4>
          <div className="space-y-block">
            {data.phases
              .sort((a, b) => a.order_number - b.order_number)
              .map((phase) => {
                const phaseTasks = data.tasks.filter(
                  (t) => t.phase_temp_id === phase.temp_id
                );
                const effectiveStatusMappings = getEffectiveTemplateStatusMappings(
                  data.status_mappings,
                  phase.temp_id
                );
                if (phaseTasks.length === 0) return null;

                return (
                  <div key={phase.temp_id}>
                    <h5 className="text-sm font-semibold text-gray-700 mb-head pb-line border-b">
                      {phase.phase_name}
                    </h5>

                    {effectiveStatusMappings.length === 0 ? (
                      // Fallback: show tasks as a simple list if no status columns
                      <ul className="space-y-fact pl-indent">
                        {phaseTasks
                          .sort((a, b) => a.order_number - b.order_number)
                          .map((task, index) => {
                            const taskChecklists = data.checklist_items.filter(
                              (c) => c.task_temp_id === task.temp_id
                            );
                            return (
                              <li key={task.temp_id} className="text-sm flex items-start gap-toolbar">
                                <span className="text-gray-400">{index + 1}.</span>
                                <div className="flex-1">
                                  <span className="font-medium">{task.task_name}</span>
                                  {task.estimated_hours && (
                                    <span className="text-gray-500 ml-toolbar">
                                      ({Number(task.estimated_hours) / 60}h)
                                    </span>
                                  )}
                                  {taskChecklists.length > 0 && (
                                    <span className="text-gray-500 ml-toolbar">
                                      [{taskChecklists.length} {t('common:pagination.itemsLabel', 'items')}]
                                    </span>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                      </ul>
                    ) : (
                      // Show tasks organized by status columns
                      <div className="grid gap-block" style={{ gridTemplateColumns: `repeat(${effectiveStatusMappings.length}, minmax(0, 1fr))` }}>
                        {effectiveStatusMappings
                          .map((statusMapping, statusIndex) => {
                            // Filter tasks for this status column
                            // Tasks without a status mapping go to the first column
                            const isFirstColumn = statusIndex === 0;
                            const statusTasks = phaseTasks.filter(
                              (task) =>
                                task.template_status_mapping_id === statusMapping.temp_id ||
                                (isFirstColumn && !task.template_status_mapping_id)
                            );

                            const statusName = statusMapping.status_id
                              ? availableStatuses.find(s => s.status_id === statusMapping.status_id)?.name
                              : statusMapping.custom_status_name;

                            // Get status color - prefer system status color, then custom color, then default
                            let statusColor = '#6B7280'; // default gray
                            if (statusMapping.status_id) {
                              const systemStatus = availableStatuses.find(s => s.status_id === statusMapping.status_id);
                              statusColor = systemStatus?.color || '#6B7280';
                            } else if (statusMapping.custom_status_color && statusMapping.custom_status_color !== '#6B7280') {
                              statusColor = statusMapping.custom_status_color;
                            }

                            return (
                              <div key={statusMapping.temp_id} className="border rounded-lg overflow-hidden">
                                {/* Status column header */}
                                <div
                                  className="px-tile-x py-list-row text-xs font-semibold flex items-center justify-between"
                                  style={{
                                    backgroundColor: addTransparency(statusColor, 0.15),
                                    borderBottom: `2px solid ${statusColor}`
                                  }}
                                >
                                  <div className="flex items-center gap-toolbar">
                                    <Circle
                                      className="w-3 h-3"
                                      fill={statusColor}
                                      stroke={statusColor}
                                    />
                                    <span>{statusName}</span>
                                  </div>
                                  <span className="text-gray-500">{statusTasks.length}</span>
                                </div>

                                {/* Tasks in this status */}
                                <div className="p-inset space-y-board-card bg-[rgb(var(--color-border-50))] min-h-14">
                                  {statusTasks
                                    .sort((a, b) => a.order_number - b.order_number)
                                    .map((task) => {
                                      const taskChecklists = data.checklist_items.filter(
                                        (c) => c.task_temp_id === task.temp_id
                                      );
                                      return (
                                        <div
                                          key={task.temp_id}
                                          className="bg-[rgb(var(--color-card))] p-inset rounded border border-[rgb(var(--color-border-200))] text-xs"
                                        >
                                          <div className="font-medium text-gray-900 mb-fact">
                                            {task.task_name}
                                          </div>
                                          {(task.estimated_hours || taskChecklists.length > 0) && (
                                            <div className="flex gap-toolbar text-gray-500">
                                              {task.estimated_hours && (
                                                <span>{Number(task.estimated_hours) / 60}h</span>
                                              )}
                                              {taskChecklists.length > 0 && (
                                                <span>{t('templates.wizard.review.itemCount', '{{count}} items', { count: taskChecklists.length })}</span>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </div>
      )}

      <div className="bg-success/10 border border-success/30 rounded-lg p-tile">
        <h4 className="font-medium text-[rgb(var(--color-text-900))] mb-head">
          {t('templates.wizard.review.readyToCreate', 'Ready to create')}
        </h4>
        <p className="text-sm text-[rgb(var(--color-text-700))]">
          {t('templates.wizard.review.readyDescription', `Once you create this template, you'll be able to use it to quickly start new projects with this structure. Click "{{action}}" to finish.`, {
            action: t('templates.wizard.create', 'Create template'),
          })}
        </p>
      </div>
    </div>
  );
}
