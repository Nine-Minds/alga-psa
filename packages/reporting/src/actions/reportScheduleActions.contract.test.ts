import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-text contract for the schedule CRUD actions.
 *
 * The behaviours below are the ones a reviewer would otherwise have to re-derive
 * by reading the file: which `reports` verb each action asks for, that every
 * write re-runs the whole access + recipient validation, that nothing touches an
 * existing row without the management gate, and that an edit never repoints the
 * report or moves ownership. The module cannot be imported in this lane ('use
 * server' plus the auth/session graph), so it is read.
 */
const source = readFileSync(new URL('./reportScheduleActions.ts', import.meta.url), 'utf8');

function actionBody(name: string): string {
  const start = source.indexOf(`export const ${name} = withAuth(`);
  expect(start, `${name} is not exported`).toBeGreaterThanOrEqual(0);
  const next = source.indexOf('\nexport const ', start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

describe('reportScheduleActions permission verbs', () => {
  const expected: Array<[string, string]> = [
    ['listReportSchedules', 'read'],
    ['getReportSchedule', 'read'],
    ['listReportScheduleRuns', 'read'],
    ['listReportScheduleRecipientOptions', 'read'],
    ['listReportScheduleContactOptions', 'read'],
    ['listReportScheduleFilterOptions', 'read'],
    ['createReportSchedule', 'create'],
    ['updateReportSchedule', 'update'],
    ['setReportSchedulePaused', 'update'],
    ['sendReportScheduleNow', 'update'],
    ['deleteReportSchedule', 'delete'],
  ];

  for (const [name, verb] of expected) {
    it(`${name} asks for reports:${verb}`, () => {
      expect(actionBody(name)).toContain(`await reportVerbRefusal(user, knex, '${verb}')`);
      expect(actionBody(name)).toContain('if (refused) return refused;');
    });
  }

  it('checks the verb through hasPermission on the reports resource', () => {
    expect(source).toContain("hasPermission(user, 'reports', action, knex)");
  });

  it('answers a missing verb with a localized refusal, not a thrown English string', () => {
    // Only the MSP Admin role holds create/update/delete, so these refusals are
    // what most of the workspace would see; raw English in a translated screen
    // is the bug this pins.
    const guard = source.slice(
      source.indexOf('async function reportVerbRefusal'),
      source.indexOf('/** An access refusal'),
    );
    expect(guard).toContain('return permissionError(copy.defaultValue, `${NS}:${copy.key}`);');
    expect(guard).not.toContain('throw new Error');
    for (const verb of ['cannotRead', 'cannotCreate', 'cannotUpdate', 'cannotDelete']) {
      expect(source).toContain(`scheduledReports.errors.${verb}`);
    }
  });

  it('keys every refusal it returns, so none reaches the screen in English', () => {
    // actionError / permissionError calls with only a message and no catalogue
    // key render untranslated wherever the dialog or the list shows them.
    const unkeyed = [...source.matchAll(/(?:action|permission)Error\(\s*(?:'[^']*'|`[^`]*`)\s*\)/g)];
    expect(unkeyed.map((match) => match[0])).toEqual([]);
  });

  it('wraps every exported action in withAuth', () => {
    const exported = [...source.matchAll(/^export const (\w+) =/gm)].map((match) => match[1]);
    // The verb table plus the capability probe the hub reads.
    expect(exported.length).toBe(expected.length + 1);
    for (const name of exported) {
      expect(actionBody(name), name).toContain('withAuth(');
    }
  });

  it('tells the hub whether the caller may create a schedule at all', () => {
    const body = actionBody('getReportScheduleCapabilities');
    expect(body).toContain("hasPermission(user, 'reports', 'create', knex)");
    expect(body).toContain('checkScheduledReportAccess(knex,');
    expect(body).toContain('canCreate: canRead && canCreate && (!reportId || Boolean(access?.ok))');
  });
});

describe('write validation', () => {
  it('runs the single access rule and the recipient rule on every write', () => {
    expect(source).toContain('const access = await checkScheduledReportAccess(knex, {');
    expect(source).toContain('const recipients = await qualifyRecipients(knex, {');
    // A refused recipient is fatal at save time, not a silent later skip.
    expect(source).toContain('if (recipients.refused.length > 0) {');
  });

  it('validates on create, on update and on resume', () => {
    expect(actionBody('createReportSchedule')).toContain('await validateWrite(knex, tenant, user, input)');
    expect(actionBody('updateReportSchedule')).toContain('await validateWrite(knex, tenant, user, payload, existing.row.owner_user_id)');
    // Resuming re-validates, so a schedule the system paused for a real reason
    // cannot be clicked back to life while that reason holds.
    expect(actionBody('setReportSchedulePaused')).toContain('await validateWrite(knex, tenant, user, {');
  });

  it('computes next_run_at from the TENANT timezone', () => {
    expect(source).toContain('const timeZone = await resolveEffectiveTimeZone(knex, tenant);');
    expect(source).toContain('computeNextRunAt(value.recurrence, value.sendTime, timeZone)');
  });
});

describe('the management gate', () => {
  const guarded = [
    'updateReportSchedule',
    'setReportSchedulePaused',
    'deleteReportSchedule',
    'sendReportScheduleNow',
    'listReportScheduleRuns',
  ];

  for (const name of guarded) {
    it(`${name} goes through loadManageable`, () => {
      expect(actionBody(name)).toContain('await loadManageable(knex, tenant, user, scheduleId)');
    });
  }

  it('is the owner or an MSP Admin, and nobody else', () => {
    expect(source).toContain('await canManageSchedule(knex, tenant, row, user)');
    expect(source).toContain('`${NS}:scheduledReports.errors.notOwner`');
  });

  it('refuses a schedule whose report the caller may not see, before the manage check', () => {
    const guard = source.slice(source.indexOf('async function loadManageable'));
    const accessIndex = guard.indexOf('checkScheduledReportAccess');
    const manageIndex = guard.indexOf('canManageSchedule');
    expect(accessIndex).toBeGreaterThanOrEqual(0);
    expect(manageIndex).toBeGreaterThan(accessIndex);
  });

  it('filters the list and the single read by the same access rule', () => {
    const visible = source.slice(source.indexOf('async function visibleSchedules'));
    expect(visible).toContain('checkScheduledReportAccess');
    expect(visible).toContain('if (!access.ok) continue;');
    expect(visible).toContain('const ownsOrAdmin = await canManageSchedule(knex, tenant, row, user);');
    expect(visible).toContain('canManage: canChange && ownsOrAdmin');
    // Management needs the update verb too, or the list offers buttons whose
    // action refuses.
    expect(visible).toContain("hasPermission(user, 'reports', 'update', knex)");
    // The single read reuses the filtered set rather than reading the row raw.
    expect(actionBody('getReportSchedule')).toContain('await visibleSchedules(knex, tenant, user)');
  });

  it('gates deletion independently of update permission, with the same ownership rule', () => {
    const visible = source.slice(
      source.indexOf('async function visibleSchedules'),
      source.indexOf('export const getReportScheduleCapabilities'),
    );
    expect(visible).toContain("const canDelete = await hasPermission(user, 'reports', 'delete', knex);");
    expect(visible).toContain('canDelete: canDelete && ownsOrAdmin');
  });

  it('reads run data only for the schedules the caller may manage', () => {
    // The latest run's recipient results carry email addresses, so they follow
    // the same manage rule as listReportScheduleRuns; mapScheduleRow drops them
    // as well (store.test.ts), this pins that they are never even read.
    const visible = source.slice(source.indexOf('async function visibleSchedules'));
    const warnings = visible.slice(visible.indexOf('latestRunWarnings'));
    expect(warnings).toContain('visible.filter(({ canManage }) => canManage)');
    expect(warnings).toContain('lastRunWarnings: canManage ? warnings.get(row.schedule_id) ?? [] : []');
  });
});

describe('what an edit may not change', () => {
  it('pins the report id to the stored one', () => {
    expect(actionBody('updateReportSchedule')).toContain(
      '(payload as { reportId?: string }).reportId = existing.row.report_id;',
    );
  });

  it('never writes owner_user_id or report_id on update', () => {
    const store = readFileSync(new URL('../lib/schedulable/store.ts', import.meta.url), 'utf8');
    const update = store.slice(
      store.indexOf('export async function updateScheduleRow'),
      store.indexOf('export async function setSchedulePaused'),
    );
    expect(update).not.toContain('owner_user_id:');
    expect(update).not.toContain('report_id:');
  });
});

describe('send now', () => {
  it('enqueues the same owner-run send the cadence uses', () => {
    const body = actionBody('sendReportScheduleNow');
    expect(body).toContain('enqueueImmediateJob(REPORT_SCHEDULE_SEND_JOB, {');
    expect(body).toContain("reason: 'manual'");
    // It does not render inline: the job runs as the OWNER, not as the clicker.
    expect(body).not.toContain('findReportRunner');
  });
});

describe('recipient option lists', () => {
  it('offers only users the save would accept', () => {
    expect(actionBody('listReportScheduleRecipientOptions')).toContain('listEligibleUserRecipients(knex, {');
  });

  it('offers contacts only for a shareable, non-financial, per-client report', () => {
    const body = actionBody('listReportScheduleContactOptions');
    expect(body).toContain('!permitsContactRecipients(report)');
    expect(body).toContain('listClientContactOptions(knex, tenant, clientId)');
  });
});
