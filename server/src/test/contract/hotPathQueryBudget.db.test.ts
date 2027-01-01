/**
 * Hot-path query-count budget (CM L0g, plan section 5).
 *
 * Runs the canonical 18-step psa scenario (hotPathScenario.ts) three times
 * in-process and compares per-step statement and lock counts against the
 * committed snapshot hotPathQueryBudget.json.
 *
 *   plain run                         verify against the snapshot
 *   HOT_PATH_BUDGET_RECORD=1 run      rewrite the snapshot, only if the three
 *                                     runs agree with each other (never on
 *                                     UNSTABLE)
 *
 * Neutrality fence (F034 / T021). The same scenario is also run under a named
 * tenant posture that `co-managed-seat` does not serve:
 *
 *   seat-unentitled          no seat entitlement or arrangement
 *
 * For the four paths a seat-aware slice would touch (ticket.list, ticket.open,
 * comment.add, timeEntry.create) the posture must run EXACTLY the statement and
 * lock count of the posture-less psa-canonical baseline (computed in-process and
 * compared against the committed main snapshot, never two independently recorded
 * numbers), touch the same tables, and touch no denylisted `co_managed_*` table.
 * The posture is set through the real gate inputs: the real seat resolvers
 * registered by `@alga-psa/co-managed/capability`, with no release flag left to
 * stub out. The capability decision itself is not stubbed
 * and the decision cache is disabled so a seat-aware lookup cannot hide behind it.
 * Later seat-aware slices (D/E/F) must keep these unserved counts unchanged: if a
 * path needs extra statements, they belong behind the served branch only. The
 * entries live under `neutrality` in hotPathQueryBudget.json and are owned by this
 * runner; record mode refuses to write them if the equality does not hold.
 *
 * Serial-safe with the repo's singleFork vitest config: the test owns one
 * connection to its own database and the scenario state is module-level but
 * only ever touched from this file's single describe block.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import { evaluateCalendarMonthEndEarlyCloseEligibility } from '@alga-psa/shared/billingClients/calendarMonthEndClosePolicy';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { snapshotCapabilityRegistry } from '@alga-psa/core/capability/testing';
import {
  NEUTRALITY_FENCED_STEPS,
  NEW_TABLE_DENYLIST,
  UNSERVED_POSTURES,
  SCENARIO_EDGE,
  SCENARIO_ID,
  STEP_NAMES,
  describeStatement,
  matchesDenylist,
  runHotPathScenarioOnce,
  scenarioClockFor,
  type ScenarioResult,
  type TenantPosture,
} from './hotPathScenario';

// ---------------------------------------------------------------------------
// Seams. `vi.mock` hoists per file, so the factories live here and reach the
// scenario's shared handle through a lazy import (see hotPathScenario.ts).
// Every database connection the product asks for is the scenario's outer
// transaction; only network/queue/object-store edges are stubbed.
// ---------------------------------------------------------------------------

// server/src/test/setup.ts replaces the @alga-psa/auth barrel with a stub for
// every suite; this one needs the real withAuth / RBAC.
vi.unmock('@alga-psa/auth');

const runtime = async () => (await import('./hotPathScenario')).scenarioRuntime;

vi.mock('@alga-psa/db/tenant', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db/tenant')>('@alga-psa/db/tenant');
  const connection = async () => {
    const rt = await runtime();
    if (!rt.db) throw new Error('hot-path scenario: no active transaction');
    return rt.db;
  };
  return {
    ...actual,
    getConnection: vi.fn(connection),
    createTenantKnex: vi.fn(async (tenantId?: string | null) => {
      const rt = await runtime();
      return { knex: await connection(), tenant: tenantId ?? actual.getTenantContext() ?? rt.tenant };
    }),
    withTransaction: vi.fn(async (target: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) => {
      const knexOrTrx = typeof target === 'string' ? await connection() : target;
      return (actual.withTransaction as any)(knexOrTrx, callback);
    }),
  };
});

vi.mock('@alga-psa/db/admin', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db/admin')>('@alga-psa/db/admin');
  return {
    ...actual,
    getAdminConnection: vi.fn(async () => {
      const rt = await runtime();
      if (!rt.db) throw new Error('hot-path scenario: no active transaction');
      return rt.db;
    }),
  };
});

// The cookie -> session decode. Everything after it in withAuth (durable
// session check, user + roles load) is real.
vi.mock('../../../../packages/auth/src/nextauth/auth', async () => ({
  auth: vi.fn(async () => {
    const rt = await runtime();
    const s = rt.session;
    if (!s) return null;
    return {
      // product_code mirrors the real session callback (default 'psa'); getCurrentUser hands it to write admission.
      user: { id: s.userId, tenant: s.tenant, user_type: s.userType, email: s.email, product_code: 'psa' },
      session_id: s.sessionId,
      expires: new Date(Date.UTC(2100, 0, 1)).toISOString(),
    };
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => {}),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

// pg-boss one-shot scheduling needs a queue; the product code around it is real.
vi.mock('@alga-psa/core', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/core')>('@alga-psa/core');
  return {
    ...actual,
    scheduleJobAt: vi.fn(async () => 'hot-path-scheduled-job'),
    cancelScheduledJob: vi.fn(async () => true),
  };
});

const HOOK_TIMEOUT = 600_000;
const RUNS = 3;
const SNAPSHOT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hotPathQueryBudget.json');

/** Statement counts measured on origin/main (162d106175) before the subject resolver changed. */
const MAIN_BASELINE_STATEMENTS: Record<string, number> = {
  'ticket.list': 17,
  'ticket.open': 32,
  'client.list': 8,
  // 6 on main. Record-level authorization adds three to a staff search that can return documents:
  // two SET LOCAL statements (jit off for the correlated document checks) and the merged-client
  // lookup behind the call-media rule.
  'search.query': 9,
  'timeEntry.create': 18,
};

interface Snapshot {
  schemaVersion: 1;
  scenario: string;
  edge: string;
  steps: Array<{ name: string; statements: number; locks: number }>;
  totals: { statements: number; locks: number };
  denylist: string[];
  /** Owned by the neutrality fence; each posture must equal `steps` for the fenced steps. */
  neutrality: {
    capability: 'co-managed-seat';
    fencedSteps: string[];
    postures: Record<string, { description: string; steps: Array<{ name: string; statements: number; locks: number }> }>;
  };
  notes: string;
}

function readSnapshot(): Snapshot {
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as Snapshot;
}

/** Returns an UNSTABLE message naming the first unstable step, or null. */
function findInstability(runs: ScenarioResult[]): string | null {
  for (let i = 0; i < runs[0].steps.length; i++) {
    const name = runs[0].steps[i].name;
    const statements = runs.map((r) => r.steps[i]?.statements);
    const locks = runs.map((r) => r.steps[i]?.locks);
    if (new Set(statements).size > 1 || new Set(locks).size > 1) {
      return (
        `UNSTABLE: step ${name} is not deterministic across ${runs.length} in-process runs ` +
        `(statements ${statements.join('/')}, locks ${locks.join('/')}). ` +
        'A budget is meaningless for a non-deterministic step; fix the nondeterminism (no snapshot was written).'
      );
    }
  }
  return null;
}

/** Warm-up plus RUNS measured runs; throws UNSTABLE if the measured runs disagree. */
async function measureStable(connection: Knex, options?: Parameters<typeof runHotPathScenarioOnce>[1]) {
  await runHotPathScenarioOnce(connection, options);
  const runs: ScenarioResult[] = [];
  for (let i = 0; i < RUNS; i++) runs.push(await runHotPathScenarioOnce(connection, options));
  const unstable = findInstability(runs);
  if (unstable) throw new Error(unstable);
  return runs;
}

/**
 * Puts the fixture tenant in `posture` through the real gate inputs and proves the
 * real capability decision says "not served" for the reason the posture names.
 * The probe runs before measurement starts, so its statements are not counted.
 */
async function applyPosture(posture: TenantPosture, tenant: string): Promise<void> {
  // The real seat resolvers (eligibility + participation SQL), exactly as production registers them.
  const { registerCoManagedSeatCapability } = await import('@alga-psa/co-managed/seatCapability');
  registerCoManagedSeatCapability();
  const { evaluateCapability, invalidateCapability } = await import('@alga-psa/core/capability');
  invalidateCapability('co-managed-seat');
  const decision = await evaluateCapability('co-managed-seat', tenant);
  expect(decision.forced, 'FORCE_CAPABILITIES must not be set for the neutrality fence').toBeNull();
  expect({ admitted: decision.reasons.admitted, served: decision.reasons.served }).toEqual(posture.expect);
  expect(decision.admitted || decision.served).toBe(false);
}

describe('hot-path query budget', () => {
  let connection: Knex;

  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    connection = await createTestDbConnection();
    // Production config: server/src/instrumentation.ts always installs the co-managed resolver.
    const { installCoManagedWriteAdmission } = await import('@alga-psa/licensing/co-managed-write-admission');
    installCoManagedWriteAdmission();
    // Chapter 0: eligibility remains false, so nothing co-managed is served.
    // No capability SQL is included in the measured native writes.
    // Every seat-capability decision must reach its resolvers (no 30s cache) so a hot-path
    // lookup is counted in every run. The seat resolvers are registered per posture in
    // applyPosture, not here: the committed psa-canonical baseline is measured with the
    // co-managed gate unregistered (registering it adds statements to unrelated steps).
    process.env.CAPABILITY_CACHE_TTL_MS = '0';
    delete process.env.FORCE_CAPABILITIES;
    if (process.env.CM_L0C_REVIEW_ROLLOUT) {
      const { registerCapabilityEligibility, evaluateCapability } = await import('@alga-psa/core/capability');
      registerCapabilityEligibility('co-managed', async () => false);
      const decision = await evaluateCapability('co-managed', 'budget-plain-psa');
      expect(decision.admitted).toBe(false);
      expect(decision.reasons.admitted).toBe('not-eligible');
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await connection?.destroy();
    vi.useRealTimers();
  });

  it.each([false, true])(
    'keeps native ticket query budgets with conversation admission %s and no named conversations',
    async (admitted) => {
      const restoreRegistry = snapshotCapabilityRegistry();
      const flagEnv = 'FEATURE_FLAG_TENANTS__TICKET_CONVERSATIONS';
      const previousTargeting = process.env[flagEnv];
      try {
        const { registerTicketConversationsParticipation } = await import('@alga-psa/conversations/server');
        const { evaluateCapability, invalidateCapability } = await import('@alga-psa/core/capability');
        registerTicketConversationsParticipation();
        const runs = await measureStable(connection, {
          afterFixture: async (tenant) => {
            process.env[flagEnv] = admitted ? tenant : '';
            invalidateCapability('ticket-conversations', tenant);
            // Probe the real decision and participation resolver outside measured steps.
            const decision = await evaluateCapability('ticket-conversations', tenant);
            expect(decision.forced).toBeNull();
            expect(decision.admitted).toBe(admitted);
            expect(decision.served).toBe(false);
            expect(decision.reasons.served).toBe('not-participating');
          },
        });
        const fencedSteps = new Set(['ticket.open', 'comment.add', 'portal.ticketView']);
        const counts = (steps: Snapshot['steps']) =>
          steps.filter(({ name }) => fencedSteps.has(name)).map(({ name, statements, locks }) => ({ name, statements, locks }));
        const expected = counts(readSnapshot().steps);
        expect(expected).toHaveLength(fencedSteps.size);
        console.table(counts(runs[0].steps));
        for (const run of runs) expect(counts(run.steps)).toEqual(expected);
      } finally {
        if (previousTargeting === undefined) delete process.env[flagEnv];
        else process.env[flagEnv] = previousTargeting;
        restoreRegistry();
      }
    },
    HOOK_TIMEOUT,
  );

  it(
    'measures the committed budget when the job runs on the last day of a month',
    async () => {
      // On the final calendar day the recurring due-work listing offers the open
      // window for month-end early close and re-validates it (extra statements on
      // invoice.generate). The scenario runs on its own clock, so a run that starts
      // on a month end must measure exactly what the committed budget says.
      const wall = new Date();
      const monthEnd = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0, 15, 0, 0));
      vi.useFakeTimers({ toFake: ['Date'], now: monthEnd, shouldAdvanceTime: true });
      try {
        const runs = await measureStable(connection);
        const snapshot = readSnapshot();
        expect(runs[0].steps.map(({ name, statements, locks }) => ({ name, statements, locks }))).toEqual(
          snapshot.steps.map(({ name, statements, locks }) => ({ name, statements, locks })),
        );
        expect(new Date().getUTCDate(), 'the caller keeps its own month-end clock afterwards').toBe(monthEnd.getUTCDate());
      } finally {
        vi.useRealTimers();
      }
    },
    HOOK_TIMEOUT,
  );

  it(
    'matches the committed per-step statement and lock budget',
    async () => {
      // Discarded warm-up run: first execution fills process-level caches
      // (module-level memoisation, lazily loaded modules) that later runs hit.
      // Without it run 1 legitimately differs from runs 2..n. It is not
      // measured or compared; the three runs below are the stability evidence.
      const runs = await measureStable(connection);

      const measured = runs[0];
      console.table(measured.steps.map(({ name, statements, locks }) => ({ name, statements, locks })));
      expect(measured.steps.map((s) => s.name)).toEqual([...STEP_NAMES]);

      for (const run of runs) {
        const inbound = run.steps.find((step) => step.name === 'inbound.replyHandling')!;
        expect(inbound.tables).toContain('email_providers');
        expect(inbound.tables).not.toContain('conversations');
        expect(inbound.tables).not.toContain('inbound_email_quarantine');
        expect(inbound.tables).not.toContain('email_conversation_outbound_routes');
        expect(inbound.tables).not.toContain('email_conversation_inbound_receipts');
      }

      // The new-table denylist applies to what the scenario actually touched.
      const touched = new Set(runs.flatMap((r) => r.steps.flatMap((s) => s.tables)));
      const offenders = [...touched].filter((t) => matchesDenylist(t));
      expect(offenders, `denylisted tables touched by the hot path: ${offenders.join(', ')}`).toEqual([]);

      // Neutrality fence: every unserved posture equals the baseline on the fenced steps.
      const baselineByName = new Map(measured.steps.map((s) => [s.name, s]));
      const neutrality: Snapshot['neutrality'] = {
        capability: 'co-managed-seat',
        fencedSteps: [...NEUTRALITY_FENCED_STEPS],
        postures: {},
      };
      const leaks: string[] = [];
      for (const posture of UNSERVED_POSTURES) {
        // The posture is scoped to its own measurement. The suite runs in shuffled
        // order, so gate inputs left behind here would change what a later test
        // measures as the psa-canonical baseline.
        const restoreGateInputs = snapshotCapabilityRegistry();
        let postureRuns: ScenarioResult[];
        try {
          postureRuns = await measureStable(connection, { afterFixture: (tenant) => applyPosture(posture, tenant) });
        } finally {
          restoreGateInputs();
        }
        const entries = NEUTRALITY_FENCED_STEPS.map((name) => {
          const base = baselineByName.get(name)!;
          const got = postureRuns[0].steps.find((s) => s.name === name)!;
          const touchedTables = new Set(postureRuns.flatMap((r) => r.steps.filter((s) => s.name === name).flatMap((s) => s.tables)));
          const seatTables = [...touchedTables].filter((t) => matchesDenylist(t));
          if (seatTables.length > 0) leaks.push(`${posture.name}/${name} touches denylisted table(s): ${seatTables.join(', ')}`);
          const extraTables = got.tables.filter((t) => !base.tables.includes(t));
          if (extraTables.length > 0) leaks.push(`${posture.name}/${name} touches table(s) the baseline does not: ${extraTables.join(', ')}`);
          for (const metric of ['statements', 'locks'] as const) {
            if (got[metric] !== base[metric]) {
              leaks.push(`${posture.name}/${name} ${metric} ${got[metric]} != baseline ${base[metric]}`);
            }
          }
          return { name, statements: got.statements, locks: got.locks };
        });
        neutrality.postures[posture.name] = { description: posture.description, steps: entries };
      }
      // Once the postures are done the baseline must measure what it did before them,
      // whatever test the shuffled sequence runs next.
      const after = await measureStable(connection);
      expect(
        after[0].steps.map(({ name, statements, locks }) => ({ name, statements, locks })),
        'the neutrality pass left gate inputs behind that change the psa-canonical baseline',
      ).toEqual(measured.steps.map(({ name, statements, locks }) => ({ name, statements, locks })));

      expect(
        leaks,
        'NEUTRALITY BROKEN: a tenant not served by co-managed-seat must run exactly the baseline statements on ' +
          `${NEUTRALITY_FENCED_STEPS.join(', ')}. Put seat-aware work behind the served branch.\n${leaks.join('\n')}`,
      ).toEqual([]);

      if (process.env.HOT_PATH_BUDGET_RECORD === '1') {
        const snapshot: Snapshot = {
          schemaVersion: 1,
          scenario: SCENARIO_ID,
          edge: SCENARIO_EDGE,
          steps: measured.steps.map(({ name, statements, locks }) => ({ name, statements, locks })),
          totals: measured.totals,
          denylist: NEW_TABLE_DENYLIST.map((r) => r.source),
          neutrality,
          notes: 'raising a number requires this file in the PR diff',
        };
        fs.writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
        return;
      }

      // T005: the five paths the subject resolver touches or sits beside, under the canonical
      // scenario (a tenant with no bundle assignments and no portfolio rows, i.e. the fast path).
      // Baselines were measured on origin/main before the resolver changed; the fast path may
      // never cost a statement more than main did. The committed JSON ratchets the exact value.
      const byName = new Map(measured.steps.map((s) => [s.name, s.statements]));
      for (const [name, mainStatements] of Object.entries(MAIN_BASELINE_STATEMENTS)) {
        expect(byName.get(name), `step ${name} is missing from the scenario`).toBeDefined();
        expect(
          byName.get(name)!,
          `fast-path step ${name}: ${byName.get(name)} statements > ${mainStatements} on main`,
        ).toBeLessThanOrEqual(mainStatements);
      }

      const snapshot = readSnapshot();
      expect(snapshot.schemaVersion).toBe(1);
      expect(snapshot.scenario).toBe(SCENARIO_ID);
      expect(snapshot.edge).toBe(SCENARIO_EDGE);
      expect(snapshot.denylist).toEqual(NEW_TABLE_DENYLIST.map((r) => r.source));
      expect(
        snapshot.steps.map((s) => s.name),
        'snapshot step set/order differs from the scenario; re-record with HOT_PATH_BUDGET_RECORD=1',
      ).toEqual(measured.steps.map((s) => s.name));

      // The committed neutrality entries must equal the committed baseline (main) and be what was measured.
      expect(snapshot.neutrality, 'snapshot has no neutrality section; re-record with HOT_PATH_BUDGET_RECORD=1').toBeDefined();
      expect(snapshot.neutrality.fencedSteps).toEqual([...NEUTRALITY_FENCED_STEPS]);
      expect(Object.keys(snapshot.neutrality.postures)).toEqual(UNSERVED_POSTURES.map((p) => p.name));
      const committedBase = new Map(snapshot.steps.map((s) => [s.name, s]));
      for (const [postureName, entry] of Object.entries(snapshot.neutrality.postures)) {
        expect(entry.steps.map((s) => s.name)).toEqual([...NEUTRALITY_FENCED_STEPS]);
        for (const step of entry.steps) {
          const base = committedBase.get(step.name)!;
          expect(
            { statements: step.statements, locks: step.locks },
            `committed ${postureName}/${step.name} differs from the committed psa-canonical baseline`,
          ).toEqual({ statements: base.statements, locks: base.locks });
          expect(
            { statements: step.statements, locks: step.locks },
            `measured ${postureName}/${step.name} differs from the committed entry`,
          ).toEqual(
            (({ statements, locks }) => ({ statements, locks }))(
              neutrality.postures[postureName].steps.find((s) => s.name === step.name)!,
            ),
          );
        }
      }

      const problems: string[] = [];
      for (const [i, step] of measured.steps.entries()) {
        const budget = snapshot.steps[i];
        for (const metric of ['statements', 'locks'] as const) {
          if (step[metric] > budget[metric]) {
            problems.push(
              `BUDGET EXCEEDED: step ${step.name} ${metric} ${step[metric]} > budget ${budget[metric]}. ` +
                'If the increase is intended, re-record with HOT_PATH_BUDGET_RECORD=1 and include ' +
                'server/src/test/contract/hotPathQueryBudget.json in this PR diff.',
            );
          } else if (step[metric] < budget[metric]) {
            problems.push(
              `BUDGET IMPROVED: step ${step.name} ${metric} ${step[metric]} < budget ${budget[metric]}. ` +
                'Re-record with HOT_PATH_BUDGET_RECORD=1 and commit hotPathQueryBudget.json so the budget ratchets down.',
            );
          }
        }
      }
      expect(problems, problems.join('\n')).toEqual([]);
    },
    HOOK_TIMEOUT,
  );

  it('runs the scenario on noon UTC of the 15th, whatever the wall-clock day', () => {
    for (const wall of ['2026-11-30T23:59:59Z', '2026-12-01T00:00:00Z', '2028-02-29T15:00:00Z', '2027-01-31T03:00:00Z']) {
      const clock = scenarioClockFor(new Date(wall));
      expect(clock.toISOString()).toBe(`${wall.slice(0, 7)}-15T12:00:00.000Z`);
    }
  });

  it('normalises statements: parameterised text only, verb, first table, lock', () => {
    const s = describeStatement('select  *\n from "tickets" t join users u on u.a = $1 where t.tenant = $2 for update');
    expect(s).toMatchObject({ verb: 'select', table: 'tickets', lock: true });
    expect(s?.sql).toBe('select * from "tickets" t join users u on u.a = ? where t.tenant = ? for update');
    expect(s?.tables).toEqual(['tickets', 'users']);
    expect(describeStatement('insert into public.comments (a) values ($1)')).toMatchObject({ verb: 'insert', table: 'comments', lock: false });
    for (const ignored of ['BEGIN;', 'commit', 'ROLLBACK', 'SAVEPOINT trx2;', 'RELEASE SAVEPOINT trx2;']) {
      expect(describeStatement(ignored)).toBeNull();
    }
  });
});

describe('hot-path scenario clock', () => {
  // The extreme offsets (UTC-12, UTC+14) plus common billing timezones.
  const TIME_ZONES = ['Etc/GMT+12', 'America/Los_Angeles', 'UTC', 'Asia/Kolkata', 'Pacific/Kiritimati'];

  it('never lands on the first or last calendar day of a month, in any timezone', () => {
    const offending: string[] = [];
    for (let day = Date.UTC(2024, 0, 1); day < Date.UTC(2029, 0, 1); day += 24 * 60 * 60 * 1000) {
      for (const msOfDay of [0, 12 * 60 * 60 * 1000, 24 * 60 * 60 * 1000 - 1]) {
        const pinned = scenarioClockFor(new Date(day + msOfDay));
        for (const timeZone of TIME_ZONES) {
          const local = Temporal.Instant.from(pinned.toISOString()).toZonedDateTimeISO(timeZone).toPlainDate();
          if (local.day === 1 || local.day === local.daysInMonth) offending.push(`${pinned.toISOString()} ${timeZone} -> ${local}`);
        }
      }
    }
    expect(offending).toEqual([]);
  });

  it('keeps the month-end early close (+4 invoice.generate statements) out of the scenario on a real month end', () => {
    // The open November window of the fixture's open-ended monthly arrears contract line.
    const novemberWindow = {
      duePosition: 'arrears' as const,
      cadenceSource: 'client_schedule' as const,
      servicePeriodStart: '2026-11-01',
      servicePeriodEnd: '2026-12-01',
      invoiceWindowStart: '2026-12-01',
    };
    const realMonthEnd = new Date('2026-11-30T06:14:00Z');
    const eligibleOn = (asOf: Date, timeZone: string) =>
      evaluateCalendarMonthEndEarlyCloseEligibility({ ...novemberWindow, asOf, timeZone }).eligible;
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: realMonthEnd });
      expect(eligibleOn(new Date(), 'UTC')).toBe(true);

      vi.useFakeTimers({ toFake: ['Date'], now: scenarioClockFor(realMonthEnd) });
      for (const timeZone of TIME_ZONES) {
        // Temporal.Now is what getAvailableRecurringDueWork resolves "today" from.
        const today = new Date(Temporal.Now.instant().epochMilliseconds);
        expect(eligibleOn(today, timeZone), timeZone).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
