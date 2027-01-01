#!/usr/bin/env node

/**
 * One set of rules for the board-owned ticket fields — `ee/plans/2026-11-21-itil-remediation`
 * (F135). The rules live in `shared/lib/tickets/boardFieldRules.ts`; this guard keeps new code
 * from going around them.
 *
 * It fails on two things, outside an allow-list:
 *
 *   1. a direct query of `priorities` or `categories` — the list a picker offers comes from
 *      `listPrioritiesForBoard` / `listCategoriesForBoard`, so a board never offers a value the
 *      server then refuses (R2, R3);
 *   2. a direct write of a ticket's `priority_id`, `category_id`, `subcategory_id` or `board_id` —
 *      every create goes through `TicketModel.createTicket` and every update through
 *      `prepareTicketFieldPatch`, which is where Impact × Urgency, the family check and the
 *      standard-category translation happen (R4, R5, R6).
 *
 * The allow-list is the set of files that *are* the rules, the seeding they need, and the two
 * writers that insert a ticket row directly (they resolve their fields through the shared module
 * first). Adding a file to it is a deliberate act, reviewed with the diff.
 *
 * Usage:
 *   node scripts/guard-ticket-board-field-rules.mjs
 *   node scripts/guard-ticket-board-field-rules.mjs --root /tmp/fixture   # scan another tree
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(getFlag('--root') ?? process.cwd());
const SCAN_ROOTS = ['packages', 'server/src', 'shared', 'ee/server/src', 'ee/packages', 'ee/temporal-workflows/src', 'services'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', 'build', '__snapshots__', 'coverage']);

/**
 * Files whose direct `priorities` or `categories` access has been reviewed, each with a reason. The list is checked both ways: a file that is not here may not read the tables, and a
 * file here that no longer reads them is reported as stale, so the list cannot rot.
 */
const DISPLAY_JOIN = 'display join: labels a row that was already chosen; offers no list to choose from';
const LABEL_LOOKUP = 'reads one named row to label it; the choice itself was made through the rules';
const READ_ALLOW_LIST = new Map([
  ['packages/reference-data/src/models/priority.ts', 'priority CRUD with the public input whitelist'],
  ['packages/tickets/src/models/priority.ts', 'tenant-explicit priority model; feeds are narrowed by the board client helper'],
  ['packages/tickets/src/actions/ticketExportActions.ts', LABEL_LOOKUP],
  ['shared/lib/ticketActivity/curatedTicketDiff.ts', LABEL_LOOKUP],
  ['packages/search/src/indexers/category.ts', 'global search indexes one document per standard category (R9)'],
  ['ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts', 'seeds custom priorities before invoking the shared board create'],
  ['ee/temporal-workflows/src/db/product-upgrade-operations.ts', 'tops up SLA targets from tenant ITIL priorities during product upgrade'],
  ['server/src/lib/api/services/PriorityService.ts', 'read-only REST priority catalog; no board context (board picker uses the ticket route)'],
  ['packages/jobs/src/lib/migrations/apply/MigrationPlanner.ts', 'validates configured migration priority names before import'],
  ['packages/jobs/src/lib/migrations/apply/seededRowMatching.ts', 'import matching: finds which row on a board already holds a standard category before writing another; offers no list to choose from'],
  ['shared/lib/ticketQuery/ticketQuerySchema.ts', 'standard-aware category predicates shared by lists, saved views, checklist rules, Ghost Usage and KB filters (R9)'],
  // The rules themselves, and the seeding that creates the rows they describe.
  ['shared/lib/tickets/boardFieldRules.ts', 'the rules'],
  ['shared/lib/tickets/boardFieldFallbackTrace.ts', LABEL_LOOKUP],
  ['shared/lib/tickets/boardCreateCore.ts', 'the one board create: owns a board’s default priority (R7) and asks the rules for the rest'],
  ['packages/tickets/src/services/itilStandardsService.ts', 'seeds the standard priorities and each ITIL board’s category set'],
  ['packages/tickets/src/services/boardLifecycle.ts', 'board create/update/delete: owns a board’s default priority and its category set'],
  ['packages/tickets/src/lib/ticketFieldReferences.ts', 'the client-side half of the rules, delegating to the shared module'],
  ['packages/reference-data/src/actions/referenceDataActions.ts', 'reference-data CRUD and import: owns these rows'],
  ['packages/reference-data/src/actions/priorityActions.ts', 'priority CRUD: owns these rows'],
  ['packages/sla/src/services/itilSlaService.ts', 'maps the ITIL priorities onto the standard SLA targets'],
  // Category CRUD and the REST surfaces over it: they own the rows, and their board checks go
  // through the shared module.
  ['server/src/lib/api/services/CategoryService.ts', 'category CRUD over REST: owns these rows'],
  ['packages/tickets/src/actions/ticketCategoryActions.ts', 'category CRUD on the web: owns these rows'],
  ['server/src/app/api/v1/tickets/categories/route.ts', 'REST category list: narrows by board through the shared rule'],
  ['server/src/app/api/v1/tickets/priorities/route.ts', 'REST priority list: narrows by board through the shared rule'],
  // Lookups and mappings that narrow by board through the shared rule's own helpers.
  ['server/src/lib/actions/inboundWebhookLookups.ts', 'webhook mapping lookups: narrowed by board through the shared rule'],
  ['packages/integrations/src/actions/email-actions/ticketFieldOptionsActions.ts', 'inbound-defaults options: narrowed by board through the shared rule'],
  ['packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts', 'RMM alert-rule options: narrowed by board through the shared rule'],
  ['ee/server/src/lib/actions/integrations/huntressActions.ts', 'Huntress mapping options: narrowed by board through the shared rule'],
  // Co-managed holds its own SLA/priority mappings for the other organisation's rows.
  ['packages/co-managed/src/slaPriorityMappings.ts', 'maps the other organisation’s priorities onto the MSP’s'],
  ['packages/co-managed/src/ticketEditing.ts', 'co-managed edit: checks the pair through the shared rule, then labels it'],
  ['packages/co-managed/src/ticketSla.ts', `${LABEL_LOOKUP} (the mapped MSP priority of a shared ticket)`],
  // Writers that resolve their fields through the shared module and then write the row.
  ['shared/models/ticketModel.ts', 'the create/update funnel: resolves the fields through the rules first'],
  ['shared/rmm/alerts/ticketCreator.ts', 'alert writer: resolves its fields through the rules first'],
  ['shared/workflow/runtime/actions/businessOperations/assetMaintenance.ts', 'maintenance ticket: checks the pair through the rules first'],
  ['shared/workflow/runtime/actions/businessOperations/tickets.ts', 'workflow update: the row must exist before the model applies the rules'],
  // Not a production path (one integration test uses it); kept out of scope by the plan.
  ['shared/services/emailService.ts', 'not a production path (one integration test uses it); out of scope by the plan'],
  // Email routing resolves a stored default's row to publish it on the event.
  ['server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts', `${LABEL_LOOKUP} (the email payload’s priority and category names)`],
  // The data-migration export labels existing ticket rows.
  ['packages/jobs/src/lib/migrations/AmpExportService.ts', `${DISPLAY_JOIN} (an export of existing tickets)`],
  // Not our table: a key in another system's API response.
  ['packages/migration-sources/src/halopsa/index.ts', 'HaloPSA API response key (`/Priority`), not the priorities table; the puller has no database access'],
  ['packages/emulators/salesbuildr/src/register.ts', 'Salesbuildr emulator state view of its own product categories, not the categories table'],
  // Pickers and feeds that list across boards on purpose, through the shared rule or its R9 helper.
  ['packages/tickets/src/actions/optimizedTicketActions.ts', 'ticket feeds: categories through listCategoriesForBoard / standardCategoryFilterOptions, priorities filtered by the client helper'],
  ['packages/tickets/src/actions/ticketActions.ts', 'ticket feeds: display joins and the subcategory parent check beside prepareTicketFieldPatchOrThrow'],
  ['packages/documents/src/actions/kbArticleActions.ts', 'knowledge-base options are grouped; both article lists match through the shared R9 predicate'],
  ['packages/reporting/src/actions/reportScheduleActions.ts', 'scheduled ghost-usage filter options are grouped across boards; the report itself matches through the shared R9 predicate'],
  ['packages/inventory/src/lib/ghostUsage.ts', 'ghost-usage options are grouped; counts, review and classification match through the shared R9 predicate'],
  // Rows that are created by a wizard or an import, not offered as a choice on a ticket.
  ['packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts', 'onboarding wizard: seeds the tenant’s own priorities and categories'],
  ['packages/tickets/src/actions/ticketImportActions.ts', 'CSV import: the dialog matches names itself and offers each board its own family'],
  // Project-task priorities are a different family of rows (item_type 'project_task').
  ['packages/projects/src/actions/phaseTaskImportActions.ts', 'project-task priorities (item_type project_task), not a board’s ticket priorities'],
  ['packages/projects/src/lib/recordsImport/projectTaskImportReferences.ts', 'project-task priorities (item_type project_task): checks that the one a row names still exists'],
  ['packages/projects/src/actions/projectTaskExportActions.ts', 'project-task priorities (item_type project_task), not a board’s ticket priorities'],
  ['packages/projects/src/lib/projectTaskReadProjection.ts', 'labels each project task’s own priority (item_type project_task) in the masked read projection; offers no list to choose from'],
  // Delete dialogs name the rows that block a deletion; nothing is offered as a choice.
  ['packages/core/src/config/deletion/index.ts', 'names the subcategories blocking a category delete; offers no list to choose from'],
  // One named row, read to label it or to price an SLA target.
  ['packages/sla/src/actions/slaActions.ts', `${LABEL_LOOKUP} (an SLA target’s priority)`],
  ['packages/user-activities/src/actions/activityStatusActions.ts', `${LABEL_LOOKUP}; the ticket write beside it goes through prepareTicketFieldPatch`],
  ['server/src/lib/eventBus/subscribers/internalNotificationSubscriber.ts', `${LABEL_LOOKUP} (the old and new priority names in a notification)`],
  // Display joins: a ticket row's priority or category name, read with the row.
  ['ee/packages/microsoft-teams/src/lib/teams/teamsPsaData.ts', DISPLAY_JOIN],
  ['ee/server/src/services/smartSearch/entities/project.ts', DISPLAY_JOIN],
  ['ee/server/src/services/smartSearch/entities/ticket.ts', DISPLAY_JOIN],
  ['packages/assets/src/actions/assetActions.ts', DISPLAY_JOIN],
  ['packages/client-portal/src/actions/client-portal-actions/client-project-details.ts', DISPLAY_JOIN],
  ['packages/client-portal/src/actions/client-portal-actions/client-tickets.ts', DISPLAY_JOIN],
  ['packages/clients/src/actions/clientPulseActions.ts', DISPLAY_JOIN],
  ['packages/clients/src/actions/contact-actions/contactBentoActions.ts', DISPLAY_JOIN],
  ['packages/co-managed/src/sharedTicketDetails.ts', DISPLAY_JOIN],
  ['packages/co-managed/src/sharedWorkRead.ts', DISPLAY_JOIN],
  ['packages/co-managed/src/ticketQueue.ts', DISPLAY_JOIN],
  ['packages/ee/src/services/documentAssistContextService.ts', DISPLAY_JOIN],
  ['packages/reporting/src/actions/helpdeskReportActions.ts', DISPLAY_JOIN],
  ['packages/reporting/src/actions/report-actions/clientServiceSummary.ts', `${DISPLAY_JOIN} (a listed ticket's priority name, left-joined so a ticket with none is still listed)`],
  ['packages/scheduling/src/actions/ticketLookupActions.ts', DISPLAY_JOIN],
  ['packages/sla/src/actions/slaBreachReportActions.ts', `${DISPLAY_JOIN} (a breached ticket's priority name, left-joined so a ticket with none is still listed)`],
  ['packages/sla/src/actions/slaReportingActions.ts', DISPLAY_JOIN],
  ['packages/sla/src/services/escalationService.ts', DISPLAY_JOIN],
  ['packages/sla/src/services/slaNotificationService.ts', DISPLAY_JOIN],
  ['packages/tickets/src/lib/labelViewModelProvider.ts', DISPLAY_JOIN],
  ['packages/tickets/src/models/ticket.ts', DISPLAY_JOIN],
  ['packages/user-activities/src/actions/activityAggregationActions.ts', DISPLAY_JOIN],
  ['server/src/lib/api/services/ProjectService.ts', DISPLAY_JOIN],
  ['server/src/lib/api/services/TicketService.ts', `${DISPLAY_JOIN}; result/count category filters use the shared standard-category predicate; writes go through prepareTicketFieldPatch`],
  ['server/src/lib/eventBus/subscribers/slaNotificationSubscriber.ts', DISPLAY_JOIN],
  ['server/src/lib/eventBus/subscribers/webhook/webhookProjectPayload.ts', DISPLAY_JOIN],
  ['server/src/lib/eventBus/subscribers/webhook/webhookTicketPayload.ts', DISPLAY_JOIN],
  ['server/src/lib/notifications/boardUnassignedEscalationSweep.ts', DISPLAY_JOIN],
  ['shared/lib/projects/projectTaskWriteCore.ts', `${DISPLAY_JOIN} (the priority name of a deleted project task)`],
]);

/** Files that may write a ticket's board-owned fields directly. */
const WRITE_ALLOW_LIST = new Set([
  // The create funnel itself.
  'shared/models/ticketModel.ts',
  // The two alert writers that insert their ticket row directly; both resolve the fields first.
  'shared/rmm/alerts/ticketCreator.ts',
  'ee/server/src/lib/integrations/huntress/incidents/ticketCreator.ts',
  // The AMP import's ticket projection. Its board, priority and category are all rows the same
  // package created in this import — the board is custom (no AMP field maps to category_type or
  // priority_type), the priorities carry no standard flag, and the categories arrive without a
  // board. Sending it through the rules would drop every imported category under the fall-back
  // policy (a boardless category does not belong to the ticket's board, R2), losing imported data,
  // and the row keeps its imported identity (AMP number, migration source, closed state) that
  // TicketModel.createTicket does not preserve.
  'packages/jobs/src/lib/migrations/apply/quietCoreApplier.ts',
  // Not a production path (see above).
  'shared/services/emailService.ts',
]);

// Inspect syntax nodes rather than guessing where a call begins. This covers type arguments,
// aliases, arbitrary helper names and multiline calls without treating comments as product code.
const TABLE_NAME_LITERAL = /^(priorities|categories)(?:\s+as\s+\w+)?$/i;
const NON_TABLE_CALLS = new Set([
  // Translation/section keys and reference-data actions, not SQL. The actions themselves are scanned.
  't', 'field', 'describeRecord', 'getReferenceData', 'checkImportConflicts',
  'importReferenceData', 'deleteReferenceDataItem', 'getAvailableReferenceData',
  'ids', 'toggleImportDialog', 'onShowConflictDialog', 'ticketFieldOptionsLoadError',
  'toggleSection', 'setActiveSection', 'setActiveTab',
]);
const COLLECTION_METHODS = new Set(['has', 'add', 'get', 'set', 'delete', 'includes', 'indexOf', 'push']);
const BOARD_FIELDS = new Set(['priority_id', 'category_id', 'subcategory_id', 'board_id']);
const TICKETS_TABLE_NAME = /^tickets(?:\s+as\s+\w+)?$/i;

function getFlag(flag) {
  const index = process.argv.indexOf(flag);
  return index !== -1 && index + 1 < process.argv.length ? process.argv[index + 1] : null;
}

function collectSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(abs));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec|contract\.test)\.tsx?$/.test(entry.name)) {
      files.push(abs);
    }
  }
  return files;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

/** Every table literal used as a call argument, including helpers not known to this guard. */
function findTableReads(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const reads = [];
  function visit(node) {
    // Raw SQL may be assembled before it is passed to knex. Inspect its literal fragments too.
    const sql = ts.isStringLiteralLike(node) ? node.text
      : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map(span => span.literal.text).join(' ') : null;
    if (sql) {
      for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+"?(priorities|categories)"?\b/gi)) {
        reads.push({ line: lineOf(source, node.getStart(tree)), table: match[1], callee: 'SQL' });
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(tree);
      const exempt = callee.getText(tree) === 'Object.prototype.hasOwnProperty.call' ||
        NON_TABLE_CALLS.has(name) ||
        (ts.isPropertyAccessExpression(callee) && COLLECTION_METHODS.has(name));
      if (!exempt) {
        for (const arg of node.arguments) {
          const literals = ts.isStringLiteralLike(arg) ? [arg]
            : ts.isObjectLiteralExpression(arg) ? arg.properties.flatMap(property =>
              ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer)
                ? [property.initializer] : []) : [];
          for (const literal of literals) {
            const match = TABLE_NAME_LITERAL.exec(literal.text);
            if (match) reads.push({ line: lineOf(source, literal.getStart(tree)), table: match[1], callee: name });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return reads;
}

/**
 * Every variable this file assigns a string literal or an object literal to, by name, from a
 * declaration or a later assignment. A writer that assembles the table name and the row in
 * variables first (`table = 'tickets'; values = { board_id, ... }; own.table(table).insert(values)`)
 * is the same direct write as the inline form, so the guard resolves one hop by name.
 */
function collectLocalLiterals(tree) {
  const strings = new Map();
  const objects = new Map();
  const remember = (map, name, node) => {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(node);
  };
  function visit(node) {
    const pairs = ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      ? [[node.name.text, node.initializer]]
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)
        ? [[node.left.text, node.right]]
        : [];
    for (const [name, value] of pairs) {
      if (ts.isStringLiteralLike(value)) remember(strings, name, value);
      else if (ts.isObjectLiteralExpression(value)) remember(objects, name, value);
      else if (ts.isArrayLiteralExpression(value)) {
        for (const element of value.elements.filter(ts.isObjectLiteralExpression)) remember(objects, name, element);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { strings, objects };
}

/**
 * A write is "direct" when an update/insert on `tickets` names one of the board-owned columns.
 *
 * Literal payload objects (including insert arrays) are read, and so is one hop through a variable
 * of this file, so a writer cannot go around the guard by naming its table and its row. A payload
 * assembled from a function argument or a spread of another module's value is still not a shape
 * this guard can judge; the contract test (F136) covers those writers.
 */
function findDirectTicketWrites(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  const local = collectLocalLiterals(tree);
  const namesTickets = (arg) =>
    (ts.isStringLiteralLike(arg) && TICKETS_TABLE_NAME.test(arg.text)) ||
    (ts.isIdentifier(arg) && (local.strings.get(arg.text) ?? []).some((value) => TICKETS_TABLE_NAME.test(value.text)));
  // Follow only this write's receiver chain, never a nearby statement or a nested callback.
  // Callable knex/transaction roots, table/from and tenant helpers all name the table in args.
  function ticketRoot(node) {
    if (ts.isCallExpression(node)) {
      if (node.arguments.some(arg => namesTickets(arg) ||
        (ts.isObjectLiteralExpression(arg) && arg.properties.some(property =>
          ts.isPropertyAssignment(property) && namesTickets(property.initializer))))) return node;
      return ticketRoot(node.expression);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return ticketRoot(node.expression);
    if (ts.isParenthesizedExpression(node)) return ticketRoot(node.expression);
    return null;
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      ['update', 'insert'].includes(node.expression.name.text)) {
      const root = ticketRoot(node.expression.expression);
      const payload = node.arguments[0];
      const objects = payload && ts.isObjectLiteralExpression(payload) ? [payload]
        : payload && ts.isArrayLiteralExpression(payload) ? payload.elements.filter(ts.isObjectLiteralExpression)
        : payload && ts.isIdentifier(payload) ? (local.objects.get(payload.text) ?? []) : [];
      if (root) for (const object of objects) {
        for (const property of object.properties) {
          const name = property.name;
          if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && BOARD_FIELDS.has(name.text)) {
            findings.push({ line: lineOf(source, root.getStart(tree)), field: name.text });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return findings;
}

const violations = [];
const allowedFilesSeen = new Set();
const staleCandidates = new Set();
const scannedRoots = SCAN_ROOTS.map((dir) => join(ROOT, dir)).filter(
  (dir) => existsSync(dir) && statSync(dir).isDirectory()
);

for (const dir of scannedRoots) {
  for (const file of collectSourceFiles(dir)) {
    const rel = relative(ROOT, file).split('\\').join('/');
    // Test fixtures and harnesses seed rows; they are not product paths.
    if (/(^|\/)(test|tests|__tests__|e2e|test-utils)(\/|$)/.test(rel)) continue;
    const source = readFileSync(file, 'utf8');

    const reads = findTableReads(source, file);
    if (process.argv.includes('--inventory') && reads.length) {
      console.log(JSON.stringify({ file: rel, reason: READ_ALLOW_LIST.get(rel), reads }));
    }
    if (READ_ALLOW_LIST.has(rel)) {
      // A file present in the tree with no read left is a stale entry (reported below); a file the
      // scanned tree does not hold at all is simply not this run's business (fixture trees).
      if (reads.length > 0) allowedFilesSeen.add(rel);
      else staleCandidates.add(rel);
    } else {
      for (const read of reads) {
        violations.push(
          `${rel}:${read.line} reads \`${read.table}\` directly — list through shared/lib/tickets/boardFieldRules.ts`
        );
      }
    }

    if (!WRITE_ALLOW_LIST.has(rel)) {
      for (const finding of findDirectTicketWrites(source, file)) {
        violations.push(
          `${rel}:${finding.line} writes \`tickets.${finding.field}\` directly — go through TicketModel.createTicket or prepareTicketFieldPatch`
        );
      }
    }
  }
}

if (scannedRoots.length === 0) {
  console.error(`[ticket-board-field-rules] Nothing to scan under ${ROOT}`);
  process.exit(1);
}

for (const rel of staleCandidates) {
  if (allowedFilesSeen.has(rel)) continue;
  violations.push(
    `${rel} is on the read allow-list but no longer reads \`priorities\` or \`categories\` — delete the entry`
  );
}

if (violations.length > 0) {
  console.error('[ticket-board-field-rules] Board field rules bypassed:');
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  console.error(
    '\nThe rules live in shared/lib/tickets/boardFieldRules.ts. If a file genuinely owns these rows,'
  );
  console.error('add it to the allow-list in scripts/guard-ticket-board-field-rules.mjs, with the diff.');
  process.exit(1);
}

console.log('[ticket-board-field-rules] OK: every priority and category list, and every ticket field write, goes through the shared rules.');
