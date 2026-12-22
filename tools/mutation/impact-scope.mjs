// The test universe is fixed before selection. Every mutant runs every suite.
const dateModule = 'shared/billingClients/dbDateOnly.ts';
const colocated = [
  'packages/core/src/lib/timeEntryDuration',
  'packages/clients/src/lib/durationHelpers',
  'packages/inventory/src/lib/salesOrderState',
  'packages/scheduling/src/lib/resourceCapacity',
  'packages/projects/src/lib/projectTaskWebhookChanges',
  'packages/notifications/src/actions/internal-notification-actions/priorityResolution',
];
export const modules = [
  'shared/billingClients/calendarMonthEndClosePolicy.ts',
  'packages/authorization/src/kernel/scope.ts',
  dateModule,
  'shared/billingClients/fixedMemberRate.ts',
  ...colocated.map(file => file + '.ts'),
];
export const suites = [
  'server/src/test/unit/billing/calendarMonthEndClosePolicy.test.ts',
  'server/src/test/unit/authorization/kernel.failClosed.test.ts',
  'shared/billingClients/__tests__/dbDateOnly.test.ts',
  'shared/billingClients/__tests__/fixedMemberRate.test.ts',
  ...colocated.map(file => file + '.test.ts'),
];

export const campaigns = [
  { zone: 'UTC', modules, directory: 'reports/mutation/impact' },
  ...['America/New_York', 'Asia/Tokyo'].map(zone => ({
    zone, modules: [dateModule], directory: 'reports/mutation/impact/' + zone.replace('/', '-'),
  })),
];
