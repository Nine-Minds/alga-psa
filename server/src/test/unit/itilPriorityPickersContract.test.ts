/**
 * T172–T183 (wiring) — F092–F102 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * Every priority picker narrows its list by the board it is picking for, through one helper
 * (`filterPrioritiesForBoard`) on the client and the canonical board-scoped lister on the server.
 * The helper's own behaviour is `packages/tickets/src/lib/boardDefaultPriority.test.ts`; the
 * server listers run against a database in `src/test/integration/itilPriorityPickers.integration.test.ts`.
 * What this file keeps honest is that no picker has a second copy of the rule.
 *
 * The pickers whose own list is driven rather than pinned, each with the board handed in:
 *
 * - T173 — `ee/server/src/components/workflow-designer/__tests__/WorkflowPriorityPicker.test.tsx`
 *   and `ee/packages/workflows/src/components/automation-hub/WorkflowActionInputFixedPicker.priority.test.tsx`;
 * - T175 — `server/src/test/integration/itilCoManagedTicketEdit.db.test.ts`;
 * - T176 — `server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.priorities.test.tsx`;
 * - T177 — `packages/assets/src/components/CreateTicketFromAssetButton.priorities.test.tsx`;
 * - T179 — `packages/tickets/src/components/TicketImportDialog.priorities.test.tsx`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function source(relativePath: string): string {
  return fs.readFileSync(path.resolve(REPO_ROOT, relativePath), 'utf8');
}

/** Every `@alga-psa/*` package imported anywhere under a source tree — the build graph's edges. */
function importedPackages(relativeDir: string): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const match of text.matchAll(/(?:from|import|require\()\s*['"](@alga-psa\/[^'"/]+)/g)) {
        found.add(match[1]);
      }
    }
  };
  walk(path.resolve(REPO_ROOT, relativeDir));
  return [...found].sort();
}

/** Files that render or configure a ticket priority list. */
const PICKER_FILES = [
  'packages/tickets/src/components/QuickAddTicket.tsx',
  'packages/tickets/src/components/ticket/TicketInfo.tsx',
  'packages/tickets/src/components/ticket/bento/BentoHero.tsx',
  'packages/tickets/src/components/settings/BoardsSettings.tsx',
  'packages/tickets/src/components/TicketImportDialog.tsx',
  'packages/surveys/src/components/triggers/TriggerForm.tsx',
  'server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.tsx',
  'server/src/components/telephony/QuickCallTicketForm.tsx',
  'packages/assets/src/components/CreateTicketFromAssetButton.tsx',
  'ee/server/src/components/settings/integrations/HuntressIntegrationSettings.tsx',
];

describe('ITIL priority picker wiring', () => {
  it('T172: every client picker filters through the one helper, and none keeps its own family test', () => {
    for (const file of PICKER_FILES) {
      const text = source(file);
      expect(text, `${file} must filter priorities through the shared helper`).toContain(
        'filterPrioritiesForBoard('
      );
      // The copies this group removed: a hand-written family comparison in a picker.
      const ownFamilyTest =
        /priority_type\s*===\s*'itil'\s*\n?\s*\?\s*Boolean\(/.test(text) ||
        /\.filter\(\([^)]*\)\s*=>\s*!?[a-zA-Z.]*is_from_itil_standard\)/.test(text);
      expect(ownFamilyTest, `${file} still has its own copy of the family rule`).toBe(false);
    }
  });

  it('T173: the option payload and the action schemas carry what the two pickers narrow by', () => {
    // The narrowing itself is rendered in WorkflowPriorityPicker.test.tsx (designer copy) and
    // WorkflowActionInputFixedPicker.priority.test.tsx (automation-hub copy). What cannot be seen
    // from a render is that the payload and the action schema carry the two halves it needs.
    expect(source('packages/types/src/lib/email.ts')).toContain('priority_type?: string | null');
    expect(source('packages/types/src/lib/email.ts')).toContain('is_from_itil_standard?: boolean | null');
    expect(source('packages/integrations/src/actions/email-actions/ticketFieldOptionsActions.ts')).toContain(
      "'board_id as id', 'board_name as name', 'is_default', 'priority_type'"
    );
    // The two create-side actions declare the board their priority picker depends on.
    expect(source('shared/workflow/runtime/actions/businessOperations/tickets.ts')).toContain(
      "priority_id: withWorkflowPicker(uuidSchema, 'Priority id', 'ticket-priority', ['board_id'])"
    );
    expect(source('shared/workflow/runtime/actions/businessOperations/assetMaintenance.ts')).toContain(
      "priority_id: withWorkflowPicker(uuidSchema, 'Priority id', 'ticket-priority', ['board_id'])"
    );
  });

  it('T174: the Huntress severity map is offered the selected board’s priorities', () => {
    const actions = source('ee/server/src/lib/actions/integrations/huntressActions.ts');
    expect(actions).toContain("'board_id', 'board_name', 'priority_type'");
    expect(actions).toContain("'priority_id', 'priority_name', 'is_from_itil_standard'");
    const screen = source('ee/server/src/components/settings/integrations/HuntressIntegrationSettings.tsx');
    expect(screen).toContain('const selectedBoardPriorityType = routingOptions?.boards.find');
    expect(screen).toContain('filterPrioritiesForBoard(');
  });

  it('T176, T177: neither screen keeps its own board-default rule, and assets stays below tickets', () => {
    // Both lists are rendered with an ITIL board and a custom board in
    // ServiceRequestDefinitionEditorPage.priorities.test.tsx and
    // CreateTicketFromAssetButton.priorities.test.tsx. These two facts are not visible there:
    // the editor dropped its own copy of the board-default rule, and the from-asset dialog takes
    // the shared helper from `shared`, because importing the tickets copy closes a build cycle
    // (@alga-psa/tickets depends on assets through inventory) and nx refuses the build.
    const editor = source('server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.tsx');
    expect(editor).not.toContain('function getDefaultPriorityId(');
    expect(editor).toContain("from '@alga-psa/tickets/lib/boardDefaultPriority'");

    const asset = source('packages/assets/src/components/CreateTicketFromAssetButton.tsx');
    expect(asset).toContain("from '@alga-psa/shared/lib/tickets/boardPriorityOptions'");
    expect(importedPackages('packages/assets/src')).not.toContain('@alga-psa/tickets');

    // The surveys trigger form takes the same `shared` copy, for the layering reason rather than a
    // cycle: one feature package may not import another (custom-rules/no-feature-to-feature-imports).
    const trigger = source('packages/surveys/src/components/triggers/TriggerForm.tsx');
    expect(trigger).toContain("from '@alga-psa/shared/lib/tickets/boardPriorityOptions'");
    expect(importedPackages('packages/surveys/src')).not.toContain('@alga-psa/tickets');
  });

  // T178 is rendered in InlinePriorityPicker.test.tsx, including board moves and type switches.

  it('T180: the webhook and RMM rule lookups offer ticket priorities only', () => {
    const webhook = source('server/src/lib/actions/inboundWebhookLookups.ts');
    const priorityCase = webhook.slice(webhook.indexOf("case 'ticket_priority': {"));
    expect(priorityCase.slice(0, 1_200)).toContain("where({ item_type: 'ticket' })");
    // Keep the shared family rule: custom priorities include legacy NULL flags, not just false.
    // boardFieldRules.priorityKind.test.ts checks its grouping; the integration suite drives the lookup.
    expect(priorityCase.slice(0, 1_200)).toContain(
      'applyPriorityKindFilter(query, boardFieldKind(priorityBoard.priority_type))'
    );

    const rmm = source('packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts');
    const options = rmm.slice(rmm.indexOf('const [boards, priorities, closedStatuses, users, organizations]'));
    expect(options.slice(0, 900)).toContain("where({ item_type: 'ticket' })");
  });

  it('T181: GET /api/v1/tickets/priorities takes a board and returns the level', () => {
    const route = source('server/src/app/api/v1/tickets/priorities/route.ts');
    expect(route).toContain("req.nextUrl.searchParams.get('board_id')");
    expect(route).toContain('listPrioritiesForBoard(knex, tenantId, boardId, \'ticket\')');
    expect(route).toContain('itil_priority_level');
    // Without a board the answer is unchanged: every ticket priority.
    const withoutBoard = route.slice(route.lastIndexOf("const priorities = await tenantDb("));
    expect(withoutBoard).toContain("where({ item_type: 'ticket' })");
  });

  it('T182: mobile asks the API for the ticket board’s priorities', () => {
    expect(source('ee/mobile/src/api/tickets.ts')).toContain(
      'const query = params.boardId ? `?board_id=${encodeURIComponent(params.boardId)}` : "";'
    );
    const hook = source('ee/mobile/src/features/ticketDetail/hooks/useTicketPriority.ts');
    expect(hook).toContain('boardId: deps.boardId ?? null');
    expect(hook).toContain('priorityOptions: deps.boardId');
    expect(source('ee/mobile/src/screens/TicketDetailScreen.tsx')).toContain('boardId: boardId ?? null');
  });

  it('T183: the shared helper is the only client-side family rule left in the repo', () => {
    const roots = ['packages', 'server/src', 'ee/server/src', 'ee/packages'];
    const skip = new Set(['node_modules', 'dist', '.next', 'build', '__snapshots__']);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.tsx$/.test(entry.name) || /\.(test|spec)\.tsx$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        // A component deciding a priority's family for itself, rather than asking the helper.
        if (/\.filter\(\([^)]*\)\s*=>\s*!?[a-zA-Z.]*\.?is_from_itil_standard[^a-zA-Z_]/.test(text)) {
          offenders.push(path.relative(REPO_ROOT, full));
        }
      }
    };
    for (const root of roots) {
      const full = path.resolve(REPO_ROOT, root);
      if (fs.existsSync(full)) walk(full);
    }

    expect(offenders.sort(), 'components filtering priorities by family on their own').toEqual([]);
  });
});
