// Freeze the reference independently of selector output. These witnesses are
// existing behavioral suites, including indirect imports and package boundaries.
const integration = (id, file, before, after, suite) => ({
  id, file, before, after, lane: 'integration',
  reference: ['server/src/test/integration/' + suite + '.test.ts'],
});
const workspace = (id, file, before, after, suite) => ({
  id, file, before, after, lane: 'workspace-db', reference: [suite],
});
const workflow = 'shared/workflow/runtime/actions/';

export const regressionCases = [
  integration('template-zero-offset', 'packages/projects/src/lib/templateTaskDates.ts',
    'startOffsetDays != null ? addDays', 'startOffsetDays ? addDays', 'projectTemplateTaskDates.integration'),
  integration('inbound-asset-case', 'shared/services/email/inboundEmailRules/evaluator.ts',
    String.raw`replace(/\s+/g, ' ').trim().toLowerCase()`, String.raw`replace(/\s+/g, ' ').trim()`,
    'inboundEmailRules.clientMatchers.integration'),
  integration('schedule-ticket-completion', 'packages/scheduling/src/lib/scheduleWorkItemDescriptor.ts',
    'Boolean(r.is_closed) || Boolean(r.status_is_closed)', 'Boolean(r.is_closed) && Boolean(r.status_is_closed)',
    'scheduleWorkItemDescriptor.integration'),
  integration('checklist-template-order', 'shared/lib/ticketChecklists/applyTemplates.ts',
    ".orderBy('order_number', 'asc')", ".orderBy('order_number', 'desc')", 'ticketChecklists.integration'),
  integration('cleanup-batch-count', 'packages/jobs/src/lib/handlers/cleanupWebhookDeliveriesJob.ts',
    'deletedCount += batchDeleted;', 'deletedCount = batchDeleted;', 'webhook.cleanupJob'),
  workspace('stock-hard-hold', 'shared/lib/inventory/stockMovements.ts',
    ' - (level.held_quantity ?? 0);', ';', 'packages/inventory/src/lib/alloc.db.test.ts'),
  workspace('asset-patch-threshold', 'shared/lib/assets/assetConditions.ts',
    '(${ASSET_PENDING_PATCHES_SQL}) >= ?', '(${ASSET_PENDING_PATCHES_SQL}) > ?',
    'shared/lib/assets/__tests__/assetConditions.db.test.ts'),
  workspace('workflow-billable-minutes', workflow + 'businessOperations/timeDomain.ts',
    'billableMinutes += entryBillable;', 'billableMinutes += entryMinutes;',
    workflow + '__tests__/businessOperations.time.db.test.ts'),
  workspace('workflow-tag-case', 'shared/services/tags/applyTagChanges.ts',
    'definitionsByLower = new Map(defs.map((d) => [d.tag_text.toLowerCase(), d.tag_text]))',
    'definitionsByLower = new Map(defs.map((d) => [d.tag_text, d.tag_text]))',
    workflow + '__tests__/businessOperations.tags.db.test.ts'),
  workspace('workflow-project-page', workflow + 'businessOperations/projects.ts',
    'authorizedRows.slice(start, start + pageSize)', 'authorizedRows.slice(0, pageSize)',
    workflow + '__tests__/businessOperations.projects.db.test.ts'),
  integration('asset-mixed-currency', 'server/src/lib/api/services/AssetService.ts',
    'if (codes.length > 1) return { asset_value_by_currency: byCurrency };',
    'if (codes.length > 2) return { asset_value_by_currency: byCurrency };',
    'assetStatsValue.integration'),
  integration('duplicate-title-embedded-token', 'packages/tickets/src/lib/titleTokens.ts',
    'return new RegExp(TOKEN_PATTERN.source).test(template);',
    "return new RegExp('^' + TOKEN_PATTERN.source).test(template);", 'ticketDuplicateBatch.integration'),
  workspace('calendar-import-count', 'ee/packages/calendar/src/lib/utils/calendar/recurrenceConverter.ts',
    'pattern.count = count;', 'pattern.count = count - 1;',
    'server/src/test/integration/scheduleReminderScan.db.test.ts'),
  workspace('worker-fanout-receipt', 'ee/temporal-workflows/src/activities/maintenance-fanout-activities.ts',
    'return { jobName: input.jobName, requested: true };', 'return { jobName: input.jobName, requested: false };',
    'server/src/test/integration/scheduleReminderScan.db.test.ts'),
];
