// Names of the maintenance jobs the server registers into the fan-out registry
// (registerServerMaintenanceJobs.ts). Kept free of handler imports so the
// schedule/registry parity test can load it without the domain graph.
export const SERVER_MAINTENANCE_JOBS = {
  lowStockNotification: 'inventory-low-stock-notification',
  opportunityDiscipline: 'opportunity-discipline',
  opportunityGenerators: 'opportunity-generators',
  opportunityWeeklyDigest: 'opportunity-weekly-digest',
  projectDateReadiness: 'project-date-readiness',
  accountingSyncCycle: 'accounting-sync-cycle',
  // Runs queued tax provider operations; wakes only tenants with due or abandoned ones.
  taxProviderOperations: 'tax-provider-operations',
  // Finishes or fails service requests left pending by a stopped process.
  serviceRequestRecovery: 'service-request-recovery',
  huduAutoSync: 'hudu-auto-sync',
  cleanupAiSessionKeys: 'cleanup-ai-session-keys',
  recoverFileUploads: 'recover-file-uploads',
  // Expires resumable document uploads past their expiry and aborts their provider write sessions.
  expireDocumentUploadSessions: 'expire-document-upload-sessions',
  recoverCommentPublications: 'recover-comment-publications',
  // Removes abandoned conversation uploads and unsent publication copies past their retention window.
  conversationFileCleanup: 'conversation-file-cleanup',
  // Purges the stored message of held conversation replies past retention (EE-only; inert in CE).
  heldReplySourceCleanup: 'held-reply-source-cleanup',
  // Deletes the artifacts of tenant data exports past their 7-day expiry and marks the row expired.
  tenantExportRetention: 'tenant-export-retention',
  createNextTimePeriods: 'create-next-time-periods',
  createClientContractLineCycles: 'create-client-contract-line-cycles',
  rmmPollingReconcile: 'rmm-polling-reconcile',
  generateRecurringTickets: 'generate-recurring-tickets',
  // Claims the report schedules whose send time has passed and enqueues one send each.
  reportScheduleDispatch: 'report-schedule-dispatch',
  boardUnassignedEscalationSweep: 'board-unassigned-escalation-sweep',
  // Outbound AlgaPay sync engine (shared CE + EE; dark no-op when unconfigured or unconnected).
  algapaySync: 'algapay-sync',
  algapayAdjustmentCredit: 'algapay-adjustment-credit',
  algapayAdjustmentNotices: 'algapay-adjustment-notices',
  // Deletes expired webhook subscriptions and those whose MCP owner is inactive or gone.
  cleanupExpiredWebhookSubscriptions: 'cleanup-expired-webhook-subscriptions',
  // Marketplace subscription renewal-window scan (EE-only; inert no-op in CE and for tenants with no rules).
  marketplaceRenewalWindowScan: 'marketplace-renewal-window-scan',
  // Registered by registerCoManagedUploadCleanup (gated on the `co-managed` capability); inert when it is off.
  coManagedUploadCleanup: 'co-managed-upload-cleanup',
} as const;

// CE-only fan-out definitions (registerCeMaintenanceJobs.ts). Kept apart from
// SERVER_MAINTENANCE_JOBS: EE runs these through other mechanisms and has no
// Temporal maintenance-fanout schedule for them, so the schedule/registry
// parity test must not expect one.
export const CE_MAINTENANCE_JOBS = {
  slaTimer: 'sla-timer',
  emailWebhookMaintenance: 'email-webhook-maintenance',
} as const;

// Base pg-boss job the CE maintenance schedules fire: one schedule/queue per job,
// named `maintenance-fanout:<jobName>`, each carrying `{ jobName }`.
export const MAINTENANCE_FANOUT_JOB = 'maintenance-fanout';
export const MAINTENANCE_FANOUT_SCHEDULE_PREFIX = 'maintenance-fanout:';
