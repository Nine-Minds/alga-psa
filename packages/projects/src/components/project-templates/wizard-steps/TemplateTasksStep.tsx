'use client';

import React, { useState, useRef, useCallback } from 'react';
import {
  extractTaskDescriptionText,
  parseTaskRichTextContent,
  serializeTaskRichTextContent,
} from '../../../lib/taskRichText';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { TextEditor } from '@alga-psa/ui/editor';
import type { PartialBlock } from '@blocknote/core';
import { searchUsersForMentions } from '@alga-psa/user-composition/actions';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Plus, Trash2, Edit2, Check, X, CheckSquare, ListTodo, ListChecks } from 'lucide-react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import type { TemplateChecklistItem, TemplateTask, TemplateWizardData } from '../../../types/templateWizard';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import MultiUserPicker from '@alga-psa/ui/components/MultiUserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeams, getTeamAvatarUrlsBatchAction, isTeamActionError } from '@alga-psa/teams/actions';
import { IUserWithRoles } from '@alga-psa/types';
import type { ITeam } from '@alga-psa/types';
import type { CatalogChoice } from '@alga-psa/authorization/catalogQuery';
import { getEffectiveTemplateStatusMappings } from '../../../lib/templateStatusMappingUtils';
import { useTranslation } from 'react-i18next';
import { useTaskTypeLabel } from '../../../lib/useTaskTypeLabel';
import { formatStartOffsetDays, parseStartOffsetDays } from '../../../lib/templateTaskDates';

interface TemplateTasksStepProps {
  data: TemplateWizardData;
  updateData: (data: Partial<TemplateWizardData>) => void;
  taskTypes: Array<{ type_key: string; type_name: string; color?: string }>;
  priorities: Array<{ priority_id: string; priority_name: string }>;
  availableStatuses: Array<{ status_id: string; name: string; color?: string; is_closed?: boolean }>;
  users: IUserWithRoles[];
  services: CatalogChoice[];
}

export function TemplateTasksStep({
  data,
  updateData,
  taskTypes,
  priorities,
  availableStatuses,
  users,
  services,
}: TemplateTasksStepProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const taskTypeLabel = useTaskTypeLabel();
  const [teams, setTeams] = useState<ITeam[]>([]);
  const [selectedPhaseId, setSelectedPhaseId] = useState<string | null>(
    data.phases[0]?.temp_id || null
  );
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [saveAttempted, setSaveAttempted] = useState<Set<string>>(new Set());
  const tasksRef = useRef(data.tasks);
  const pendingMarkdownBlocks = useRef<Map<string, PartialBlock[]>>(new Map());

  React.useEffect(() => {
    tasksRef.current = data.tasks;
  }, [data.tasks]);

  const updateTask = useCallback((temp_id: string, updates: Partial<TemplateTask>) => {
    const updated = tasksRef.current.map((t) => (t.temp_id === temp_id ? { ...t, ...updates } : t));
    updateData({ tasks: updated });
  }, [updateData]);

  const flushDescriptionChange = useCallback((taskTempId: string) => {
    const existing = markdownTimers.current.get(taskTempId);
    if (existing) {
      clearTimeout(existing);
      markdownTimers.current.delete(taskTempId);
    }

    const blocks = pendingMarkdownBlocks.current.get(taskTempId);
    if (!blocks) {
      return;
    }

    updateTask(taskTempId, {
      description: convertBlockNoteToMarkdown(blocks),
    });
    pendingMarkdownBlocks.current.delete(taskTempId);
  }, [updateTask]);

  // Debounce the expensive markdown conversion when typing in the
  // description editor. Rich text JSON is saved immediately; the
  // markdown description follows after 300ms of inactivity.
  const markdownTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const handleDescriptionChange = useCallback((taskTempId: string, blocks: PartialBlock[]) => {
    // Immediately save the cheap rich text serialization
    updateTask(taskTempId, {
      description_rich_text: serializeTaskRichTextContent(blocks),
    });
    pendingMarkdownBlocks.current.set(taskTempId, blocks);
    // Debounce the markdown conversion
    const existing = markdownTimers.current.get(taskTempId);
    if (existing) clearTimeout(existing);
    markdownTimers.current.set(
      taskTempId,
      setTimeout(() => {
        flushDescriptionChange(taskTempId);
      }, 300),
    );
  }, [flushDescriptionChange, updateTask]);

  React.useEffect(() => {
    const pendingBlocksRef = pendingMarkdownBlocks;
    return () => {
      for (const taskTempId of pendingBlocksRef.current.keys()) {
        flushDescriptionChange(taskTempId);
      }
    };
  }, [flushDescriptionChange]);

  // Fetch teams
  React.useEffect(() => {
    const fetchTeams = async () => {
      try {
        const fetchedTeams = await getTeams();
        if (isTeamActionError(fetchedTeams)) {
          console.warn('Cannot load teams for template task assignment:', fetchedTeams);
          return;
        }
        setTeams(fetchedTeams);
      } catch (err) {
        console.error('Failed to fetch teams:', err);
      }
    };
    fetchTeams();
  }, []);

  // Debug priorities
  React.useEffect(() => {
    console.log('TemplateTasksStep received priorities:', priorities);
  }, [priorities]);

  const selectedPhase = data.phases.find((p) => p.temp_id === selectedPhaseId);
  const phaseTasks = data.tasks.filter((t) => t.phase_temp_id === selectedPhaseId);
  const effectiveStatusMappings = React.useMemo(
    () => getEffectiveTemplateStatusMappings(data.status_mappings, selectedPhaseId),
    [data.status_mappings, selectedPhaseId]
  );

  const addTask = () => {
    if (!selectedPhaseId) return;

    // Default to first status mapping if available
    const defaultStatusMappingId = effectiveStatusMappings.length > 0
      ? effectiveStatusMappings[0].temp_id
      : undefined;

    const newTask: TemplateTask = {
      temp_id: `temp_${Date.now()}`,
      phase_temp_id: selectedPhaseId,
      task_name: '',
      description: '',
      estimated_hours: undefined,
      duration_days: undefined,
      start_offset_days: undefined,
      task_type_key: 'task',
      priority_id: undefined,
      template_status_mapping_id: defaultStatusMappingId,
      order_number: phaseTasks.length,
    };
    updateData({
      tasks: [...data.tasks, newTask],
    });
    setEditingTaskId(newTask.temp_id);
  };

  const removeTask = (temp_id: string) => {
    const existing = markdownTimers.current.get(temp_id);
    if (existing) {
      clearTimeout(existing);
      markdownTimers.current.delete(temp_id);
    }
    pendingMarkdownBlocks.current.delete(temp_id);
    const updatedTasks = data.tasks.filter((t) => t.temp_id !== temp_id);
    const updatedChecklists = data.checklist_items.filter((c) => c.task_temp_id !== temp_id);
    updateData({ tasks: updatedTasks, checklist_items: updatedChecklists });
    if (editingTaskId === temp_id) {
      setEditingTaskId(null);
    }
  };

  const addChecklistItem = (task_temp_id: string) => {
    const taskChecklists = data.checklist_items.filter((c) => c.task_temp_id === task_temp_id);
    const newItem: TemplateChecklistItem = {
      temp_id: `temp_${Date.now()}`,
      task_temp_id,
      item_name: '',
      description: '',
      order_number: taskChecklists.length,
      completed: false,
    };
    updateData({
      checklist_items: [...data.checklist_items, newItem],
    });
  };

  const removeChecklistItem = (temp_id: string) => {
    const updated = data.checklist_items.filter((c) => c.temp_id !== temp_id);
    updateData({ checklist_items: updated });
  };

  const updateChecklistItem = (temp_id: string, updates: Partial<TemplateChecklistItem>) => {
    const updated = data.checklist_items.map((c) =>
      c.temp_id === temp_id ? { ...c, ...updates } : c
    );
    updateData({ checklist_items: updated });
  };

  if (data.phases.length === 0) {
    return (
      <div className="text-center py-12 bg-gray-50 rounded-lg">
        <ListTodo className="w-16 h-16 mx-auto text-gray-400 mb-4" />
        <p className="text-lg text-gray-600 mb-2">{t('templates.wizard.tasks.empty', 'No phases available')}</p>
        <p className="text-sm text-gray-500">
          {t('templates.wizard.tasks.emptyDescription', 'Please add at least one phase in the previous step before adding tasks.')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h3 className="text-lg font-semibold">{t('templates.wizard.tasks.title', 'Tasks')}</h3>
        <p className="text-sm text-gray-600">
          {t('templates.wizard.tasks.description', 'Add tasks to each phase. You can also add checklist items to break down tasks further.')}
        </p>
      </div>

      {/* Phase Selector */}
      <div>
        <Label>{t('templates.wizard.tasks.selectPhase', 'Select phase')}</Label>
        <CustomSelect
          value={selectedPhaseId || ''}
          onValueChange={setSelectedPhaseId}
          options={data.phases.map((p, i) => ({
            value: p.temp_id,
            label: `${i + 1}. ${p.phase_name}`,
          }))}
        />
      </div>

      {/* Tasks List */}
      <div className="space-y-3">
        {phaseTasks.length === 0 ? (
          <div className="text-center py-8 bg-gray-50 rounded-lg border-2 border-dashed border-gray-300">
            <CheckSquare className="w-12 h-12 mx-auto text-gray-400 mb-3" />
            <p className="text-gray-600 mb-4">
              {t('templates.wizard.tasks.noTasksInPhase', 'No tasks in {{phaseName}}', {
                phaseName: selectedPhase?.phase_name || t('templates.wizard.tasks.thisPhase', 'this phase'),
              })}
            </p>
            <Button id="add-first-task" onClick={addTask}>
              <Plus className="w-4 h-4 mr-2" />
              {t('templates.wizard.tasks.addFirstTask', 'Add first task')}
            </Button>
          </div>
        ) : (
          <>
            {phaseTasks
              .sort((a, b) => a.order_number - b.order_number)
              .map((task, index) => {
                const taskChecklists = data.checklist_items.filter(
                  (c) => c.task_temp_id === task.temp_id
                );

                return (
                  <div key={task.temp_id} className="p-4 bg-white border rounded-lg">
                    {editingTaskId === task.temp_id ? (
                      <div className="space-y-3">
                        <div>
                          <Label>{t('templates.wizard.tasks.taskName', 'Task name *')}</Label>
                          <Input
                            value={task.task_name}
                            onChange={(e) =>
                              updateTask(task.temp_id, { task_name: e.target.value })
                            }
                            placeholder={t('templates.wizard.tasks.taskNamePlaceholder', 'e.g., Design database schema')}
                            autoFocus
                          />
                        </div>

                        <div>
                          <Label>{t('fields.description', 'Description')}</Label>
                          <TextEditor
                            key={`wizard-task-desc-${task.temp_id}`}
                            id={`wizard-task-description-${task.temp_id}`}
                            initialContent={parseTaskRichTextContent(task.description_rich_text ?? task.description)}
                            onContentChange={(blocks: PartialBlock[]) =>
                              handleDescriptionChange(task.temp_id, blocks)
                            }
                            searchMentions={searchUsersForMentions}
                            placeholder={t('templates.wizard.tasks.descriptionPlaceholder', 'Describe what needs to be done...')}
                          />
                        </div>

                        <div>
                          <Label>{t('templates.wizard.tasks.service', 'Service (for time entries)')}</Label>
                          <CustomSelect
                            value={task.service_id || ''}
                            onValueChange={(value) =>
                              updateTask(task.temp_id, { service_id: value || undefined })
                            }
                            options={[
                              { value: '', label: t('templates.taskForm.noService', 'No service') },
                              ...services.map((s) => ({
                                value: s.service_id,
                                label: s.service_name,
                              })),
                            ]}
                          />
                          <p className="text-xs text-gray-500 mt-1">
                            {t('templates.wizard.tasks.serviceHint', 'Auto-fills service when creating time entries from tasks.')}
                          </p>
                        </div>

                        <div className="grid grid-cols-3 gap-3">
                          <div>
                            <Label>{t('templates.wizard.tasks.estimatedHours', 'Estimated hours')}</Label>
                            <Input
                              type="number"
                              min="0"
                              step="0.5"
                              value={task.estimated_hours || ''}
                              onChange={(e) =>
                                updateTask(task.temp_id, {
                                  estimated_hours: e.target.value
                                    ? parseFloat(e.target.value)
                                    : undefined,
                                })
                              }
                              placeholder={t('templates.wizard.phases.optionalPlaceholder', 'Optional')}
                            />
                          </div>

                          <div>
                            <Label>{t('templates.wizard.tasks.startOffset', 'Start offset (days)')}</Label>
                            <Input
                              id={`template-task-start-offset-${task.temp_id}`}
                              type="number"
                              min="0"
                              value={formatStartOffsetDays(task.start_offset_days)}
                              onChange={(e) =>
                                updateTask(task.temp_id, {
                                  start_offset_days: parseStartOffsetDays(e.target.value) ?? undefined,
                                })
                              }
                              placeholder={t('templates.wizard.phases.optionalPlaceholder', 'Optional')}
                            />
                          </div>

                          <div>
                            <Label>{t('templates.wizard.tasks.duration', 'Duration (days)')}</Label>
                            <Input
                              type="number"
                              min="0"
                              value={task.duration_days || ''}
                              onChange={(e) =>
                                updateTask(task.temp_id, {
                                  duration_days: e.target.value
                                    ? parseInt(e.target.value)
                                    : undefined,
                                })
                              }
                              placeholder={t('templates.wizard.phases.optionalPlaceholder', 'Optional')}
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <Label>{t('templates.wizard.tasks.taskType', 'Task type')}</Label>
                            <CustomSelect
                              value={task.task_type_key || 'task'}
                              onValueChange={(value) =>
                                updateTask(task.temp_id, { task_type_key: value })
                              }
                              options={taskTypes.map((taskType) => ({
                                value: taskType.type_key,
                                label: taskTypeLabel(taskType),
                              }))}
                            />
                          </div>

                          <div>
                            <Label>{t('templates.wizard.tasks.priority', 'Priority')}</Label>
                            <CustomSelect
                              value={task.priority_id || ''}
                              onValueChange={(value) =>
                                updateTask(task.temp_id, { priority_id: value || undefined })
                              }
                              options={[
                                { value: '', label: t('templates.wizard.tasks.noPriority', 'No priority') },
                                ...priorities.map((p) => ({
                                  value: p.priority_id,
                                  label: p.priority_name,
                                })),
                              ]}
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <Label>{t('templates.wizard.tasks.assignedTo', 'Assigned to')}</Label>
                            <UserAndTeamPicker
                              label=""
                              value={task.assigned_to || ''}
                              onValueChange={(value) =>
                                updateTask(task.temp_id, { assigned_to: value || undefined, assigned_team_id: undefined })
                              }
                              onTeamSelect={(teamId) => {
                                const team = teams.find(t => t.team_id === teamId);
                                updateTask(task.temp_id, {
                                  assigned_to: team?.manager_id || undefined,
                                  assigned_team_id: teamId,
                                });
                              }}
                              users={users}
                              teams={teams}
                              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                              getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
                              placeholder={t('templates.wizard.tasks.notAssigned', 'Not assigned')}
                            />
                          </div>

                          <div>
                            <Label>{t('templates.wizard.tasks.additionalAgents', 'Additional agents')}</Label>
                              <MultiUserPicker
                                values={task.additional_agents || []}
                                onValuesChange={(values) =>
                                  updateTask(task.temp_id, { additional_agents: values })
                                }
                                users={users.filter(u => u.user_id !== task.assigned_to)}
                                getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                              />
                          </div>
                        </div>

                        <div>
                          <Label>{t('templates.wizard.tasks.statusColumn', 'Status column')}</Label>
                          <CustomSelect
                            value={task.template_status_mapping_id || ''}
                            onValueChange={(value) =>
                              updateTask(task.temp_id, {
                                template_status_mapping_id: value || undefined
                              })
                            }
                            options={effectiveStatusMappings.map((s, i) => {
                              const statusName = s.status_id
                                ? availableStatuses.find(st => st.status_id === s.status_id)?.name
                                : s.custom_status_name;
                              return {
                                value: s.temp_id,
                                label: statusName || `${t('templates.editor.statusFallback', 'Status')} ${i + 1}`
                              };
                            })}
                            placeholder={t('templates.wizard.tasks.statusPlaceholder', 'Select status column')}
                          />
                        </div>

                        {/* Checklist Items - Available during editing */}
                        <div className="border-t pt-3 mt-3">
                          <div className="flex items-center gap-2 mb-2">
                            <h3 className="font-semibold">{t('templates.wizard.tasks.checklist', 'Checklist')}</h3>
                            <ListChecks className="h-5 w-5 text-gray-500" />
                          </div>

                          <div className="flex flex-col space-y-2 mb-3">
                            {taskChecklists.map((item) => (
                              <div
                                key={item.temp_id}
                                className="flex items-center gap-2 w-full"
                              >
                                <Checkbox
                                  checked={item.completed}
                                  onChange={(e) =>
                                    updateChecklistItem(item.temp_id, {
                                      completed: e.target.checked,
                                    })
                                  }
                                  className="flex-none"
                                />
                                <div className="flex-1">
                                  <TextArea
                                    value={item.item_name}
                                    onChange={(e) =>
                                      updateChecklistItem(item.temp_id, {
                                        item_name: e.target.value,
                                      })
                                    }
                                    onBlur={() => {
                                      // Remove empty items on blur
                                      if (!item.item_name.trim()) {
                                        removeChecklistItem(item.temp_id);
                                      }
                                    }}
                                    placeholder={t('templates.wizard.tasks.checklistItemPlaceholder', 'Checklist item')}
                                    className={`w-full ${item.completed ? 'line-through text-gray-500' : ''}`}
                                    rows={1}
                                  />
                                </div>
                                <button
                                  type="button"
                                  onClick={() => removeChecklistItem(item.temp_id)}
                                  className="text-destructive flex-none"
                                  onMouseDown={(e) => e.preventDefault()} // Prevent blur before click registers
                                >
                                  {t('common:actions.remove', 'Remove')}
                                </button>
                              </div>
                            ))}
                          </div>

                          <Button
                            id={`add-checklist-item-edit-${task.temp_id}`}
                            type="button"
                            variant="soft"
                            onClick={() => addChecklistItem(task.temp_id)}
                          >
                            {t('templates.taskForm.addChecklistItem', 'Add an item')}
                          </Button>
                        </div>

                        <div>
                          {!task.task_name.trim() && saveAttempted.has(task.temp_id) && (
                            <p className="text-sm text-destructive mb-2">
                              {t('templates.taskForm.taskNameRequired', 'Task name is required')}
                            </p>
                          )}
                          <div className="flex gap-2">
                            <Button
                              id={`save-task-${task.temp_id}`}
                              size="sm"
                              onClick={() => {
                                if (!task.task_name.trim()) {
                                  setSaveAttempted(prev => new Set([...prev, task.temp_id]));
                                } else {
                                  flushDescriptionChange(task.temp_id);
                                  setSaveAttempted(prev => {
                                    const next = new Set(prev);
                                    next.delete(task.temp_id);
                                    return next;
                                  });
                                  setEditingTaskId(null);
                                }
                              }}
                            >
                              <Check className="w-4 h-4 mr-1" />
                              {t('templates.wizard.tasks.done', 'Done')}
                            </Button>
                            <Button
                              id={`cancel-task-${task.temp_id}`}
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setSaveAttempted(prev => {
                                  const next = new Set(prev);
                                  next.delete(task.temp_id);
                                  return next;
                                });
                                if (!task.task_name.trim()) {
                                  removeTask(task.temp_id);
                                } else {
                                  flushDescriptionChange(task.temp_id);
                                  setEditingTaskId(null);
                                }
                              }}
                            >
                              <X className="w-4 h-4 mr-1" />
                              {t('common:actions.cancel', 'Cancel')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between mb-2">
                          <div className="flex-1">
                            <h4 className="font-semibold">
                              {index + 1}. {task.task_name}
                            </h4>
                            {task.description && (
                              <p className="text-sm text-gray-600 mt-1 line-clamp-2">
                                {extractTaskDescriptionText(task.description_rich_text ?? task.description)}
                              </p>
                            )}
                            <div className="flex gap-4 mt-2 text-xs text-gray-600">
                              {task.estimated_hours && <span>{task.estimated_hours}h</span>}
                              {task.duration_days && <span>{t('templates.wizard.tasks.durationSummaryShort', '{{days}} days', { days: task.duration_days })}</span>}
                              {task.task_type_key && (
                                <span className="capitalize">{task.task_type_key}</span>
                              )}
                              {taskChecklists.length > 0 && (
                                <span>{t('templates.wizard.tasks.checklistItemsSummary', '{{count}} checklist items', { count: taskChecklists.length })}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex gap-1">
                            <Button
                              id={`edit-task-${task.temp_id}`}
                              variant="ghost"
                              size="sm"
                              onClick={() => setEditingTaskId(task.temp_id)}
                            >
                              <Edit2 className="w-4 h-4" />
                            </Button>
                            <Button
                              id={`remove-task-${task.temp_id}`}
                              variant="ghost"
                              size="sm"
                              onClick={() => removeTask(task.temp_id)}
                            >
                              <Trash2 className="w-4 h-4 text-destructive" />
                            </Button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}

            <Button
              id="add-task"
              variant="outline"
              onClick={addTask}
              className="w-full"
            >
              <Plus className="w-4 h-4 mr-2" />
              {t('templates.wizard.tasks.addTaskToPhase', 'Add task to {{phaseName}}', {
                phaseName: selectedPhase?.phase_name || '',
              })}
            </Button>
          </>
        )}
      </div>

      <Alert variant="info">
        <AlertTitle>{t('templates.wizard.tasks.tipTitle', 'Tip')}</AlertTitle>
        <AlertDescription>
          {t('templates.wizard.tasks.tipDescription', 'Add checklist items to break down complex tasks into smaller steps. These will help team members track progress within each task.')}
        </AlertDescription>
      </Alert>
    </div>
  );
}
