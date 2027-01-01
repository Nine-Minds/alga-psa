import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityFailure, ApplicationFailure } from '@temporalio/common';
import { WorkflowFailedError } from '@temporalio/client';
import { connectToTemporal, workflowError } from '../../../../server/scripts/appliance-license-workflow.mjs';

test('connectToTemporal preserves the Temporal Connection static receiver', async () => {
  const options = { address: 'temporal.example.test:7233' };
  let connectCalls = 0;
  const connection = {
    ensureConnected: async () => {},
  };

  class FakeConnection {
    static lazy(receivedOptions) {
      assert.equal(this, FakeConnection);
      assert.deepEqual(receivedOptions, options);
      return connection;
    }

    static async connect(receivedOptions) {
      connectCalls += 1;
      const created = this.lazy(receivedOptions);
      await created.ensureConnected();
      return created;
    }
  }

  assert.equal(await connectToTemporal(options, FakeConnection), connection);
  assert.equal(connectCalls, 1);
});

test('workflowError reports the code and message of the activity failure', () => {
  const refused = ApplicationFailure.nonRetryable('This code belongs to a different registration.', 'tenant_mismatch');
  const activity = new ActivityFailure('Activity task failed', 'applianceLicenseRedeemActivity', '1', 'NON_RETRYABLE_FAILURE', 'worker', refused);
  assert.deepEqual(workflowError(new WorkflowFailedError('Workflow execution failed', activity, 'NON_RETRYABLE_FAILURE')), {
    ok: false, code: 'tenant_mismatch', error: 'This code belongs to a different registration.',
  });
});

test('workflowError keeps the untyped fallback', () => {
  const failed = new Error('Workflow execution failed', { cause: new Error('Workflow terminated') });
  assert.deepEqual(workflowError(failed), { ok: false, code: 'workflow_failed', error: 'Workflow terminated' });
  assert.deepEqual(workflowError(new Error('connect ECONNREFUSED')), { ok: false, code: 'workflow_failed', error: 'connect ECONNREFUSED' });
});
