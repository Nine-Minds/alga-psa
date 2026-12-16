'use server';

/**
 * Server-action surface for time delegation checks. The implementation lives in
 * `../lib/timeEntryDelegationCore` so native runtimes — the Temporal worker's
 * migration appliers among them — can assert delegation without pulling a
 * `'use server'` module into a plain Node bundle.
 */
export {
  isManagerOfSubject,
  resolveManagedSubjectUserIds,
  assertCanActOnBehalf,
  assertCanApproveSubject,
} from '../lib/timeEntryDelegationCore';
