import logger from '@alga-psa/core/logger';
import { getConnection, tenantDb, withTransaction } from '@alga-psa/db';
import type { ISlaBackend } from '@alga-psa/sla/services';
import type {
  IBusinessHoursScheduleWithEntries,
  ISlaPolicyTarget,
  ISlaStatus,
  SlaPauseReason,
  SlaRecoveryTiming,
} from '@alga-psa/sla/types';

const DEFAULT_TEMPORAL_ADDRESS =
  'temporal-frontend.temporal.svc.cluster.local:7233';
const DEFAULT_TEMPORAL_NAMESPACE = 'default';
const DEFAULT_SLA_TASK_QUEUE = 'sla-workflows';
const TEMPORAL_SLA_TICKET_DISCOVERY_CONTEXT = '__temporal_sla_ticket_discovery__';

export class TemporalSlaBackend implements ISlaBackend {
  private clientPromise: Promise<any> | null = null;

  async startSlaTracking(
    ticketId: string,
    _policyId: string,
    targets: ISlaPolicyTarget[],
    schedule: IBusinessHoursScheduleWithEntries,
    notificationThresholds?: number[],
    recoveryTiming?: SlaRecoveryTiming
  ): Promise<void> {
    const tenantId = schedule.tenant;
    if (!tenantId) {
      throw new Error('SLA workflow requires tenantId on schedule');
    }

    const client = await this.getClient();
    const workflowId = this.getWorkflowId(tenantId, ticketId);

    try {
      await client.workflow.start('slaTicketWorkflow', {
        args: [
          {
            ticketId,
            tenantId,
            policyTargets: targets,
            businessHoursSchedule: schedule,
            notificationThresholds,
            recoveryTiming,
          },
        ],
        taskQueue: this.getTaskQueue(),
        workflowId,
        workflowExecutionTimeout: '365d',
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        (error as { name?: string }).name === 'WorkflowExecutionAlreadyStartedError'
      ) {
        logger.info('[TemporalSlaBackend] SLA workflow already running', {
          workflowId,
          ticketId,
        });
        return;
      }
      throw error;
    }
  }

  async pauseSla(ticketId: string, reason: SlaPauseReason): Promise<void> {
    const handle = await this.getHandle(ticketId);
    await handle.signal('pause', { reason });
  }

  async resumeSla(ticketId: string): Promise<void> {
    const handle = await this.getHandle(ticketId);
    try {
      await handle.signal('resume');
    } catch (error) {
      if ((error as { name?: string } | null)?.name !== 'WorkflowNotFoundError') throw error;
      await this.restartSlaTracking(ticketId);
    }
  }

  /** A ticket restored by a tenant import has a paused clock but no workflow; its first resume starts one from the ticket. */
  private async restartSlaTracking(ticketId: string): Promise<void> {
    const tenantId = await this.resolveTenantId(ticketId);
    const { startSlaForTicket } = await import('@alga-psa/sla/services');
    const result = await withTransaction(await getConnection(tenantId), trx =>
      startSlaForTicket(trx, tenantId, ticketId, null, null, null));
    if (!result.success) throw new Error(result.error ?? `The SLA of ticket ${ticketId} could not be read`);
    for (const action of result.backendActions ?? []) {
      if (action.kind !== 'start' || !action.recoveryTiming) continue;
      await this.startSlaTracking(ticketId, action.policyId, action.targets, action.schedule, action.notificationThresholds, {
        ...action.recoveryTiming,
        // Pauses are counted in whole minutes, so a threshold due just after the pause may look up to a minute old.
        handledUntil: new Date(Date.now() - 60_000).toISOString(),
      });
    }
  }

  async completeSla(
    ticketId: string,
    type: 'response' | 'resolution',
    met: boolean | null
  ): Promise<void> {
    const handle = await this.getHandle(ticketId);
    const signalName = type === 'response' ? 'completeResponse' : 'completeResolution';
    await handle.signal(signalName, { met });
  }

  async cancelSla(tenantId: string, ticketId: string): Promise<void> {
    const client = await this.getClient();
    const workflowId = this.getWorkflowId(tenantId, ticketId);
    const handle = client.workflow.getHandle(workflowId);
    await handle.signal('cancel');
  }

  async getSlaStatus(ticketId: string): Promise<ISlaStatus | null> {
    const handle = await this.getHandle(ticketId);
    try {
      const state = await handle.query('getState');
      return state as ISlaStatus | null;
    } catch (error) {
      logger.error('[TemporalSlaBackend] Failed to query SLA workflow', {
        ticketId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private async getHandle(ticketId: string): Promise<any> {
    const tenantId = await this.resolveTenantId(ticketId);
    const client = await this.getClient();
    const workflowId = this.getWorkflowId(tenantId, ticketId);
    return client.workflow.getHandle(workflowId);
  }

  private async resolveTenantId(ticketId: string): Promise<string> {
    const knex = await getConnection(null);
    const ticket = await tenantDb(knex, TEMPORAL_SLA_TICKET_DISCOVERY_CONTEXT)
      .unscoped<{ tenant: string; ticket_id: string }>(
        'tickets',
        'resolve tenant id for SLA workflow ticket handle'
      )
      .where({ ticket_id: ticketId })
      .select('tenant')
      .first();

    if (!ticket?.tenant) {
      throw new Error(`Tenant ID not available for SLA workflow ticket ${ticketId}`);
    }

    return ticket.tenant;
  }

  private getWorkflowId(tenantId: string, ticketId: string): string {
    return `sla-ticket-${tenantId}-${ticketId}`;
  }

  private getTaskQueue(): string {
    return process.env.TEMPORAL_SLA_TASK_QUEUE || DEFAULT_SLA_TASK_QUEUE;
  }

  private async getClient(): Promise<any> {
    if (this.clientPromise) {
      return this.clientPromise;
    }

    this.clientPromise = (async () => {
      const mod: any = await import('@temporalio/client').catch(() => null);
      if (!mod) {
        throw new Error('Temporal client not available');
      }

      const address = process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS;
      const namespace = process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE;

      const connection = await mod.Connection.connect({ address });
      return new mod.Client({ connection, namespace });
    })();

    return this.clientPromise;
  }
}
