'use server';

import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { v4 as uuidv4 } from 'uuid';
import {
  WorkflowTaskModel,
  WorkflowTaskStatus,
  assertWorkflowTaskOpen,
  loadAuthorizedWorkflowTask,
  resolveWorkflowTaskSubject,
  updateAuthorizedWorkflowTask,
  workflowTaskChangedError,
  type IWorkflowTask,
  type TaskDetails,
  type TaskQueryParams,
  type TaskQueryResult,
  type TaskSubmissionParams,
} from '@alga-psa/workflows/persistence';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { revalidatePath } from "next/cache";
import {
  submitTaskFormForApi,
  getUserTasksForApi,
  getTaskDetailsForApi,
  claimTaskForApi,
  unclaimTaskForApi,
} from './taskInboxCore';

//TODO: we need to fix withTransaction to work with passed knex instances

/**
 * Submit a task form.
 *
 * The business logic + form validation live in `submitTaskFormForApi`; this wrapper only
 * resolves the session user/tenant. The v1 REST API calls the core directly with an
 * API-key-resolved identity so both paths stay identical.
 */
export const submitTaskForm = withAuth(async (user, { tenant }, params: TaskSubmissionParams): Promise<{ success: boolean }> => {
  return submitTaskFormForApi(user, tenant, params);
});

/**
 * Get tasks for the current user.
 */
export const getUserTasks = withAuth(async (user, { tenant }, params?: TaskQueryParams): Promise<TaskQueryResult> => {
  return getUserTasksForApi(user, tenant, params);
});

/**
 * Get task details (including the resolved form schema).
 */
export const getTaskDetails = withAuth(async (user, { tenant }, taskId: string): Promise<TaskDetails> => {
  return getTaskDetailsForApi(user, tenant, taskId);
});

/**
 * Claim a task.
 */
export const claimTask = withAuth(async (user, { tenant }, taskId: string): Promise<{ success: boolean }> => {
  return claimTaskForApi(user, tenant, taskId);
});

/**
 * Unclaim a task.
 */
export const unclaimTask = withAuth(async (user, { tenant }, taskId: string): Promise<{ success: boolean }> => {
  return unclaimTaskForApi(user, tenant, taskId);
});

/**
 * Dismiss a task
 * This completes the task with resolution data indicating it was dismissed
 */
export const dismissTask = withAuth(async (user, { tenant }, taskId: string): Promise<{ success: boolean }> => {
  try {
    const { knex } = await createTenantKnex();

    const userId = user?.user_id;

    if (!userId) {
      throw new Error('User not authenticated');
    }
    
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const subject = await resolveWorkflowTaskSubject(trx, tenant, user);
      const task = await loadAuthorizedWorkflowTask<IWorkflowTask>(trx, tenant, subject, taskId, { forUpdate: true });
      assertWorkflowTaskOpen(task, 'dismissed');

      // Create dismiss resolution data
      const dismissResolutionData = {
        dismissed: true,
        dismissedBy: userId,
        dismissedAt: new Date().toISOString(),
        reason: 'dismissed_by_user'
      };
      
      // Complete task with dismiss resolution data
      const completed = await WorkflowTaskModel.completeTask(
        trx,
        tenant,
        taskId,
        dismissResolutionData,
        task.status,
        userId
      );
      if (!completed) {
        throw workflowTaskChangedError();
      }
      
      // Add task history entry
      await WorkflowTaskModel.addTaskHistory(
        trx,
        tenant,
        {
          task_id: taskId,
          tenant,
          action: 'dismiss',
          from_status: task.status,
          to_status: WorkflowTaskStatus.COMPLETED,
          user_id: userId,
          details: { dismissed: true }
        }
      );
      
      const taskCompletionEventId = uuidv4();
      void taskCompletionEventId;
      
      return { success: true };
    });
  } catch (error) {
    console.error(`Error dismissing task ${taskId}:`, error);
    throw error;
  } finally {
    // Revalidate cache to refresh UI
    revalidatePath('/msp/user-activities');
  }
});

/**
 * Hide a task from the user's view
 */
export const hideTask = withAuth(async (user, { tenant }, taskId: string): Promise<{ success: boolean }> => {
  try {
    const { knex } = await createTenantKnex();

    const userId = user?.user_id;

    if (!userId) {
      throw new Error('User not authenticated');
    }
    
    // Use transaction to update task and add history
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const subject = await resolveWorkflowTaskSubject(trx, tenant, user);
      const task = await loadAuthorizedWorkflowTask<IWorkflowTask>(trx, tenant, subject, taskId, { forUpdate: true });

      // Update task to mark as hidden
      await updateAuthorizedWorkflowTask(trx, tenant, task, {
        is_hidden: true,
        hidden_at: new Date(),
        hidden_by: userId
      });
      
      // Add task history entry
      await WorkflowTaskModel.addTaskHistory(
        trx,
        tenant,
        {
          task_id: taskId,
          tenant,
          action: 'hide',
          user_id: userId,
          details: { hidden_by: userId }
        }
      );
      
      return { success: true };
    });
  } catch (error) {
    console.error(`Error hiding task ${taskId}:`, error);
    throw error;
  } finally {
    // Revalidate cache to refresh UI
    revalidatePath('/msp/user-activities');
  }
});

/**
 * Unhide a task to make it visible again
 */
export const unhideTask = withAuth(async (user, { tenant }, taskId: string): Promise<{ success: boolean }> => {
  try {
    const { knex } = await createTenantKnex();

    const userId = user?.user_id;

    if (!userId) {
      throw new Error('User not authenticated');
    }
    
    // Use transaction to update task and add history
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const subject = await resolveWorkflowTaskSubject(trx, tenant, user);
      const task = await loadAuthorizedWorkflowTask<IWorkflowTask>(trx, tenant, subject, taskId, { forUpdate: true });

      // Update task to mark as not hidden
      await updateAuthorizedWorkflowTask(trx, tenant, task, {
        is_hidden: false,
        hidden_at: null,
        hidden_by: null
      });
      
      // Add task history entry
      await WorkflowTaskModel.addTaskHistory(
        trx,
        tenant,
        {
          task_id: taskId,
          tenant,
          action: 'unhide',
          user_id: userId,
          details: { unhidden_by: userId }
        }
      );
      
      return { success: true };
    });
  } catch (error) {
    console.error(`Error unhiding task ${taskId}:`, error);
    throw error;
  } finally {
    // Revalidate cache to refresh UI
    revalidatePath('/msp/user-activities');
  }
});
