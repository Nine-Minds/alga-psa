/**
 * Stable import path for time delegation checks. The implementation lives in
 * `../lib/timeEntryDelegationCore` so native runtimes — the Temporal worker's
 * migration appliers among them — can assert delegation without pulling a
 * `'use server'` module into a plain Node bundle. This module is a plain
 * re-export, not a server-action surface: Next refuses a `'use server'` file
 * whose only exports are re-exports.
 */
export {
  isManagerOfSubject,
  resolveManagedSubjectUserIds,
  assertCanActOnBehalf,
  assertCanApproveSubject,
} from '../lib/timeEntryDelegationCore';
