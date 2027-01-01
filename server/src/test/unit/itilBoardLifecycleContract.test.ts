/**
 * T184–T196 (wiring) — F103–F112 of `ee/plans/2026-11-21-itil-remediation` (`board-lifecycle`).
 *
 * One implementation of board create, update and delete, with the server actions and the REST
 * service adding nothing but authentication, a transaction and error shaping. The behaviour is in
 * `src/test/integration/itilBoardLifecycle.integration.test.ts`; what this file keeps honest is
 * that neither caller grows a second copy of the lifecycle.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function source(relativePath: string): string {
  return fs.readFileSync(path.resolve(REPO_ROOT, relativePath), 'utf8');
}

const ACTIONS = 'packages/tickets/src/actions/board-actions/boardActions.ts';
const SERVICE = 'server/src/lib/api/services/BoardService.ts';
const CORE = 'packages/tickets/src/services/boardLifecycle.ts';
/** The create itself, below every package that needs it (F111). */
const SHARED_CORE = 'shared/lib/tickets/boardCreateCore.ts';

describe('ITIL board lifecycle wiring', () => {
  it('T184: the board actions keep the guard and hand the work to the core functions', () => {
    const actions = source(ACTIONS);
    for (const symbol of ['createBoardCore(trx, tenant,', 'updateBoardCore(trx, tenant,', 'deleteBoardCore({ db, trx }, tenant,']) {
      expect(actions, `boardActions must call ${symbol}`).toContain(symbol);
    }
    // The guard is still the first thing each of the three does.
    for (const action of ['create', 'update', 'delete']) {
      expect(actions).toContain(`boardMutationGuard(user, '${action}'`);
    }
    // And the board's shape is no longer decided here: no board insert, no ITIL setup, no status
    // seeding, no category sweep.
    expect(actions).not.toContain("tenantScopedTable('boards')\n        .insert(");
    expect(actions).not.toContain('ItilStandardsService');
    expect(actions).not.toContain('deleteEntityWithValidation');
  });

  it('T185, T186, T195, T196: the REST service calls the same three functions and nothing else', () => {
    const service = source(SERVICE);
    expect(service).toContain("from '@alga-psa/tickets/services/boardLifecycle'");
    expect(service).toContain('createBoardCore(trx, tenant, { userId: context.userId }, writable as never)');
    expect(service).toContain('updateBoardCore(trx, tenant, { userId: context.userId }, id, writable as never)');
    expect(service).toContain('deleteBoardCore({ db: knex, trx }, tenant, { userId: context.userId }, id, {');
    // It no longer writes the board row itself, nor publishes the events the core publishes.
    expect(service).not.toContain('addCreateAuditFields');
    expect(service).not.toContain("eventType: 'BOARD_CREATED'");
    expect(service).not.toContain('super.delete(');
    // A refused shape is the caller's to fix.
    expect(service).toContain('rethrowBoardLifecycleRefusal');
  });

  it('T187, T188: the create settles its default priority through R7, after the ITIL setup', () => {
    const core = source(SHARED_CORE);
    const body = core.slice(core.indexOf('export async function createBoardRecord'));
    expect(body).toContain('defaultPriorityForBoardRow(trx, tenant, {');
    expect(body.indexOf('hooks.setupItilBoard(')).toBeLessThan(
      body.indexOf('defaultPriorityForBoardRow(trx, tenant, {')
    );
    // The statuses are seeded after both, so a board is never half-built.
    expect(body.indexOf('defaultPriorityForBoardRow(trx, tenant, {')).toBeLessThan(
      body.indexOf('seedBoardTicketStatusesFromStandards(')
    );
    // No local copy of the priority rule is left.
    expect(body).not.toContain('CASE WHEN itil_priority_level = 3');
    // The ITIL setup is the tickets package's to supply, and the create refuses to build an ITIL
    // board without it, so no runtime can make one that has no standard categories.
    expect(body).toContain("if (categoryKind === 'itil' && !hooks.setupItilBoard) {");
    expect(source(CORE)).toContain('ItilStandardsService.handleItilConfiguration(');
  });

  it('T189, T190, T191: R1 and the default-priority family are checked in the core, for both callers', () => {
    const shared = source(SHARED_CORE);
    expect(shared).toContain('export const MIXED_BOARD_KINDS_MESSAGE');
    expect(shared).toContain('export async function assertDefaultPriorityFitsKind(');
    const create = shared.slice(shared.indexOf('export async function createBoardRecord'));
    expect(create).toContain('if (categoryKind !== priorityKind) {');
    expect(create).toContain('assertDefaultPriorityFitsKind(trx, tenant, board.default_priority_id, priorityKind)');
    // The tickets package re-exports them rather than keeping a second copy.
    const core = source(CORE);
    expect(core).toMatch(
      /export \{[^}]*\bBoardLifecycleError\b[^}]*\bisBoardLifecycleError\b[^}]*\bMIXED_BOARD_KINDS_MESSAGE\b[^}]*\}/
    );
    expect(core).not.toContain('export class BoardLifecycleError');
    const update = core.slice(core.indexOf('export async function updateBoardCore('));
    expect(update).toContain('if (touchesKind && nextCategoryKind !== nextPriorityKind) {');
    expect(update).toContain('assertDefaultPriorityFitsKind(trx, tenant, boardData.default_priority_id, nextPriorityKind)');
  });

  it('T192, T193: the create stores the default team and returns the row after setup', () => {
    const shared = source(SHARED_CORE);
    expect(shared).toContain('default_assigned_team_id: board.default_assigned_team_id || null');
    const create = shared.slice(shared.indexOf('export async function createBoardRecord'));
    expect(create).toContain("const createdBoard = ((await tenantScopedTable('boards').where({ board_id: newBoardId }).first()) ??");
    expect(create).toContain('changes: { after: createdBoard }');
    // The settings screen's wrapper passes the team straight through.
    expect(source(CORE)).toContain('default_assigned_team_id: boardData.default_assigned_team_id');
  });

  it('T194: no caller creates a board of its own — structure only', () => {
    // What the board import actually produces is driven in
    // `src/test/integration/itilBoardLifecycle.integration.test.ts`; this keeps the two imports
    // that make one create possible from drifting back apart.

    // Onboarding can call the core directly (it already depends on the tickets package).
    const onboarding = source('packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts');
    expect(onboarding).toContain("import { createBoardCore } from '@alga-psa/tickets/services/boardLifecycle'");
    expect(onboarding).toContain('const createdBoard = await createBoardCore(');

    // The reference-data import cannot: `tickets` depends on `reference-data`, so a direct call
    // would be a cycle. The create is registered with it at startup instead (F111), and this
    // package must still not import the tickets package.
    const referenceData = source('packages/reference-data/src/actions/referenceDataActions.ts');
    expect(referenceData).toContain("import { requireBoardCreator } from '../lib/boardCreator'");
    expect(referenceData).not.toContain("from '@alga-psa/tickets");
    expect(source('server/src/lib/initializeApp.ts')).toContain(
      "await import('@alga-psa/tickets/services/registerBoardLifecycle')"
    );

    // The Temporal worker cannot import either package, so it calls the create in `shared`. What
    // the provisioned board comes out as is driven in
    // `ee/temporal-workflows/src/__tests__/integration/coManagedProvisioning.integration.test.ts`.
    const provisioning = source('ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts');
    expect(provisioning).toContain("from '@alga-psa/shared/lib/tickets/boardCreateCore.js'");
    expect(provisioning).toContain('await createBoardRecord(trx, tenant, { userId: null }, {');
    expect(provisioning).not.toContain("table('boards').insert(");

    // And the two dead creates are gone: nothing reaches them, so they cannot drift back in.
    for (const file of [
      'shared/models/ticketModel.ts',
      'shared/services/emailService.ts',
      'shared/workflow/actions/emailWorkflowActions.ts',
      'packages/integrations/src/actions/email-actions/emailActions.ts',
    ]) {
      const text = source(file);
      expect(text, `${file} must not create a board`).not.toContain('findOrCreateBoard');
      expect(text, `${file} must not create a board`).not.toContain('createBoardFromEmail');
    }
  });
});
