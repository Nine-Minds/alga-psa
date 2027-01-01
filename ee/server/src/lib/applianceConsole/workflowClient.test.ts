import { expect, it, vi } from 'vitest';
import { getApplianceWorkflowStatus } from './workflowClient';

const temporal = vi.hoisted(() => ({
  close: vi.fn(),
  result: vi.fn(),
}));

vi.mock('@temporalio/client', () => ({
  Connection: { connect: async () => ({ close: temporal.close }) },
  Client: class {
    workflow = {
      getHandle: () => ({
        describe: async () => ({ status: { name: 'COMPLETED' }, memo: { auditLogId: 'audit-id' } }),
        result: temporal.result,
      }),
    };
  },
}));

it('keeps the connection open until the completed workflow result has settled', async () => {
  const events: string[] = [];
  temporal.close.mockImplementation(async () => { events.push('closed'); });
  temporal.result.mockImplementation(async () => {
    await Promise.resolve();
    events.push('result read');
    return { updated: true };
  });

  await expect(getApplianceWorkflowStatus('workflow-id')).resolves.toEqual({
    workflow_id: 'workflow-id',
    audit_log_id: 'audit-id',
    state: 'completed',
    result: { updated: true },
  });
  expect(events).toEqual(['result read', 'closed']);
});
