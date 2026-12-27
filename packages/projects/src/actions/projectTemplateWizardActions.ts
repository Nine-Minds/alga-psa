'use server';

import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { associateCopiedTaskDescriptionImages } from '@shared/lib/taskDescriptionUploadSession';

import { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IProjectTemplateTask, IUser } from '@alga-psa/types';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { OrderingService } from '../lib/orderingUtils';
import type {
  TemplateTask,
  TemplateWizardData,
} from '@alga-psa/projects/types/templateWizard';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type ProjectTemplateWizardActionError = ActionMessageError | ActionPermissionError;

function projectTemplateWizardActionErrorFrom(error: unknown): ProjectTemplateWizardActionError | null {
  if (!(error instanceof Error)) {
    return null;
  }

  if (error.message.includes('Permission denied')) {
    return permissionError(error.message, /description/i.test(error.message) ? 'projects:errors.permissions.descriptionImages' : undefined);
  }

  if (
    error.message === 'Template name is required' ||
    error.message === 'New template name is required' ||
    error.message === 'Template not found' ||
    error.message === 'Source template not found' ||
    error.message === 'Template validation failed. Please review the template details and try again.'
  ) {
    return actionError(error.message);
  }

  return null;
}

type SourceTemplateStatusMappingRow = {
  status_id?: string | null;
  standard_status_id?: string | null;
  unresolved_status_id?: string | null;
  unresolved_reason?: string | null;
  status_source?: string | null;
  custom_status_name?: string | null;
  display_order: number;
};

type SourceTemplatePhaseRow = {
  template_phase_id: string;
  phase_name: string;
  description?: string | null;
  duration_days?: number | null;
  start_offset_days?: number | null;
  order_key: string;
};

function getTaskMarkdownDescription(task: TemplateTask): string | null {
  if (task.description_rich_text) {
    return convertBlockNoteToMarkdown(task.description_rich_text);
  }

  return task.description || null;
}

async function checkPermission(
  user: IUser,
  resource: string,
  action: string,
  knexConnection?: Knex | Knex.Transaction
): Promise<void> {
  const hasPermissionResult = await hasPermission(user, resource, action, knexConnection);
  if (!hasPermissionResult) {
    throw new Error(`Permission denied: Cannot ${action} ${resource}`);
  }
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * Create a template from wizard data
 */
export const createTemplateFromWizard = withAuth(async (user, { tenant }, data: TemplateWizardData): Promise<string | ProjectTemplateWizardActionError> => {
  try {
  // Validate required fields
  if (!data.template_name?.trim()) {
    throw new Error('Template name is required');
  }

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    await checkPermission(user, 'project', 'create', trx);

    // 1. Create the template
    const [template] = await tenantScopedTable(trx, 'project_templates', tenant)
      .insert({
        tenant,
        template_name: data.template_name.trim(),
        description: data.description?.trim() || null,
        category: data.category?.trim() || null,
        created_by: user.user_id,
        use_count: 0,
        client_portal_config: data.client_portal_config ? JSON.stringify(data.client_portal_config) : null,
      })
      .returning('*');

    // 2. Create phases with proper ordering
    const phaseMap = new Map<string, string>(); // temp_id → template_phase_id
    if (data.phases && data.phases.length > 0) {
      const sortedPhases = [...data.phases].sort((a, b) => a.order_number - b.order_number);
      const orderKeys = OrderingService.generateInitialKeys(sortedPhases.length);

      for (let i = 0; i < sortedPhases.length; i++) {
        const phase = sortedPhases[i];
        const [newPhase] = await tenantScopedTable(trx, 'project_template_phases', tenant)
          .insert({
            tenant,
            template_id: template.template_id,
            phase_name: phase.phase_name,
            description: phase.description || null,
            duration_days: phase.duration_days || null,
            start_offset_days: phase.start_offset_days || 0,
            order_key: orderKeys[i],
          })
          .returning('*');

        phaseMap.set(phase.temp_id, newPhase.template_phase_id);
      }
    }

    // 3. Create status mappings after phases so phase-scoped mappings can reference template_phase_id
    const statusMappingMap = new Map<string, string>(); // temp_id → template_status_mapping_id
    if (data.status_mappings && data.status_mappings.length > 0) {
      for (const mapping of data.status_mappings) {
        const hasTenantStatus = Boolean(mapping.status_id);
        const hasCustomName = Boolean(mapping.custom_status_name?.trim());
        if (!hasTenantStatus && !hasCustomName) {
          throw new Error('Template validation failed. Please review the template details and try again.');
        }

        const [newMapping] = await tenantScopedTable(trx, 'project_template_status_mappings', tenant)
          .insert({
            tenant,
            template_id: template.template_id,
            template_phase_id: mapping.template_phase_id
              ? phaseMap.get(mapping.template_phase_id) || null
              : null,
            status_id: hasTenantStatus ? mapping.status_id : null,
            standard_status_id: null,
            unresolved_status_id: null,
            unresolved_reason: null,
            status_source: hasTenantStatus ? 'tenant' : 'inline',
            custom_status_name: mapping.custom_status_name || null,
            custom_status_color: mapping.custom_status_color || null,
            display_order: mapping.display_order,
          })
          .returning('*');

        statusMappingMap.set(mapping.temp_id, newMapping.template_status_mapping_id);
      }
    }

    // 4. Create tasks with proper ordering per phase
    const taskMap = new Map<string, string>(); // temp_id → template_task_id
    if (data.tasks && data.tasks.length > 0) {
      // Group tasks by phase
      const tasksByPhase = new Map<string, TemplateTask[]>();
      data.tasks.forEach((task) => {
        const tasks = tasksByPhase.get(task.phase_temp_id) || [];
        tasks.push(task);
        tasksByPhase.set(task.phase_temp_id, tasks);
      });

      // Insert tasks for each phase
      for (const [phaseTempId, phaseTasks] of tasksByPhase.entries()) {
        const templatePhaseId = phaseMap.get(phaseTempId);
        if (!templatePhaseId) continue;

        const sortedTasks = [...phaseTasks].sort((a, b) => a.order_number - b.order_number);
        const orderKeys = OrderingService.generateInitialKeys(sortedTasks.length);

        for (let i = 0; i < sortedTasks.length; i++) {
          const task = sortedTasks[i];

          // Map temp status mapping ID to actual template status mapping ID
          const templateStatusMappingId = task.template_status_mapping_id
            ? statusMappingMap.get(task.template_status_mapping_id)
            : null;

          const [newTask] = await tenantScopedTable(trx, 'project_template_tasks', tenant)
            .insert({
              tenant,
              template_phase_id: templatePhaseId,
              task_name: task.task_name,
              description: getTaskMarkdownDescription(task),
              description_rich_text: task.description_rich_text || null,
              // Convert from hours (wizard UI) to minutes (storage)
              estimated_hours: task.estimated_hours ? Math.round(task.estimated_hours * 60) : null,
              duration_days: task.duration_days || null,
              start_offset_days: task.start_offset_days ?? null,
              task_type_key: task.task_type_key || 'task',
              priority_id: task.priority_id || null,
              assigned_to: task.assigned_to || null,
              assigned_team_id: task.assigned_team_id || null,
              template_status_mapping_id: templateStatusMappingId || null,
              service_id: task.service_id || null,
              order_key: orderKeys[i],
            })
            .returning('*');

          await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.template_task_id, newTask, 'template', undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });
          taskMap.set(task.temp_id, newTask.template_task_id);
        }
      }
    }

    // 5. Create additional agents for tasks
    if (data.tasks && data.tasks.length > 0) {
      for (const task of data.tasks) {
        if (task.additional_agents && task.additional_agents.length > 0) {
          const templateTaskId = taskMap.get(task.temp_id);
          if (templateTaskId) {
            const agentInserts = task.additional_agents.map((userId) => ({
              tenant,
              template_task_id: templateTaskId,
              user_id: userId,
            }));
            await tenantScopedTable(trx, 'project_template_task_resources', tenant).insert(agentInserts);
          }
        }
      }
    }

    // 6. Create checklist items
    if (data.checklist_items && data.checklist_items.length > 0) {
      const checklistInserts = data.checklist_items
        .filter((item) => {
          const templateTaskId = taskMap.get(item.task_temp_id);
          return templateTaskId && item.item_name.trim();
        })
        .map((item) => ({
          tenant,
          template_task_id: taskMap.get(item.task_temp_id)!,
          item_name: item.item_name.trim(),
          description: item.description?.trim() || null,
          order_number: item.order_number,
          completed: item.completed ?? false,
        }));

      if (checklistInserts.length > 0) {
        await tenantScopedTable(trx, 'project_template_checklist_items', tenant).insert(checklistInserts);
      }
    }

    return template.template_id;
  });
  } catch (error) {
    const expected = projectTemplateWizardActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Update an existing template with full wizard data (for editor save)
 */
export const updateTemplateFromEditor = withAuth(async (user, { tenant }, templateId: string, data: TemplateWizardData): Promise<void | ProjectTemplateWizardActionError> => {
  try {
  // Validate required fields
  if (!data.template_name?.trim()) {
    throw new Error('Template name is required');
  }

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    await checkPermission(user, 'project', 'update', trx);

    // Verify template exists
    const template = await tenantScopedTable(trx, 'project_templates', tenant)
      .where({ template_id: templateId })
      .forUpdate().first();

    if (!template) {
      throw new Error('Template not found');
    }

    // 1. Update template metadata
    await tenantScopedTable(trx, 'project_templates', tenant)
      .where({ template_id: templateId })
      .update({
        template_name: data.template_name.trim(),
        description: data.description?.trim() || null,
        category: data.category?.trim() || null,
        client_portal_config: data.client_portal_config ? JSON.stringify(data.client_portal_config) : null,
        updated_at: trx.fn.now(),
      });

    // Keep old image ownership readable until replacement tasks have acquired
    // their own references, including when the original project no longer exists.
    const oldMappings = await tenantScopedTable(trx, 'project_template_status_mappings', tenant)
      .where({ template_id: templateId }).pluck('template_status_mapping_id');
    const oldPhases = await tenantScopedTable(trx, 'project_template_phases', tenant)
      .where({ template_id: templateId }).pluck('template_phase_id');
    const oldTasks: IProjectTemplateTask[] = await tenantScopedTable(trx, 'project_template_tasks', tenant)
      .whereIn('template_phase_id', oldPhases).forUpdate().select('*');
    const previousTasks = new Map<string, IProjectTemplateTask>(oldTasks.map(task => [task.template_task_id, task]));

    // 4. Recreate phases with proper ordering
    const phaseMap = new Map<string, string>();
    if (data.phases && data.phases.length > 0) {
      const sortedPhases = [...data.phases].sort((a, b) => a.order_number - b.order_number);
      const orderKeys = OrderingService.generateInitialKeys(sortedPhases.length);

      for (let i = 0; i < sortedPhases.length; i++) {
        const phase = sortedPhases[i];
        const [newPhase] = await tenantScopedTable(trx, 'project_template_phases', tenant)
          .insert({
            tenant,
            template_id: templateId,
            phase_name: phase.phase_name,
            description: phase.description || null,
            duration_days: phase.duration_days || null,
            start_offset_days: phase.start_offset_days || 0,
            order_key: orderKeys[i],
          })
          .returning('*');

        phaseMap.set(phase.temp_id, newPhase.template_phase_id);
      }
    }

    const statusMappingMap = new Map<string, string>();
    if (data.status_mappings && data.status_mappings.length > 0) {
      for (const mapping of data.status_mappings) {
        const hasTenantStatus = Boolean(mapping.status_id);
        const hasCustomName = Boolean(mapping.custom_status_name?.trim());
        if (!hasTenantStatus && !hasCustomName) {
          throw new Error('Template validation failed. Please review the template details and try again.');
        }

        const [newMapping] = await tenantScopedTable(trx, 'project_template_status_mappings', tenant)
          .insert({
            tenant,
            template_id: templateId,
            template_phase_id: mapping.template_phase_id
              ? phaseMap.get(mapping.template_phase_id) || null
              : null,
            status_id: hasTenantStatus ? mapping.status_id : null,
            standard_status_id: null,
            unresolved_status_id: null,
            unresolved_reason: null,
            status_source: hasTenantStatus ? 'tenant' : 'inline',
            custom_status_name: mapping.custom_status_name || null,
            custom_status_color: mapping.custom_status_color || null,
            display_order: mapping.display_order,
          })
          .returning('*');

        statusMappingMap.set(mapping.temp_id, newMapping.template_status_mapping_id);
      }
    }

    // 5. Recreate tasks
    const taskMap = new Map<string, string>();
    if (data.tasks && data.tasks.length > 0) {
      const tasksByPhase = new Map<string, TemplateTask[]>();
      data.tasks.forEach((task) => {
        const tasks = tasksByPhase.get(task.phase_temp_id) || [];
        tasks.push(task);
        tasksByPhase.set(task.phase_temp_id, tasks);
      });

      for (const [phaseTempId, phaseTasks] of tasksByPhase.entries()) {
        const templatePhaseId = phaseMap.get(phaseTempId);
        if (!templatePhaseId) continue;

        const sortedTasks = [...phaseTasks].sort((a, b) => a.order_number - b.order_number);
        const orderKeys = OrderingService.generateInitialKeys(sortedTasks.length);

        for (let i = 0; i < sortedTasks.length; i++) {
          const task = sortedTasks[i];

          // Map temp status mapping ID to actual template status mapping ID
          const templateStatusMappingId = task.template_status_mapping_id
            ? statusMappingMap.get(task.template_status_mapping_id)
            : null;

          const [newTask] = await tenantScopedTable(trx, 'project_template_tasks', tenant)
            .insert({
              tenant,
              template_phase_id: templatePhaseId,
              task_name: task.task_name,
              description: getTaskMarkdownDescription(task),
              description_rich_text: task.description_rich_text || null,
              // Convert from hours (wizard UI) to minutes (storage)
              estimated_hours: task.estimated_hours ? Math.round(task.estimated_hours * 60) : null,
              duration_days: task.duration_days || null,
              start_offset_days: task.start_offset_days ?? null,
              task_type_key: task.task_type_key || 'task',
              priority_id: task.priority_id || null,
              assigned_to: task.assigned_to || null,
              assigned_team_id: task.assigned_team_id || null,
              template_status_mapping_id: templateStatusMappingId || null,
              service_id: task.service_id || null,
              order_key: orderKeys[i],
            })
            .returning('*');

          await associateCopiedTaskDescriptionImages(
            trx, tenant, user, newTask.template_task_id, newTask, 'template', previousTasks.get(task.temp_id), { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) },
          );
          taskMap.set(task.temp_id, newTask.template_task_id);
        }
      }
    }

    // 6. Recreate additional agents for tasks
    if (data.tasks && data.tasks.length > 0) {
      for (const task of data.tasks) {
        if (task.additional_agents && task.additional_agents.length > 0) {
          const templateTaskId = taskMap.get(task.temp_id);
          if (templateTaskId) {
            const agentInserts = task.additional_agents.map((userId) => ({
              tenant,
              template_task_id: templateTaskId,
              user_id: userId,
            }));
            await tenantScopedTable(trx, 'project_template_task_resources', tenant).insert(agentInserts);
          }
        }
      }
    }

    // 7. Recreate checklist items
    if (data.checklist_items && data.checklist_items.length > 0) {
      const checklistInserts = data.checklist_items
        .filter((item) => {
          const templateTaskId = taskMap.get(item.task_temp_id);
          return templateTaskId && item.item_name.trim();
        })
        .map((item) => ({
          tenant,
          template_task_id: taskMap.get(item.task_temp_id)!,
          item_name: item.item_name.trim(),
          description: item.description?.trim() || null,
          order_number: item.order_number,
          completed: item.completed ?? false,
        }));

      if (checklistInserts.length > 0) {
        await tenantScopedTable(trx, 'project_template_checklist_items', tenant).insert(checklistInserts);
      }
    }

    await tenantScopedTable(trx, 'project_template_status_mappings', tenant)
      .whereIn('template_status_mapping_id', oldMappings).delete();
    await tenantScopedTable(trx, 'project_template_phases', tenant)
      .whereIn('template_phase_id', oldPhases).delete();
  });
  } catch (error) {
    const expected = projectTemplateWizardActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Save a copy of a template as a new template (Save As functionality)
 */
export const saveTemplateAsNew = withAuth(async (user, { tenant }, sourceTemplateId: string, newTemplateName: string): Promise<string | ProjectTemplateWizardActionError> => {
  try {
  if (!newTemplateName?.trim()) {
    throw new Error('New template name is required');
  }

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    await checkPermission(user, 'project', 'create', trx);

    // Get source template with all details
    const sourceTemplate = await tenantScopedTable(trx, 'project_templates', tenant)
      .where({ template_id: sourceTemplateId })
      .first();

    if (!sourceTemplate) {
      throw new Error('Source template not found');
    }

    // Create new template
    const [newTemplate] = await tenantScopedTable(trx, 'project_templates', tenant)
      .insert({
        tenant,
        template_name: newTemplateName.trim(),
        description: sourceTemplate.description,
        category: sourceTemplate.category,
        created_by: user.user_id,
        use_count: 0,
        client_portal_config: sourceTemplate.client_portal_config,
      })
      .returning('*');

    // Copy status mappings
    const statusMappings = await tenantScopedTable(trx, 'project_template_status_mappings', tenant)
      .where({ template_id: sourceTemplateId }) as SourceTemplateStatusMappingRow[];

    if (statusMappings.length > 0) {
      const statusInserts = statusMappings.map((mapping) => ({
        tenant,
        template_id: newTemplate.template_id,
        status_id: mapping.status_id,
        standard_status_id: mapping.standard_status_id,
        unresolved_status_id: mapping.unresolved_status_id,
        unresolved_reason: mapping.unresolved_reason,
        status_source: mapping.status_source,
        custom_status_name: mapping.custom_status_name,
        display_order: mapping.display_order,
      }));
      await tenantScopedTable(trx, 'project_template_status_mappings', tenant).insert(statusInserts);
    }

    // Copy phases
    const sourcePhases = await tenantScopedTable(trx, 'project_template_phases', tenant)
      .where({ template_id: sourceTemplateId })
      .orderBy('order_key') as SourceTemplatePhaseRow[];

    const phaseMap = new Map<string, string>();

    for (const phase of sourcePhases) {
      const [newPhase] = await tenantScopedTable(trx, 'project_template_phases', tenant)
        .insert({
          tenant,
          template_id: newTemplate.template_id,
          phase_name: phase.phase_name,
          description: phase.description,
          duration_days: phase.duration_days,
          start_offset_days: phase.start_offset_days,
          order_key: phase.order_key,
        })
        .returning('*');

      phaseMap.set(phase.template_phase_id, newPhase.template_phase_id);
    }

    // Copy tasks
    const sourceTasks = await tenantScopedTable(trx, 'project_template_tasks', tenant)
      .whereIn(
        'template_phase_id',
        sourcePhases.map((p) => p.template_phase_id)
      )
      .orderBy('order_key');

    const taskMap = new Map<string, string>();

    for (const task of sourceTasks) {
      const newPhaseId = phaseMap.get(task.template_phase_id);
      if (!newPhaseId) continue;

      const [newTask] = await tenantScopedTable(trx, 'project_template_tasks', tenant)
        .insert({
          tenant,
          template_phase_id: newPhaseId,
          task_name: task.task_name,
          description: task.description,
          description_rich_text: task.description_rich_text,
          estimated_hours: task.estimated_hours,
          duration_days: task.duration_days,
          start_offset_days: task.start_offset_days ?? null,
          task_type_key: task.task_type_key,
          priority_id: task.priority_id,
          assigned_to: task.assigned_to,
          assigned_team_id: task.assigned_team_id || null,
          template_status_mapping_id: task.template_status_mapping_id,
          service_id: task.service_id || null,
          order_key: task.order_key,
        })
        .returning('*');

      await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.template_task_id, newTask, 'template', undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });
      taskMap.set(task.template_task_id, newTask.template_task_id);
    }

    // Copy dependencies
    const sourceDeps = await tenantScopedTable(trx, 'project_template_dependencies', tenant)
      .where({ template_id: sourceTemplateId });

    for (const dep of sourceDeps) {
      const newPred = taskMap.get(dep.predecessor_task_id);
      const newSucc = taskMap.get(dep.successor_task_id);

      if (newPred && newSucc) {
        await tenantScopedTable(trx, 'project_template_dependencies', tenant).insert({
          tenant,
          template_id: newTemplate.template_id,
          predecessor_task_id: newPred,
          successor_task_id: newSucc,
          dependency_type: dep.dependency_type,
          lead_lag_days: dep.lead_lag_days,
          notes: dep.notes,
        });
      }
    }

    // Copy checklists
    if (taskMap.size > 0) {
      const sourceChecklists = await tenantScopedTable(trx, 'project_template_checklist_items', tenant)
        .whereIn('template_task_id', Array.from(taskMap.keys()));

      for (const item of sourceChecklists) {
        const newTaskId = taskMap.get(item.template_task_id);
        if (newTaskId) {
          await tenantScopedTable(trx, 'project_template_checklist_items', tenant).insert({
            tenant,
            template_task_id: newTaskId,
            item_name: item.item_name,
            description: item.description,
            order_number: item.order_number,
            completed: item.completed ?? false,
          });
        }
      }
    }

    // Publish event
    return newTemplate.template_id;
  });
  } catch (error) {
    const expected = projectTemplateWizardActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
