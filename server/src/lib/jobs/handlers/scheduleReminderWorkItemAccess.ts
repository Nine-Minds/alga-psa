import type { Knex } from 'knex';
import { createInteractionRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { matchRulesForAction } from '@alga-psa/authorization/kernel';
import { createProjectReadDecider, type ProjectAuthorizationFields } from '@alga-psa/authorization/projectReadAuthorization';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { isReadFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';
import type { FoundScheduleWorkItem } from '@alga-psa/scheduling/lib/scheduleWorkItemDescriptor';

/** The entry has already passed the assignee's schedule and calendar access checks. */
export async function canReadReminderWorkItem(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  work: FoundScheduleWorkItem,
  entryWorkItemId: string | null,
): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  const recipient = { tenant, user_id: userId, user_type: 'internal' as const };

  switch (work.workItemType) {
    case 'ticket': {
      if (!work.ticketId || !await hasPermission(recipient, 'ticket', 'read', trx)) return false;
      const user = await User.getUserWithRoles(trx, userId);
      if (!user) return false;
      const scope = await createTicketReadScope(trx, tenant, user);
      // The descriptor combines the title and number. Both must be visible.
      const visible = projectReadableRecord('ticket', { ticket_id: work.ticketId, title: true, ticket_number: true },
        scope.rules.flatMap((rule) => rule.redactedFields ?? []));
      if (!visible?.title || !visible.ticket_number) return false;

      const ticket = db.table('tickets as t').where('t.ticket_id', work.ticketId);
      await narrowTicketQueryToReadable(trx, scope, ticket);
      return Boolean(await ticket.first('t.ticket_id'));
    }
    case 'project_task': {
      if (!entryWorkItemId || !await hasPermission(recipient, 'project', 'read', trx)) return false;
      const user = await User.getUserWithRoles(trx, userId);
      if (!user) return false;
      const task = db.table('project_tasks as pt').where('pt.task_id', entryWorkItemId);
      db.tenantJoin(task, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id');
      db.tenantJoin(task, 'projects as p', 'ph.project_id', 'p.project_id');
      const project = await task.first<ProjectAuthorizationFields>('p.project_id', 'p.client_id', 'p.assigned_to');
      if (!project) return false;

      const decide = await createProjectReadDecider(trx, tenant, user);
      const decision = await decide(project);
      return decision.allowed && Boolean(projectReadableRecord('task', {
        task_id: entryWorkItemId, task_name: true,
      }, decision.redactedFields)?.task_name);
    }
    case 'interaction': {
      if (!entryWorkItemId || !await hasPermission(recipient, 'interaction', 'read', trx)) return false;
      const interaction = db.table('interactions as i').where('i.interaction_id', entryWorkItemId);
      const scope = await resolveNarrowedReadScope(trx, { tenant, user: recipient, resourceType: 'interaction' });
      if (scope) {
        const redactions = matchRulesForAction(scope.bundleRules, 'interaction', 'read')
          .flatMap((rule) => rule.redactedFields ?? []);
        if (isReadFieldHidden(redactions, ['interaction_id', 'title', 'type_id', 'ticket_id'])) return false;
        applyReadScope(interaction, scope, {
          resourceType: 'interaction',
          adapter: createInteractionRelationshipSqlAdapter('i'),
        });
      }
      return Boolean(await interaction.first('i.interaction_id'));
    }
    case 'opportunity_step':
      return hasPermission(recipient, 'opportunities', 'read', trx);
    case 'appointment_request':
      // Native review uses schedule read permission. The scheduling provider
      // has already applied the co-managed request policy where it serves.
    case 'ad_hoc':
      return true;
    default:
      return false;
  }
}
