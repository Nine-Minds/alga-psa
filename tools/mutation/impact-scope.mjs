// The test universe is fixed before selection. Every mutant runs every suite.
export const modules = [
  'shared/billingClients/calendarMonthEndClosePolicy.ts',
  'packages/authorization/src/kernel/scope.ts',
  'shared/billingClients/dbDateOnly.ts',
  'shared/billingClients/fixedMemberRate.ts',
  'packages/core/src/lib/timeEntryDuration.ts',
  'packages/clients/src/lib/durationHelpers.ts',
];
export const suites = [
  'server/src/test/unit/billing/calendarMonthEndClosePolicy.test.ts',
  'server/src/test/unit/authorization/kernel.failClosed.test.ts',
  'shared/billingClients/__tests__/dbDateOnly.test.ts',
  'shared/billingClients/__tests__/fixedMemberRate.test.ts',
  'packages/core/src/lib/timeEntryDuration.test.ts',
  'packages/clients/src/lib/durationHelpers.test.ts',
];
