import { defineConfig } from 'vitest/config';
import path from 'path';
import { exportedSourceAliases } from '../../scripts/lib/vitest-exported-source-aliases.mjs';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    // The older tests/*.test.tsx files predate tsx inclusion here and no
    // longer collect/pass; they stay dormant until repaired, so the tsx
    // suites that do pass are listed explicitly instead of globbed.
    include: [
      'tests/**/*.test.ts',
      'src/**/*.test.ts',
      'tests/AvailabilitySettings.component.test.tsx',
      'tests/timeEntryProvider.defaultService.test.tsx',
      'tests/timeEntryProvider.actionBoundary.test.tsx',
      'tests/calendarSharePicker.component.test.tsx',
      'tests/timeEntryDialog.saveFailure.test.tsx',
      'src/components/time-management/time-entry/time-sheet/TimeEntryDialog.stopwatch.test.tsx',
      'src/components/time-management/time-entry/time-sheet/TimeEntryDialog.deleteRefusal.test.tsx',
      'src/components/time-management/approvals/ManagerApprovalDashboard.selfApproval.test.tsx',
      'tests/agentScheduleView.test.tsx',
      'tests/TechnicianDispatchDashboard.scheduleBounds.test.tsx',
      'tests/SchedulePage.accessRetry.test.tsx',
      'tests/SchedulePage.dialogRestore.test.tsx',
      'tests/SchedulePage.headerStability.test.tsx',
      'tests/SchedulePage.requestDeepLink.test.tsx',
      'tests/AppointmentRequestsPanel.highlight.test.tsx',
      'tests/entryPopup.slotDraftPersistence.test.tsx',
      'tests/entryPopup.assigneeOptions.test.tsx',
      'tests/entryPopup.teamsMeetingRefresh.test.tsx',
      'tests/entryPopup.startEndSync.test.tsx',
      'tests/scheduleCalendar.teamsMeetingRefresh.test.tsx',
      'tests/scheduleCalendar.entryDeepLink.test.tsx',
      'tests/SchedulePage.entryDeepLink.test.tsx',
      'tests/monthScheduleChip.calendarColor.test.tsx',
      'tests/timeEntryLauncher.test.tsx',
      'tests/schedulingProjectTaskDetails.activityGroup.test.tsx',
      'tests/suggestedEntriesSection.test.tsx',
      'tests/newWorkItemTimeEntry.test.tsx',
      'tests/stopwatchProvider.test.tsx',
      'tests/timeEntryDialog.saveLifecycle.test.tsx',
      'tests/timeSheetClient.lockedEntryMessage.test.tsx',
      'tests/timeEntryDialog.operationalMode.test.tsx',
      'tests/timeEntryEditForm.operationalMode.test.tsx',
      'tests/timeEntryEditForm.duration.test.tsx',
      'tests/commentTimeLogFields.test.tsx',
      'tests/timeSheetHeader.operationalMode.test.tsx',
      'tests/timePeriodList.settingsLink.test.tsx',
      'tests/workItemDrawer.adHocAssignees.test.tsx',
      'tests/dispatchAdHocDetail.assignees.test.tsx',
    ],
    // 20s, matching the other heavy action-layer packages (billing, tickets,
    // client-portal, integrations). Mock factories here close over module-level
    // consts, so tests must defer to `await import(...)` inside the test body;
    // the first test to do so pays the entire cold transform of the
    // source-aliased graph aliased below (~1.2s idle, 10s+ on a loaded CI
    // runner) while every later test in the file runs in ~1ms.
    testTimeout: 20000,
  },
  resolve: {
    alias: [
      { find: /^@alga-psa\/reference-data\/(.*)$/, replacement: path.resolve(__dirname, '../reference-data/src/$1') },
      // Lets component tests vi.mock the same specifier the components import.
      { find: /^@alga-psa\/scheduling\/actions$/, replacement: path.resolve(__dirname, 'src/actions/index.ts') },
      { find: /^@alga-psa\/scheduling\/actions\/(.*)$/, replacement: path.resolve(__dirname, 'src/actions/$1') },
      // EntryPopup/ScheduleCalendar self-import deep component paths the
      // package's exports map does not publish; resolve those from source.
      { find: /^@alga-psa\/scheduling\/components\/(.*)$/, replacement: path.resolve(__dirname, 'src/components/$1') },
      // Must precede the @alga-psa/auth alias, whose regex would otherwise
      // swallow "@alga-psa/authorization/..." specifiers.
      { find: /^@alga-psa\/authorization(.*)$/, replacement: path.resolve(__dirname, '../authorization/src$1') },
      { find: /^@alga-psa\/auth(.*)$/, replacement: path.resolve(__dirname, '../auth/src$1') },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../core/src/index.ts') },
      ...exportedSourceAliases('@alga-psa/core', path.resolve(__dirname, '../core')),
      // The generic core rule below maps subpaths into src/lib, but the
      // "./server" export lives at src/server.ts (mirrors the package's
      // exports map); without this, suites importing scheduleActions fail
      // to resolve @alga-psa/core/server.
      { find: /^@alga-psa\/core\/server$/, replacement: path.resolve(__dirname, '../core/src/server.ts') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: path.resolve(__dirname, '../core/src/lib/$1') },
      // The generic db rule below maps subpaths straight into src, but most
      // published db subpaths live under src/lib; resolve them from the
      // package's exports map before the catch-all.
      ...exportedSourceAliases('@alga-psa/db', path.resolve(__dirname, '../db')),
      { find: /^@alga-psa\/db(.*)$/, replacement: path.resolve(__dirname, '../db/src$1') },
      { find: /^@alga-psa\/teams\/hooks$/, replacement: path.resolve(__dirname, '../teams/src/hooks/index.ts') },
      { find: /^@alga-psa\/types(.*)$/, replacement: path.resolve(__dirname, '../types/src$1') },
      { find: /^@alga-psa\/ui(.*)$/, replacement: path.resolve(__dirname, '../ui/src$1') },
      { find: /^@alga-psa\/validation(.*)$/, replacement: path.resolve(__dirname, '../validation/src$1') },
      { find: /^@alga-psa\/event-bus(.*)$/, replacement: path.resolve(__dirname, '../event-bus/src$1') },
      { find: /^@alga-psa\/event-schemas(.*)$/, replacement: path.resolve(__dirname, '../event-schemas/src$1') },
      // Resolve @alga-psa/shared from source like every other workspace dep above;
      // without this the specifier falls through to the package's exports map, which
      // points at shared/dist/*.js — absent in CI (the unit-test job never builds it),
      // so the suite errored "Cannot find package '@alga-psa/shared/...'". Matches the
      // alias billing/tickets/integrations already use.
      { find: /^@alga-psa\/shared$/, replacement: path.resolve(__dirname, '../../shared') },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@alga-psa\/workflow-streams$/, replacement: path.resolve(__dirname, '../workflow-streams/src/streams/index.ts') },
      { find: /^@alga-psa\/workflow-streams\/(.*)$/, replacement: path.resolve(__dirname, '../workflow-streams/src/streams/$1') },
      { find: /^@alga-psa\/reference-data\/actions$/, replacement: path.resolve(__dirname, '../reference-data/src/index.ts') },
      { find: /^@alga-psa\/workflows(.*)$/, replacement: path.resolve(__dirname, '../../ee/packages/workflows/src$1') },
      // Vitest does not consult the TypeScript path aliases; mirror the OSS
      // entry selected by the workspace package export.
      { find: /^@product\/service-principals\/entry$/, replacement: path.resolve(__dirname, '../product-service-principals/oss/entry.ts') },
    ],
  },
});
