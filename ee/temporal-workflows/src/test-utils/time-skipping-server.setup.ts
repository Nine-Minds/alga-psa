import { TestWorkflowEnvironment } from '@temporalio/testing';

// The SDK gives a freshly spawned test server five seconds to accept
// connections, and a loaded CI runner sometimes misses that. Nothing has run
// against a server that never came up, so starting another one is safe.
const SLOW_START = /Failed connecting to test server/i;
const EXTRA_ATTEMPTS = 2;

const createTimeSkipping = TestWorkflowEnvironment.createTimeSkipping.bind(TestWorkflowEnvironment);

TestWorkflowEnvironment.createTimeSkipping = async (...args) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await createTimeSkipping(...args);
    } catch (error) {
      if (attempt >= EXTRA_ATTEMPTS || !(error instanceof Error) || !SLOW_START.test(error.message)) throw error;
      console.warn(`Temporal test server did not accept connections in time; starting another (${error.message})`);
    }
  }
};
