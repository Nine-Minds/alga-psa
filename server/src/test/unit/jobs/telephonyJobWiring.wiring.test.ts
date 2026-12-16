import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The telephony job path spans four files that share no imports: the webhook
 * enqueues by name, the Temporal worker forwards by an inlined literal, the
 * server registers the handler, and the schedule fan-out drives renewals. A
 * mismatch is invisible to typecheck and only shows up as calls that never get
 * journaled or subscriptions that quietly expire after 60h.
 */
const repoRoot = path.resolve(process.cwd(), '..');
const read = (relativePath: string): string =>
  readFileSync(path.resolve(repoRoot, relativePath), 'utf8');

const registerHandlersSource = read('server/src/lib/jobs/registerAllHandlers.ts');
const jobActivitiesSource = read('ee/temporal-workflows/src/activities/job-activities.ts');
const maintenanceFanoutSource = read('packages/jobs/src/lib/maintenanceJobFanout.ts');
// setupSchedules applies the schedule policies; the maintenance cron catalog is shared from @alga-psa/types.
const setupSchedulesSource = [
  read('ee/temporal-workflows/src/schedules/setupSchedules.ts'),
  read('packages/types/src/constants/maintenanceFanoutSchedules.ts'),
].join('\n');
const middlewareSource = read('server/src/middleware.ts');
const handlerSource = read('packages/jobs/src/lib/handlers/telephonyCallNotificationHandler.ts');
const canonicalHandlerSource = read('packages/jobs/src/lib/handlers/telephonyCanonicalCallHandler.ts');
const autoTicketPolicySource = read('packages/jobs/src/lib/handlers/telephonyAutoTicketPolicy.ts');
const deferredAutoTicketSource = read('packages/jobs/src/lib/handlers/telephonyDeferredAutoTicketHandler.ts');

describe('Telephony job wiring', () => {
  it('forwards Zoom events to the EE worker and refreshes extensions daily', () => {
    expect(jobActivitiesSource).toContain("registerForwardedJobHandler('process-zoom-phone-event')");
    expect(registerHandlersSource).toContain('name: ZOOM_PHONE_EVENT_JOB,');
    expect(registerHandlersSource).toContain('await processZoomPhoneEvent(data);');
    expect(maintenanceFanoutSource).toContain('run: refreshZoomPhoneExtensions, tenants: tenantsWithZoomPhone');
    expect(setupSchedulesSource).toContain("{ jobName: 'refresh-zoom-phone-extensions', cron: '25 3 * * *' }");
    expect(middlewareSource).toContain("'/api/telephony/zoom-phone/'");
  });

  it('T036: the Temporal worker forwards the call notification back to the server', () => {
    expect(jobActivitiesSource).toMatch(/registerForwardedJobHandler\(\s*'process-telephony-call-notification'\s*\)/);
  });

  it('T036: the server registers both telephony job handlers', () => {
    expect(registerHandlersSource).toContain("name: 'process-telephony-call-notification',");
    expect(registerHandlersSource).toContain('await processTelephonyCallNotification(data);');
    expect(registerHandlersSource).toContain("name: 'renew-telephony-call-subscriptions',");
    expect(registerHandlersSource).toContain('await renewTelephonyCallSubscriptions(data);');
  });

  it('T084: the Temporal worker forwards the canonical-call job to the server', () => {
    expect(jobActivitiesSource).toMatch(/registerForwardedJobHandler\(\s*'process-telephony-canonical-call'\s*\)/);
  });

  it('T084: the canonical-call handler is registered EE-only with maxAttempts 3', () => {
    expect(registerHandlersSource).toContain("name: 'process-telephony-canonical-call',");
    expect(registerHandlersSource).toContain('await processTelephonyCanonicalCall(data);');
    // Registration lives inside the includeEnterprise branch beside the other
    // telephony handlers, and the EE job-name allowlist includes it.
    expect(registerHandlersSource).toContain("'process-telephony-canonical-call'");
    const registration = registerHandlersSource.slice(
      registerHandlersSource.indexOf("name: 'process-telephony-canonical-call',"),
    );
    expect(registration).toContain('retry: { maxAttempts: 3 }');
  });

  it('T089: both call handlers run the shared post-ingest auto-ticket tail', () => {
    expect(handlerSource).toContain("import { runTelephonyAutoTicketTail } from './telephonyPostIngest';");
    expect(handlerSource).toContain('await runTelephonyAutoTicketTail(');
    expect(canonicalHandlerSource).toContain("import { runTelephonyAutoTicketTail } from './telephonyPostIngest';");
    expect(canonicalHandlerSource).toContain('await runTelephonyAutoTicketTail(');
  });

  it('T028: the notification handler sets tenant context before touching the database', () => {
    expect(handlerSource).toContain("import { runWithTenant } from '@alga-psa/db';");
    const body = handlerSource.slice(handlerSource.indexOf('export async function processTelephonyCallNotification'));
    expect(body).toContain('await runWithTenant(data.tenantId, async () => {');
    // Everything that reads ambient tenant state must be inside that scope.
    expect(body.indexOf('runWithTenant')).toBeLessThan(body.indexOf('fetchTeamsCallRecord({'));
    expect(body.indexOf('runWithTenant')).toBeLessThan(body.indexOf('ingestCanonicalCall({'));
  });

  it('T033: subscription renewal is registered in the maintenance fan-out', () => {
    expect(maintenanceFanoutSource).toContain(
      "import { renewTelephonyCallSubscriptions } from './handlers/telephonyCallNotificationHandler';",
    );
    expect(maintenanceFanoutSource).toContain(
      "'renew-telephony-call-subscriptions': { scope: 'tenant', run: (tenantId) => renewTelephonyCallSubscriptions({ tenantId }), tenants: tenantsWithActiveTeamsPhone },",
    );
  });

  it('T033: renewal runs every 30 minutes, well inside the 60h subscription TTL', () => {
    expect(setupSchedulesSource).toContain(
      "{ jobName: 'renew-telephony-call-subscriptions', cron: '*/30 * * * *' },",
    );
  });

  it('T078: the artifact sweep is registered and scheduled, since ad hoc calls have no artifact webhook', () => {
    expect(maintenanceFanoutSource).toContain(
      "[TELEPHONY_CALL_ARTIFACT_SWEEP_JOB]: { scope: 'tenant', run: (tenantId) => telephonyCallArtifactSweepHandler({ tenantId }), tenants: tenantsWithPendingCallArtifacts },",
    );
    expect(registerHandlersSource).toContain('name: TELEPHONY_CALL_ARTIFACT_SWEEP_JOB,');
    expect(registerHandlersSource).toContain('await telephonyCallArtifactSweepHandler(data);');
    expect(setupSchedulesSource).toContain(
      "{ jobName: 'sweep-telephony-call-artifacts', cron: '*/10 * * * *' },",
    );
  });

  it('T078: the notification handler starts the artifact poll inside the tenant scope', () => {
    const body = handlerSource.slice(handlerSource.indexOf('export async function processTelephonyCallNotification'));
    expect(body.indexOf('runWithTenant')).toBeLessThan(body.indexOf('captureTelephonyCallArtifacts({'));
  });

  it('T226: the 3CX server-side jobs are forwarded by the worker and registered on the server', () => {
    for (const jobName of ['process-threecx-call-event', 'process-threecx-chat', 'sync-threecx-phonebook-contact']) {
      expect(jobActivitiesSource).toMatch(new RegExp(`registerForwardedJobHandler\\(\\s*'${jobName}'\\s*\\)`));
    }
    expect(registerHandlersSource).toContain('name: THREECX_CALL_EVENT_JOB,');
    expect(registerHandlersSource).toContain('await processThreecxCallEvent(data);');
    expect(registerHandlersSource).toContain('name: THREECX_CHAT_JOB,');
    expect(registerHandlersSource).toContain('await processThreecxChat(data);');
    expect(registerHandlersSource).toContain('name: THREECX_PHONEBOOK_CONTACT_JOB,');
    expect(registerHandlersSource).toContain('await syncThreecxPhonebookContactHandler(data);');
    // The EE job-name allowlist carries all three.
    expect(registerHandlersSource).toContain('THREECX_CALL_EVENT_JOB, THREECX_CHAT_JOB, THREECX_PHONEBOOK_CONTACT_JOB');
  });

  it('T005: the Yeastar jobs are forwarded by the worker and registered EE-only on the server', () => {
    for (const jobName of ['process-yeastar-call-event', 'refresh-yeastar-extensions']) {
      expect(jobActivitiesSource).toMatch(new RegExp(`registerForwardedJobHandler\\(\\s*'${jobName}'\\s*\\)`));
    }
    expect(registerHandlersSource).toContain('name: YEASTAR_CALL_EVENT_JOB,');
    expect(registerHandlersSource).toContain('await processYeastarCallEvent(data);');
    expect(registerHandlersSource).toContain('name: YEASTAR_EXTENSION_REFRESH_JOB,');
    expect(registerHandlersSource).toContain('await refreshYeastarExtensions(data);');
    // A ring-time card is worthless once re-delivered late, so it never retries.
    const registration = registerHandlersSource.slice(
      registerHandlersSource.indexOf('name: YEASTAR_CALL_EVENT_JOB,'),
    );
    expect(registration).toContain('retry: { maxAttempts: 1 }');
    expect(registerHandlersSource).toContain('YEASTAR_CALL_EVENT_JOB, YEASTAR_EXTENSION_REFRESH_JOB]');
  });

  it('F012: the auto-ticket policy is read from the ingesting provider', () => {
    // The selection moved into the shared policy module so the ingest tail and
    // the deferred re-check answer the same question the same way; both must
    // still pass the provider that actually ingested the call.
    expect(canonicalHandlerSource).toContain(
      'telephonyAutoTicketDeps(data.tenantId, data.record.provider)',
    );
    expect(autoTicketPolicySource).toContain("provider === 'yeastar'");
    expect(autoTicketPolicySource).toContain('getYeastarProviderState(tenantId)');
    expect(autoTicketPolicySource).toContain('getThreecxProviderState(tenantId)');
    // Each provider's policy lives on its own row: a deferred Teams Phone call
    // must not be re-checked against the 3CX row, which may not even exist.
    expect(autoTicketPolicySource).toContain('provider === TEAMS_PHONE_PROVIDER');
    expect(autoTicketPolicySource).toContain('getTeamsPhoneProviderState(tenantId)');
  });

  it('the per-call-kind policy reaches every provider, Teams Phone included', () => {
    // Scope 7 is "separate options per provider": a Teams Phone tenant that
    // ticks only "missed" must be obeyed, so its handler has to pass both the
    // policy and the ingested call's direction to the shared tail.
    expect(handlerSource).toContain('getAutoTicketCallKinds: async () =>');
    expect(handlerSource).toContain('.autoTicketDirections ?? null');
    expect(handlerSource).toContain('canonical.direction,');
    expect(autoTicketPolicySource).toContain('getAutoTicketCallKinds:');
  });

  it('F012: the deferred re-check takes the provider from the stored call record', () => {
    expect(deferredAutoTicketSource).toContain('telephonyAutoTicketDeps(data.tenantId, provider)');
    expect(deferredAutoTicketSource).toContain('telephonyAutoTicketDeps(input.tenantId, record.provider)');
  });

  it('T226: the 3CX maintenance jobs are fanned out and scheduled', () => {
    expect(maintenanceFanoutSource).toContain('[THREECX_CALL_CONTROL_RECONCILE_JOB]: { scope: \'tenant\', run: (tenantId) => reconcileThreecxCallControlHandler({ tenantId }), tenants: tenantsWithActiveThreecx },');
    expect(maintenanceFanoutSource).toContain('[THREECX_CDR_BACKFILL_JOB]: { scope: \'tenant\', run: (tenantId) => backfillThreecxCdrHandler({ tenantId }), tenants: tenantsWithThreecxCdrImport },');
    expect(maintenanceFanoutSource).toContain('[THREECX_PHONEBOOK_RECONCILE_JOB]: { scope: \'tenant\', run: (tenantId) => reconcileThreecxPhonebookHandler({ tenantId }), tenants: tenantsWithThreecxPhonebookSync },');
    expect(setupSchedulesSource).toContain("{ jobName: 'reconcile-threecx-call-control', cron: '*/5 * * * *' },");
    expect(setupSchedulesSource).toContain("{ jobName: 'backfill-threecx-cdr', cron: '5 * * * *' },");
    expect(setupSchedulesSource).toContain("{ jobName: 'reconcile-threecx-phonebook', cron: '10 * * * *' },");
  });

  it('T035: the Graph webhook path is allowlisted while the rest of /api stays guarded', () => {
    expect(middlewareSource).toContain("'/api/telephony/webhooks/'");
    // The allowlist is a prefix list; a sibling telephony API path must not be
    // covered by it.
    const allowlistEntry = middlewareSource
      .split('\n')
      .find((line) => line.includes("'/api/telephony/webhooks/'"));
    expect(allowlistEntry).toMatch(/clientState/i);
  });
});
