import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { CAPABILITY_KEYS, capabilityFeatureFlag, type CapabilityKey } from '@alga-psa/core/capability';
import { REPO, closure, isForbiddenForWorkers } from './importGraph';
import { isUiSlotSurface } from '@alga-psa/types';

/**
 * AST gate-coverage contract (plan 2.7, acceptance A7).
 *
 * Every capability entry point (co-managed, ticket-conversations) must pass
 * through one of the six capability adapters, naming its own capability, before
 * it touches the database. Later cards extend
 * ENTRY_POINT_GLOBS; they never delete from it (registry sanity below).
 */

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const SCAN_ROOTS = ['server/src', 'packages', 'shared', 'services', 'ee/temporal-workflows', 'ee/server/src'] as const;

/**
 * The registry later cards extend. One entry per surface family in plan 2.7 / 4.
 * `ruleA: false` only for UI component trees: they are gated where they are
 * mounted (an RSC page adapter or `resolveUiSlots`), so a presentational child
 * need not re-gate; Rule C (no raw flag read) still applies to every file.
 */
export interface EntryPointFamily {
  id: string;
  glob: string;
  /** The capability whose gate every file in this family must go through. */
  capability: CapabilityKey;
  ruleA: boolean;
}

export const ENTRY_POINT_FAMILIES: readonly EntryPointFamily[] = [
  { id: 'rsc-pages', glob: 'server/src/app/msp/co-manag*/**', capability: 'co-managed', ruleA: true },
  { id: 'rest-routes', glob: 'server/src/app/api/**/co-management/**', capability: 'co-managed', ruleA: true },
  { id: 'server-actions', glob: 'server/src/lib/actions/coManaged*', capability: 'co-managed', ruleA: true },
  { id: 'package-actions', glob: 'packages/co-managed/src/**/actions*', capability: 'co-managed', ruleA: true },
  // Shared PSA/customer actions and token verification discover product and
  // trusted tenant first, then delegate to the separately registered guard.
  { id: 'user-invitation-actions', glob: 'packages/users/src/actions/user-actions/userInvitationActions.ts', capability: 'co-managed', ruleA: false },
  { id: 'user-invitation-service', glob: 'packages/users/src/services/UserInvitationService.ts', capability: 'co-managed', ruleA: false },
  { id: 'user-invitation-gate', glob: 'packages/users/src/lib/coManagedInvitationCapability.ts', capability: 'co-managed', ruleA: true },
  { id: 'jobs', glob: 'packages/jobs/**/coManaged*', capability: 'co-managed', ruleA: true },
  { id: 'subscribers', glob: 'server/src/lib/eventBus/subscribers/coManaged*', capability: 'co-managed', ruleA: true },
  { id: 'temporal-activities', glob: 'ee/temporal-workflows/src/activities/coManaged*', capability: 'co-managed', ruleA: true },
  { id: 'temporal-workflows', glob: 'ee/temporal-workflows/src/workflows/coManaged*', capability: 'co-managed', ruleA: true },
  // The Temporal files are kebab-case; the camelCase globs above do not match them.
  { id: 'temporal-activities-kebab', glob: 'ee/temporal-workflows/src/activities/co-managed-provisioning*', capability: 'co-managed', ruleA: true },
  { id: 'independent-upgrade-activity', glob: 'ee/temporal-workflows/src/activities/co-managed-upgrade-activities.ts', capability: 'co-managed', ruleA: true },
  // Tenant deletion is a cross-capability lifecycle hook: it must clean up existing co-managed state even after
  // the capability lapses, so it is deliberately not gated by the current capability resolver.
  { id: 'tenant-deletion-cleanup', glob: 'ee/temporal-workflows/src/activities/co-managed-tenant-deletion-activities.ts', capability: 'co-managed', ruleA: false },
  // A workflow sandbox cannot import the adapter: its activities carry the gate.
  { id: 'temporal-workflows-kebab', glob: 'ee/temporal-workflows/src/workflows/co-managed*', capability: 'co-managed', ruleA: false },
  { id: 'ee-server-actions', glob: 'ee/server/src/lib/actions/coManaged*', capability: 'co-managed', ruleA: true },
  { id: 'shared-services', glob: 'shared/services/**/coManaged*', capability: 'co-managed', ruleA: true },
  // Co-managed UI mounts (plan 4). DO-NOT-PORT 24's raw-flag boundary lived at
  // server/src/components/co-managed/CoManagedFeatureBoundary.tsx.
  { id: 'server-ui', glob: 'server/src/components/co-managed/**', capability: 'co-managed', ruleA: false },
  { id: 'package-ui', glob: 'packages/co-managed/src/components/**', capability: 'co-managed', ruleA: false },
  // Ticket conversation surfaces are counted as their entry points land.
  { id: 'tc-ticket-ui', glob: 'packages/tickets/src/components/ticket/conversations/**', capability: 'ticket-conversations', ruleA: false },
  { id: 'tc-package-actions', glob: 'packages/conversations/src/**/actions*', capability: 'ticket-conversations', ruleA: true },
  { id: 'tc-ticket-actions', glob: 'packages/tickets/src/actions/**/conversation*', capability: 'ticket-conversations', ruleA: true },
  { id: 'tc-rest-routes', glob: 'server/src/app/api/**/tickets/**/conversations/**', capability: 'ticket-conversations', ruleA: true },
  { id: 'tc-rest-controller', glob: 'server/src/lib/api/controllers/ApiTicketConversationController.ts', capability: 'ticket-conversations', ruleA: true },
];

export const ENTRY_POINT_GLOBS: readonly string[] = ENTRY_POINT_FAMILIES.map((f) => f.glob);

/**
 * Registry sanity, written out literally (not derived from the registry): the
 * exact family set and, per family, how many production files it matches at
 * HEAD. Deleting a family, swapping one for another, or narrowing a glob so it
 * stops matching files all fail. Update the count when adding an entry point.
 */
export const EXPECTED_FAMILY_FILE_COUNTS: Readonly<Record<string, { glob: string; files: number }>> = {
  'rsc-pages': { glob: 'server/src/app/msp/co-manag*/**', files: 17 },
  'rest-routes': { glob: 'server/src/app/api/**/co-management/**', files: 3 },
  'server-actions': { glob: 'server/src/lib/actions/coManaged*', files: 28 },
  'package-actions': { glob: 'packages/co-managed/src/**/actions*', files: 0 },
  'user-invitation-actions': { glob: 'packages/users/src/actions/user-actions/userInvitationActions.ts', files: 1 },
  'user-invitation-service': { glob: 'packages/users/src/services/UserInvitationService.ts', files: 1 },
  'user-invitation-gate': { glob: 'packages/users/src/lib/coManagedInvitationCapability.ts', files: 1 },
  jobs: { glob: 'packages/jobs/**/coManaged*', files: 1 },
  subscribers: { glob: 'server/src/lib/eventBus/subscribers/coManaged*', files: 1 },
  'temporal-activities': { glob: 'ee/temporal-workflows/src/activities/coManaged*', files: 0 },
  'temporal-workflows': { glob: 'ee/temporal-workflows/src/workflows/coManaged*', files: 0 },
  'temporal-activities-kebab': { glob: 'ee/temporal-workflows/src/activities/co-managed-provisioning*', files: 1 },
  'independent-upgrade-activity': { glob: 'ee/temporal-workflows/src/activities/co-managed-upgrade-activities.ts', files: 1 },
  'tenant-deletion-cleanup': { glob: 'ee/temporal-workflows/src/activities/co-managed-tenant-deletion-activities.ts', files: 1 },
  'temporal-workflows-kebab': { glob: 'ee/temporal-workflows/src/workflows/co-managed*', files: 2 },
  'ee-server-actions': { glob: 'ee/server/src/lib/actions/coManaged*', files: 6 },
  'shared-services': { glob: 'shared/services/**/coManaged*', files: 0 },
  // +2 (card 23c57327): useSeatTrialOffer.ts (the one trial-offer reader) and CoManagedSeatTrialSection.tsx.
  // -1: CoManagedProjectTaskQueueLink.tsx; its link is now a capability-gated action in Projects.tsx.
  'server-ui': { glob: 'server/src/components/co-managed/**', files: 97 },
  'package-ui': { glob: 'packages/co-managed/src/components/**', files: 0 },
  'tc-ticket-ui': { glob: 'packages/tickets/src/components/ticket/conversations/**', files: 0 },
  'tc-package-actions': { glob: 'packages/conversations/src/**/actions*', files: 0 },
  'tc-ticket-actions': { glob: 'packages/tickets/src/actions/**/conversation*', files: 0 },
  'tc-rest-routes': { glob: 'server/src/app/api/**/tickets/**/conversations/**', files: 3 },
  'tc-rest-controller': { glob: 'server/src/lib/api/controllers/ApiTicketConversationController.ts', files: 1 },
};

/**
 * Seat UI families (S37, plan F090 / T047). Every user-visible seat entry point. `gate` records how the
 * family is held shut while `co-managed-seat` is closed:
 *  - 'hook':  the file itself reads `useCapability('co-managed-seat')` or `useServedCapabilities()`.
 *  - 'mount': presentational; its only mount is a gated file of this registry (a hook file, a slot or the
 *             client-tab seam), so it is not a second place that decides.
 *  - 'slot':  a `registerUiSlot` contribution naming `co-managed-seat`.
 * Later cards (S26, S29, S35, S36) add their own family and count in their own diff; nobody deletes one.
 * Rule C (no raw release-flag read) applies to every file of every family.
 */
export interface SeatUiFamily {
  id: string;
  glob: string;
  gate: 'hook' | 'mount' | 'slot';
}

export const SEAT_UI_FAMILIES: readonly SeatUiFamily[] = [
  // Client record, Co-managed IT tab (S34). The tab reaches the host through the ClientCoManagedSlots seam.
  { id: 'seat-client-integration', glob: 'server/src/components/co-managed/CoManagedClientIntegration.tsx', gate: 'hook' },
  { id: 'seat-shape-chooser', glob: 'server/src/components/co-managed/CoManagedShapeChooser.tsx', gate: 'mount' },
  { id: 'seat-components', glob: 'server/src/components/co-managed/CoManagedSeat*', gate: 'mount' },
  { id: 'seat-arrangement-end', glob: 'server/src/components/co-managed/CoManagedSeatArrangementEnd.tsx', gate: 'hook' },
  // Overview rows (S34).
  { id: 'seat-overview', glob: 'server/src/components/co-managed/CoManagedOverview.tsx', gate: 'hook' },
  { id: 'seat-combined-overview', glob: 'server/src/components/co-managed/CoManagedCombinedOverview.tsx', gate: 'mount' },
  // Ticket screen and list (S19, S24, S25).
  { id: 'seat-ticket-slots', glob: 'packages/tickets/src/config/seatTicketSlots.ts', gate: 'slot' },
  { id: 'seat-ticket-responsibility', glob: 'packages/tickets/src/components/ticket/TicketResponsibilityControl.tsx', gate: 'mount' },
  { id: 'seat-ticket-slot-mount', glob: 'packages/tickets/src/components/ticket/SeatResponsibilitySlot.tsx', gate: 'hook' },
  { id: 'seat-ticket-screen', glob: 'packages/tickets/src/components/ticket/TicketDetails.tsx', gate: 'mount' },
  // The three-audience composer and the Client IT assignee group: both come from useSeatTicket.
  { id: 'seat-ticket-hook', glob: 'packages/tickets/src/hooks/useSeatTicket.ts', gate: 'hook' },
  { id: 'seat-ticket-container', glob: 'packages/tickets/src/components/ticket/TicketDetailsContainer.tsx', gate: 'mount' },
  { id: 'seat-ticket-comment', glob: 'packages/tickets/src/components/ticket/CommentItem.tsx', gate: 'hook' },
  { id: 'seat-ticket-list', glob: 'packages/tickets/src/components/TicketingDashboard.tsx', gate: 'hook' },
  // The client tab seam itself: a typed prop the host renders, contributed only by the gated integration above.
  { id: 'seat-client-seam', glob: 'packages/clients/src/context/ClientCrossFeatureContext.tsx', gate: 'mount' },
];

/** Literal, like EXPECTED_FAMILY_FILE_COUNTS: dropping, swapping or narrowing a seat family fails. */
export const EXPECTED_SEAT_FAMILY_FILE_COUNTS: Readonly<Record<string, { glob: string; files: number }>> = {
  'seat-client-integration': { glob: 'server/src/components/co-managed/CoManagedClientIntegration.tsx', files: 1 },
  'seat-shape-chooser': { glob: 'server/src/components/co-managed/CoManagedShapeChooser.tsx', files: 1 },
  // +1 (card 23c57327): CoManagedSeatTrialSection.tsx, mounted only by the co-managed page under its server-side trial gate.
  'seat-components': { glob: 'server/src/components/co-managed/CoManagedSeat*', files: 9 },
  'seat-arrangement-end': { glob: 'server/src/components/co-managed/CoManagedSeatArrangementEnd.tsx', files: 1 },
  'seat-overview': { glob: 'server/src/components/co-managed/CoManagedOverview.tsx', files: 1 },
  'seat-combined-overview': { glob: 'server/src/components/co-managed/CoManagedCombinedOverview.tsx', files: 1 },
  'seat-ticket-slots': { glob: 'packages/tickets/src/config/seatTicketSlots.ts', files: 1 },
  'seat-ticket-responsibility': { glob: 'packages/tickets/src/components/ticket/TicketResponsibilityControl.tsx', files: 1 },
  'seat-ticket-slot-mount': { glob: 'packages/tickets/src/components/ticket/SeatResponsibilitySlot.tsx', files: 1 },
  'seat-ticket-screen': { glob: 'packages/tickets/src/components/ticket/TicketDetails.tsx', files: 1 },
  'seat-ticket-hook': { glob: 'packages/tickets/src/hooks/useSeatTicket.ts', files: 1 },
  'seat-ticket-container': { glob: 'packages/tickets/src/components/ticket/TicketDetailsContainer.tsx', files: 1 },
  'seat-ticket-comment': { glob: 'packages/tickets/src/components/ticket/CommentItem.tsx', files: 1 },
  'seat-ticket-list': { glob: 'packages/tickets/src/components/TicketingDashboard.tsx', files: 1 },
  'seat-client-seam': { glob: 'packages/clients/src/context/ClientCrossFeatureContext.tsx', files: 1 },
};

const SEAT_FAMILY_RES = SEAT_UI_FAMILIES.map((f) => [f, globToRegExp(f.glob)] as const);
export const isSeatUiPath = (path: string): boolean => SEAT_FAMILY_RES.some(([, re]) => re.test(path));

const SEAT_GATE_READ = /useCapability\(\s*'co-managed-seat'\s*\)|useServedCapabilities\(\s*\)/;

/** Every 'hook' family file reads the seat capability (or the served set); every 'slot' file registers it. */
export function seatGateRule(families: readonly SeatUiFamily[], files: SourceFile[]): string[] {
  const out: string[] = [];
  for (const fam of families) {
    const re = globToRegExp(fam.glob);
    for (const f of files.filter((x) => re.test(x.path))) {
      if (fam.gate === 'hook' && !SEAT_GATE_READ.test(f.source)) {
        out.push(`capabilityEntryPoints: seat UI file ${f.path} (${fam.id}) never reads useCapability('co-managed-seat') or useServedCapabilities()`);
      }
      if (fam.gate === 'slot' && !/capability:\s*'co-managed-seat'/.test(f.source)) {
        out.push(`capabilityEntryPoints: seat slot file ${f.path} (${fam.id}) does not contribute capability 'co-managed-seat'`);
      }
    }
  }
  return out;
}

/** The six adapters (plus the three Next-free guard names they export). */
export const ADAPTER_EXPORTS = new Set([
  // Customer upgrade guard includes completed former customers; its authenticated action is the page adapter.
  'requireCoManagedUpgradeAccess',
  'requireCoManagedUpgradeCustomer',
  'getCoManagedUpgradeAccessAction',
  'requireCapabilityForAction', // 1 server action
  'requireCapabilityEitherMode', // 1 server action, two-sided (admits else serves)
  'capabilityRouteGuard', //       2 REST
  'requireCapabilityForPage', //   3 RSC
  'withCapabilityJob', //          4 job
  'isCapabilityServed', //         5 subscriber
  'filterCapabilityServed', //     5 subscriber (batch)
  'activityServesCapability', //   6 Temporal
  // 7 purchase surface (L8a): a purchase creates the FIRST entitlement, so `admits` (which needs one)
  // would make it unreachable. The surface is price AND kill switch; it grants nothing.
  'isCoManagedPurchaseSurfaceOpen',
  // 8 first-purchase discovery: the commercial decision for an actor with no entitlement yet. It opens with
  // the purchase surface (7) and then account permissions and the hosted-Pro tenant row; it grants only the
  // pool view and never co-managed operational access.
  'resolveCoManagedPurchaseDiscovery',
  // Trial discovery checks intake for new trials and client scope for existing-trial recovery.
  'canDiscoverSeatTrial',
  // The ticket-conversations guard (start or serve), from @alga-psa/conversations/server.
  'isTicketConversationsOpen',
  'withTicketConversationCapability',
  'requireTicketConversations',
]);

/** Guards that name no capability argument because they gate exactly one. */
export const FIXED_CAPABILITY_ADAPTERS = new Map<string, CapabilityKey>([
  ['isTicketConversationsOpen', 'ticket-conversations'],
  ['withTicketConversationCapability', 'ticket-conversations'],
  ['requireTicketConversations', 'ticket-conversations'],
]);

/** Adapters whose first argument is the capability key; Rule A requires it to be the family's own capability. */
export const CAPABILITY_ARG_ADAPTERS = new Set([
  'requireCapabilityForAction',
  'requireCapabilityEitherMode',
  'capabilityRouteGuard',
  'requireCapabilityForPage',
  'withCapabilityJob',
  'isCapabilityServed',
  'filterCapabilityServed',
  'activityServesCapability',
]);

const DB_TOUCHING = new Set(['createTenantKnex', 'tenantDb', 'runWithTenant', 'knex']);

/** file -> reason; reviewed in the diff. Applies to Rules B and C. Intentionally empty. */
export const ALLOWLIST: Record<string, string> = {};

/** Worker entries for Rule D. */
export const WORKER_ENTRY_GLOBS = ['services/*/src/index.ts', 'ee/temporal-workflows/src/worker.ts'] as const;
export const CAPABILITY_PURE_ENTRIES = [
  'packages/core/src/lib/capability.ts',
  'packages/jobs/src/lib/jobs/capabilityJob.ts',
] as const;

/**
 * Next/posthog specifiers that the Temporal worker's (much larger) build graph
 * already reached before this card, via packages the worker bundles. Rule D
 * pins the set: a NEW forbidden specifier, or the capability graph gaining
 * one, fails; a stale entry fails too.
 */
export const TEMPORAL_PREEXISTING_FORBIDDEN: Record<string, string> = {
  'next/headers.js': 'ui/lib/i18n/serverOnly',
  'next/headers': 'auth/getSession',
  'next/navigation': 'ui/context/UnsavedChangesContext',
  'next/link': 'ui/components/extensions/DynamicNavigationSlot',
  'next/image': 'auth/components/MspSignIn',
  'next/server': 'auth/lib/apiAuth',
};

// ---------------------------------------------------------------------------
// Glob + file model
// ---------------------------------------------------------------------------

export interface SourceFile {
  path: string; // repo-relative, posix
  source: string;
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?'; // `**/` = zero or more directories
        } else re += '.*';
      } else re += '[^/]*';
    } else if ('\\^$+?.()|{}[]'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

const FAMILY_RES = ENTRY_POINT_FAMILIES.map((f) => [f, globToRegExp(f.glob)] as const);

export const entryPointFamily = (path: string): EntryPointFamily | null =>
  FAMILY_RES.find(([, re]) => re.test(path))?.[0] ?? null;

export const matchesEntryPointGlob = (path: string): string | null => entryPointFamily(path)?.glob ?? null;

const isTestPath = (p: string) => /\.(test|spec)\.[tj]sx?$|(^|\/)__tests__\/|(^|\/)test\//.test(p) || p.startsWith('docs/');
const isSourcePath = (p: string) => /\.(ts|tsx|mjs|cjs|js)$/.test(p) && !p.endsWith('.d.ts');

/**
 * Under `app/` only the route modules are entry points (helpers beside a page
 * are not); everywhere else every glob match is one.
 */
export function isEntryPoint(path: string): boolean {
  if (!isSourcePath(path) || isTestPath(path)) return false;
  const family = entryPointFamily(path);
  if (!family || !family.ruleA) return false;
  if (path.startsWith('server/src/app/')) return /(^|\/)(page\.tsx?|route\.ts|layout\.tsx?)$/.test(path);
  return true;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.git', 'coverage', 'out', 'build']);

function walk(dir: string, acc: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue; // broken symlink
    }
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
}

export function scanRepo(): SourceFile[] {
  const abs: string[] = [];
  for (const r of SCAN_ROOTS) walk(join(REPO, r), abs);
  return abs
    .map((f) => relative(REPO, f).split('\\').join('/'))
    .filter((p) => isSourcePath(p) && !isTestPath(p))
    .map((p) => ({ path: p, source: readFileSync(join(REPO, p), 'utf8') }));
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const parse = (f: SourceFile) =>
  ts.createSourceFile(f.path, f.source, ts.ScriptTarget.Latest, true, f.path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const lineOf = (sf: ts.SourceFile, n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
const calleeName = (c: ts.CallExpression): string | null =>
  ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : null;

/** Rule A: adapter call present, and for action/page/route files before the first DB-touching await. */
export function ruleA(files: SourceFile[]): string[] {
  const out: string[] = [];
  for (const f of files.filter((x) => isEntryPoint(x.path))) {
    const sf = parse(f);
    const family = entryPointFamily(f.path)!;
    const capability = family.capability;
    const isConversationController = family.id === 'tc-rest-controller';
    let adapterPos = Infinity;
    let dbAwaitPos = Infinity;
    let wrongCapability: string | null = null;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && ADAPTER_EXPORTS.has(name)) {
          const first = n.arguments[0];
          const gated = FIXED_CAPABILITY_ADAPTERS.get(name)
            ?? (CAPABILITY_ARG_ADAPTERS.has(name) && first && ts.isStringLiteralLike(first) ? first.text : capability);
          if (gated !== capability) {
            // Gated on another capability's key: that does not gate this surface.
            wrongCapability ??= gated;
          } else {
            adapterPos = Math.min(adapterPos, n.getStart(sf));
          }
        }
      }
      if (ts.isAwaitExpression(n)) {
        let touches = false;
        const inner = (c: ts.Node) => {
          if (ts.isIdentifier(c) && (DB_TOUCHING.has(c.text) || (isConversationController && c.text === 'getConnection'))) touches = true;
          ts.forEachChild(c, inner);
        };
        inner(n.expression);
        if (touches) dbAwaitPos = Math.min(dbAwaitPos, n.getStart(sf));
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const where = matchesEntryPointGlob(f.path);
    if (adapterPos === Infinity) {
      out.push(
        wrongCapability
          ? `capabilityEntryPoints: ${f.path} (glob ${where}) never calls a capability adapter for '${capability}' (it gates on '${wrongCapability}')`
          : `capabilityEntryPoints: ${f.path} (glob ${where}) never calls a capability adapter for '${capability}'`,
      );
      continue;
    }
    const orderSensitive = isConversationController || /(^|\/)(page\.tsx?|route\.ts)$|\/actions?[^/]*\.tsx?$|\/lib\/actions\//.test(f.path);
    if (orderSensitive && dbAwaitPos < adapterPos) {
      out.push(`capabilityEntryPoints: ${f.path} awaits database work before calling its '${capability}' capability adapter`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rule A2: the tenant handed to a Next-bound adapter comes from the session
// ---------------------------------------------------------------------------

/** Tenant argument positions for adapters that must use authenticated session provenance. */
export const SESSION_TENANT_ADAPTERS = new Map([
  ['requireCoManagedUpgradeAccess', 0],
  ['requireCoManagedUpgradeCustomer', 0],
  ['requireCapabilityForAction', 1],
  ['requireCapabilityEitherMode', 1],
  ['capabilityRouteGuard', 1],
  ['requireCapabilityForPage', 1],
  ['canDiscoverSeatTrial', 1],
  ['requireTicketConversations', 0],
]);
/** Calls whose result carries the session tenant at `.tenant` (user) or `.user.tenant` (session). */
const SESSION_OBJECT_SOURCES = new Set(['getSession', 'auth', 'getServerSession', 'getCurrentUser', 'getCurrentUserWithRevocationCheck']);
/** Zero-argument calls that return the session tenant itself. */
const SESSION_TENANT_HELPERS = new Set(['getCurrentTenant', 'getTenantForCurrentRequest']);

type Binding =
  | { kind: 'param'; fn: ts.SignatureDeclaration; index: number; path: string[] }
  | { kind: 'var'; init: ts.Expression; path: string[] };

function bindingPathTo(name: ts.BindingName, target: string, prefix: string[] = []): string[] | null {
  if (ts.isIdentifier(name)) return name.text === target ? prefix : null;
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    const key =
      ts.isObjectBindingPattern(name)
        ? el.propertyName
          ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
            ? el.propertyName.text
            : null
          : ts.isIdentifier(el.name)
            ? el.name.text
            : null
        : null; // array patterns never carry `.tenant`
    if (key === null) {
      if (bindingPathTo(el.name, target, [...prefix, '?']) !== null) return [...prefix, '?'];
      continue;
    }
    const found = bindingPathTo(el.name, target, [...prefix, key]);
    if (found) return found;
  }
  return null;
}

function resolveBinding(name: string, from: ts.Node): Binding | null {
  for (let n: ts.Node | undefined = from.parent; n; n = n.parent) {
    if (ts.isFunctionLike(n)) {
      const params = (n as ts.SignatureDeclaration).parameters;
      for (let i = 0; i < params.length; i++) {
        const path = bindingPathTo(params[i].name, name);
        if (path) return { kind: 'param', fn: n as ts.SignatureDeclaration, index: i, path };
      }
    }
    const statements = ts.isBlock(n) || ts.isSourceFile(n) ? n.statements : null;
    if (!statements) continue;
    for (const st of statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        const path = bindingPathTo(d.name, name);
        if (path && d.initializer) return { kind: 'var', init: d.initializer, path };
      }
    }
  }
  return null;
}

const unwrap = (e: ts.Expression): ts.Expression => {
  for (;;) {
    if (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
    else return e;
  }
};

const isWithAuthCallback = (fn: ts.SignatureDeclaration): boolean =>
  !!fn.parent && ts.isCallExpression(fn.parent) && fn.parent.arguments[0] === fn && calleeName(fn.parent) === 'withAuth';

/** Does `expr` (read at property `path`) evaluate to the authenticated session's tenant? */
export function isSessionTenant(expr: ts.Expression, path: string[] = [], depth = 0): boolean {
  if (depth > 20) return false;
  const e = unwrap(expr);
  if (ts.isPropertyAccessExpression(e)) return isSessionTenant(e.expression, [e.name.text, ...path], depth + 1);
  if (ts.isIdentifier(e)) {
    const b = resolveBinding(e.text, e);
    if (!b) return false;
    const full = [...b.path, ...path];
    if (b.kind === 'param') {
      // withAuth(async (user, ctx, ...args) => ...): user.tenant and ctx.tenant are the session tenant;
      // every later parameter is caller-supplied.
      return isWithAuthCallback(b.fn) && b.index <= 1 && full.length === 1 && full[0] === 'tenant';
    }
    return isSessionTenant(b.init, full, depth + 1);
  }
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    if (name && SESSION_TENANT_HELPERS.has(name)) return e.arguments.length === 0 && path.length === 0;
    if (name && SESSION_OBJECT_SOURCES.has(name)) {
      const p = path.join('.');
      return e.arguments.length === 0 && (p === 'tenant' || p === 'user.tenant');
    }
  }
  return false;
}

/** Rule A2: adapters 1-3 in capability entry points take the tenant from the session, never from input. */
export function ruleA2(files: SourceFile[]): string[] {
  const out: string[] = [];
  for (const f of files.filter((x) => isEntryPoint(x.path))) {
    const sf = parse(f);
    const capability = entryPointFamily(f.path)!.capability;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && SESSION_TENANT_ADAPTERS.has(name)) {
          const tenant = n.arguments[SESSION_TENANT_ADAPTERS.get(name)!];
          if (!tenant || !isSessionTenant(tenant)) {
            out.push(
              `capabilityEntryPoints: ${name} at ${f.path}:${lineOf(sf, n)} takes a tenant that does not come from the authenticated session in a '${capability}' entry point (${tenant ? tenant.getText(sf) : 'missing'})`,
            );
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** The release flags co-managed and ticket-conversations used to sit behind. Both are retired. */
export const RETIRED_FLAG_KEYS: readonly string[] = ['release-v1-6-feature', 'release-v2-0-feature'];

/** Rule B: a retired flag key, anywhere in scanned source. */
export function ruleB(files: SourceFile[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f.path in ALLOWLIST || !RETIRED_FLAG_KEYS.some((key) => f.source.includes(key))) continue;
    const sf = parse(f);
    const visit = (n: ts.Node) => {
      if (ts.isStringLiteralLike(n) && RETIRED_FLAG_KEYS.includes(n.text)) {
        out.push(
          `capabilityEntryPoints: '${n.text}' is retired for co-managed gating — use useCapability('co-managed') or the server adapter (${f.path}:${lineOf(sf, n)})`,
        );
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/**
 * Keys a capability UI must not read raw: the retired ones, plus every flag a gate currently rolls
 * out behind. The live ones stay out of RETIRED_FLAG_KEYS because Rule B would then reject
 * `useCapability('ticket-conversations')`, where the flag and the capability share a name.
 */
export const RAW_READ_FLAG_KEYS: readonly string[] = [
  ...RETIRED_FLAG_KEYS,
  ...CAPABILITY_KEYS.map(capabilityFeatureFlag).filter((flag): flag is string => flag !== undefined),
];

/** A raw `useFeatureFlag` read of a gated release key or of a `capability:` bootstrap key. */
export const RAW_GATE_FLAG_READ = new RegExp(`useFeatureFlag\\(\\s*['"](?:${[...RAW_READ_FLAG_KEYS, 'capability:'].join('|')})`);

/** Rule C: raw flag reads inside any capability's entry points (or the given scope). */
export function ruleC(files: SourceFile[], inScope: (path: string) => boolean = (p) => matchesEntryPointGlob(p) !== null): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f.path in ALLOWLIST || !inScope(f.path) || !isSourcePath(f.path) || isTestPath(f.path)) continue;
    const sf = parse(f);
    // Seat UI files sit outside the entry-point families; they answer to the seat capability.
    const capability: CapabilityKey = entryPointFamily(f.path)?.capability ?? (isSeatUiPath(f.path) ? 'co-managed-seat' : 'co-managed');
    const why =
      capability === 'co-managed' || capability === 'co-managed-seat'
        ? `a release flag alone never changes ${capability} behaviour`
        : `the raw release flag is not the ${capability} gate`;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && calleeName(n) === 'useFeatureFlag') {
        const a = n.arguments[0];
        if (a && ts.isStringLiteralLike(a) && (RAW_READ_FLAG_KEYS.includes(a.text) || a.text.startsWith('capability:'))) {
          out.push(
            `capabilityEntryPoints: raw useFeatureFlag('${a.text}') at ${f.path}:${lineOf(sf, n)} — ${capability} UI must read useCapability('${capability}'); ${why}`,
          );
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Additional rule: serves / servesBatch / filterServed never reference the flag evaluator. */
export function identifiersInFunctions(source: string, names: string[]): Record<string, string[]> {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found: Record<string, string[]> = {};
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name && names.includes(n.name.text) && n.body) {
      const ids: string[] = [];
      const inner = (c: ts.Node) => {
        if (ts.isIdentifier(c)) ids.push(c.text);
        ts.forEachChild(c, inner);
      };
      inner(n.body);
      found[n.name.text] = ids;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}
export function ruleServesHasNoFlag(source: string): string[] {
  const ids = identifiersInFunctions(source, ['serves', 'servesBatch', 'filterServed']);
  const out = Object.keys(ids).length === 3 ? [] : ['serves/servesBatch/filterServed not all found'];
  for (const [fn, names] of Object.entries(ids)) {
    for (const bad of ['isFeatureFlagEnabled', 'computeAdmits', 'admits']) {
      if (names.includes(bad)) out.push(`capabilityEntryPoints: ${fn} references ${bad}; serves must never evaluate the release flag`);
    }
  }
  return out;
}

/**
 * Rule E: the gate's test-only hatches (`resetCapabilityRegistry`,
 * `clearCapabilityCache`) are unreachable from production code. They live in
 * `packages/core/src/capability/testing.ts`, which is not a package export and
 * which no production file may import (by subpath or relative path).
 */
export function ruleE(files: SourceFile[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f.path === 'packages/core/src/capability/testing.ts' || !f.source.includes('capability/testing')) continue;
    const sf = parse(f);
    const visit = (n: ts.Node) => {
      const spec =
        (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)
          ? n.moduleSpecifier.text
          : ts.isCallExpression(n) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) &&
              (n.expression.kind === ts.SyntaxKind.ImportKeyword || calleeName(n) === 'require')
            ? (n.arguments[0] as ts.StringLiteralLike).text
            : null;
      if (spec && /(^|\/)capability\/testing(\.[jt]s)?$/.test(spec)) {
        out.push(`capabilityEntryPoints: production file ${f.path}:${lineOf(sf, n)} imports the capability test hatch '${spec}'`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Rule D: posthog-js/react and next/* unreachable from the capability graph and worker entries. */
export function ruleD(
  workerEntries: string[],
  readSource?: (file: string) => string | undefined,
  pureEntries: readonly string[] = CAPABILITY_PURE_ENTRIES,
): string[] {
  const out: string[] = [];
  for (const e of pureEntries) {
    const c = closure(e, readSource);
    for (const s of c.bare) if (isForbiddenForWorkers(s)) out.push(`capabilityEntryPoints: ${s} reachable from ${e}`);
    for (const f of c.files) if (/capability\/server\.ts$/.test(f) || /useCapability|bootstrapContext/.test(f)) out.push(`capabilityEntryPoints: ${e} reaches Next/React-bound ${relative(REPO, f)}`);
  }
  for (const e of workerEntries) {
    const c = closure(e, readSource);
    const isTemporal = e.startsWith('ee/temporal-workflows/');
    for (const s of c.bare) {
      if (!isForbiddenForWorkers(s)) continue;
      if (isTemporal && s in TEMPORAL_PREEXISTING_FORBIDDEN) continue;
      out.push(`capabilityEntryPoints: ${s} reachable from worker entry ${e}`);
    }
    for (const f of c.files) {
      if (/capability\/server\.ts$/.test(f)) out.push(`capabilityEntryPoints: worker entry ${e} reaches @alga-psa/core/capability/server`);
    }
  }
  return out;
}

/** Registry sanity: the registry must equal the literal expectation, family by family. */
export function registrySanity(
  families: readonly { id: string; glob: string }[],
  files: SourceFile[],
  expectedCounts: Readonly<Record<string, { glob: string; files: number }>> = EXPECTED_FAMILY_FILE_COUNTS,
): string[] {
  const out: string[] = [];
  const expectedIds = Object.keys(expectedCounts).sort();
  const actualIds = families.map((f) => f.id).sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
    out.push(`capabilityEntryPoints: registry families [${actualIds.join(', ')}] != expected [${expectedIds.join(', ')}]`);
  }
  for (const fam of families) {
    const expected = expectedCounts[fam.id];
    if (!expected) continue;
    if (fam.glob !== expected.glob) out.push(`capabilityEntryPoints: family ${fam.id} glob ${fam.glob} != expected ${expected.glob}`);
    let re: RegExp;
    try {
      re = globToRegExp(fam.glob);
    } catch {
      out.push(`capabilityEntryPoints: family ${fam.id} glob ${fam.glob} is malformed`);
      continue;
    }
    const matched = files.filter((f) => re.test(f.path)).length;
    if (matched !== expected.files) {
      out.push(`capabilityEntryPoints: family ${fam.id} matches ${matched} production files, expected ${expected.files}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const repoFiles = scanRepo();
/**
 * Walking the worker and capability import graphs parses ~1,100 repo files; that is not a per-unit workload. The
 * cold walk timed out at 120 s on a unit shard sharing four forks with v8 coverage (run 41148754710, shard 1), and
 * even the warm retry took 39 s, so the walk reads nothing from disk that scanRepo already holds and the ceiling
 * sits well above the slowest measured run.
 */
const IMPORT_GRAPH_WALK_TIMEOUT_MS = 300_000;
const scannedSource = new Map(repoFiles.map((f) => [join(REPO, f.path), f.source]));
const readScannedSource = (file: string) => scannedSource.get(file);
const workerEntries = repoFiles
  .map((f) => f.path)
  .filter((p) => WORKER_ENTRY_GLOBS.some((g) => globToRegExp(g).test(p)));

describe('capability gate coverage (AST) — branch is green', () => {
  it('scans a plausible number of production files', () => {
    expect(repoFiles.length).toBeGreaterThan(500);
  });

  it('Rule A: every capability entry point calls its own capability adapter before DB work', () => {
    expect(ruleA(repoFiles)).toEqual([]);
  });

  it('Rule A2: Next-bound adapters take the tenant from the authenticated session', () => {
    expect(ruleA2(repoFiles)).toEqual([]);
  });

  it('Rule B: the retired release flags are referenced nowhere', () => {
    expect(ruleB(repoFiles)).toEqual([]);
  });

  it('Rule C: no raw release flag reads inside capability entry points', () => {
    expect(ruleC(repoFiles)).toEqual([]);
  });

  it('serves / servesBatch / filterServed never reference the flag evaluator', () => {
    const src = readFileSync(join(REPO, 'packages/core/src/lib/capability.ts'), 'utf8');
    expect(ruleServesHasNoFlag(src)).toEqual([]);
  });

  it('Rule D: next/* and posthog-js/react are unreachable from the capability graph and worker entries', () => {
    for (const e of ['ee/temporal-workflows/src/worker.ts', 'services/email-service/src/index.ts', 'services/workflow-worker/src/index.ts']) {
      expect(workerEntries).toContain(e);
    }
    expect(ruleD(workerEntries, readScannedSource)).toEqual([]);
  }, IMPORT_GRAPH_WALK_TIMEOUT_MS);

  it('Rule E: no production file imports the capability test hatch; the pure entry exports none', () => {
    expect(ruleE(repoFiles)).toEqual([]);
    const pure = readFileSync(join(REPO, 'packages/core/src/lib/capability.ts'), 'utf8');
    expect(pure).not.toMatch(/export function (resetCapabilityRegistry|clearCapabilityCache)\b/);
    const pkg = JSON.parse(readFileSync(join(REPO, 'packages/core/package.json'), 'utf8'));
    expect(Object.keys(pkg.exports)).not.toContain('./capability/testing');
  });

  it('Rule D baseline for the Temporal worker has no stale entries', () => {
    const reached = new Set([...closure('ee/temporal-workflows/src/worker.ts', readScannedSource).bare].filter(isForbiddenForWorkers));
    for (const spec of Object.keys(TEMPORAL_PREEXISTING_FORBIDDEN)) expect(reached.has(spec), spec).toBe(true);
  }, IMPORT_GRAPH_WALK_TIMEOUT_MS);

  it('registry sanity: exactly the expected families, globs and per-family file counts', () => {
    expect(registrySanity(ENTRY_POINT_FAMILIES, repoFiles)).toEqual([]);
  });

  it('allowlist has no stale entries', () => {
    const paths = new Set(repoFiles.map((f) => f.path));
    for (const f of Object.keys(ALLOWLIST)) {
      expect(paths.has(f), `${f} no longer exists`).toBe(true);
      const src = repoFiles.find((x) => x.path === f)!.source;
      expect(RETIRED_FLAG_KEYS.some((key) => src.includes(key)) || matchesEntryPointGlob(f) !== null, `${f} no longer needs its allowlist entry`).toBe(true);
    }
  });
});

describe('glob matching', () => {
  it.each([
    // Glob sample only: this page does not exist yet (it ships in L9), but the glob must already cover it.
    ['server/src/app/msp/co-managed/providers/page.tsx', true],
    ['server/src/app/msp/co-managed/page.tsx', true],
    ['server/src/app/msp/tickets/page.tsx', false],
    ['server/src/app/api/v1/co-management/providers/route.ts', true],
    ['server/src/app/api/co-management/route.ts', true],
    ['server/src/lib/actions/coManagedActions.ts', true],
    ['server/src/lib/actions/ticketActions.ts', false],
    ['packages/co-managed/src/lib/actions.ts', true],
    ['packages/co-managed/src/a/b/actionsFoo.ts', true],
    ['packages/jobs/src/lib/jobs/handlers/coManagedSync.ts', true],
    ['server/src/lib/eventBus/subscribers/coManagedSubscriber.ts', true],
    ['ee/temporal-workflows/src/activities/coManagedActivities.ts', true],
    ['ee/temporal-workflows/src/workflows/coManagedWorkflow.ts', true],
    ['shared/services/x/y/coManagedService.ts', true],
    ['server/src/components/co-managed/CoManagedFeatureBoundary.tsx', true],
    ['server/src/components/co-managed/nested/Panel.tsx', true],
    ['packages/co-managed/src/components/Workspace.tsx', true],
    ['server/src/components/tickets/TicketDetails.tsx', false],
  ])('%s -> %s', (path, expected) => {
    expect(matchesEntryPointGlob(path) !== null).toBe(expected);
  });
});

describe('negative fixtures: each rule bites, through the real glob and rule functions', () => {
  const ACTION = 'server/src/lib/actions/coManagedFixtureActions.ts';
  const file = (path: string, source: string): SourceFile => ({ path, source });

  it('Rule A fails on a stub co-managed action that does DB work with no adapter', () => {
    const f = file(
      ACTION,
      `export async function listProviders() {
         const { knex } = await createTenantKnex();
         return knex('co_management_providers').select('*');
       }`,
    );
    const v = ruleA([f]);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('never calls a capability adapter');
  });

  it('Rule A fails when the adapter is called AFTER the DB await', () => {
    const f = file(
      ACTION,
      `export async function listProviders(tenant: string) {
         const { knex } = await createTenantKnex();
         await requireCapabilityForAction('co-managed', tenant);
         return knex('co_management_providers').select('*');
       }`,
    );
    const v = ruleA([f]);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("before calling its 'co-managed' capability adapter");
  });

  it('Rule A passes when the adapter comes first', () => {
    const f = file(
      ACTION,
      `export async function listProviders(tenant: string) {
         await requireCapabilityForAction('co-managed', tenant);
         const { knex } = await createTenantKnex();
         return knex('co_management_providers').select('*');
       }`,
    );
    expect(ruleA([f])).toEqual([]);
  });

  it('Rule A covers pages, routes, jobs and activities (adapter forms and non-entry helpers)', () => {
    expect(ruleA([file('server/src/app/msp/co-managed/page.tsx', `export default async function P(){ return null; }`)])).toHaveLength(1);
    expect(ruleA([file('server/src/app/msp/co-managed/helper.ts', `export const x = 1;`)])).toEqual([]);
    expect(ruleA([file('server/src/app/api/v1/co-management/x/route.ts', `export async function GET(){ const g = await capabilityRouteGuard('co-managed','t'); return g; }`)])).toEqual([]);
    expect(ruleA([file('packages/jobs/src/lib/jobs/handlers/coManagedSync.ts', `export const h = withCapabilityJob('co-managed', async () => { await knex('x'); });`)])).toEqual([]);
    expect(ruleA([file('ee/temporal-workflows/src/activities/coManagedA.ts', `export async function a(){ return knex('x'); }`)])).toHaveLength(1);
  });

  describe('Rule A2: the tenant argument', () => {
    const ok = (src: string, path = ACTION) => expect(ruleA2([file(path, src)])).toEqual([]);
    const bad = (src: string, path = ACTION) => expect(ruleA2([file(path, src)])).toHaveLength(1);

    it('accepts the withAuth context and user', () => {
      ok(`export const a = withAuth(async (user, { tenant }, id: string) => { await requireCapabilityForAction('co-managed', tenant); });`);
      ok(`export const a = withAuth(async (user, ctx) => { await requireCapabilityForAction('co-managed', ctx.tenant); });`);
      ok(`export const a = withAuth(async (user, ctx) => { const t = ctx.tenant; await requireCapabilityForAction('co-managed', t); });`);
      ok(`export const a = withAuth(async (user) => { await requireCapabilityForAction('co-managed', user.tenant, 'serves'); });`);
      ok(`export const a = withAuth(async (user, { tenant }) => { await requireCapabilityEitherMode('co-managed', tenant); });`);
    });

    it('accepts session-derived tenants in pages and routes', () => {
      ok(`export default async function P() { const session = await getSession(); await requireCapabilityForPage('co-managed', session!.user.tenant); }`, 'server/src/app/msp/co-managed/page.tsx');
      ok(`export default async function P() { const tenant = await getCurrentTenant(); await requireCapabilityForPage('co-managed', tenant); }`, 'server/src/app/msp/co-managed/page.tsx');
      ok(`export async function GET() { const user = await getCurrentUser(); return capabilityRouteGuard('co-managed', user!.tenant); }`, 'server/src/app/api/v1/co-management/x/route.ts');
      ok(`export async function GET() { const { user } = (await getSession())!; return capabilityRouteGuard('co-managed', user.tenant); }`, 'server/src/app/api/v1/co-management/x/route.ts');
    });

    it('rejects a tenant from the request body, query, route params or an action argument', () => {
      bad(`export async function POST(req: Request) { const body = await req.json(); return capabilityRouteGuard('co-managed', body.tenantId); }`, 'server/src/app/api/v1/co-management/x/route.ts');
      bad(`export async function GET(req: NextRequest) { return capabilityRouteGuard('co-managed', req.nextUrl.searchParams.get('tenant')!); }`, 'server/src/app/api/v1/co-management/x/route.ts');
      bad(`export default async function P({ params }) { await requireCapabilityForPage('co-managed', params.tenant); }`, 'server/src/app/msp/co-managed/page.tsx');
      bad(`export const a = withAuth(async (user, ctx, input: { tenant: string }) => { await requireCapabilityForAction('co-managed', input.tenant); });`);
      bad(`export const a = withAuth(async (user, ctx, tenant: string) => { await requireCapabilityForAction('co-managed', tenant); });`);
      bad(`export const a = withAuth(async (user, ctx, input: { tenant: string }) => { await requireCapabilityEitherMode('co-managed', input.tenant); });`);
      bad(`export async function a(tenantId: string) { await requireCapabilityForAction('co-managed', tenantId); }`);
      bad(`export async function a() { await requireCapabilityForAction('co-managed', 'tenant-1'); }`);
      bad(`export async function a() { const t = await getTenantForCurrentRequest(body.tenant); await requireCapabilityForAction('co-managed', t); }`);
      bad(`export const a = withAuth(async (user, ctx) => { await requireCapabilityForAction('co-managed', ctx.other); });`);
    });

    it('does not apply to worker adapters, whose tenant comes from the job, event or activity input', () => {
      ok(`export async function a(input: { tenantId: string }) { return activityServesCapability('co-managed', input.tenantId); }`, 'ee/temporal-workflows/src/activities/coManagedA.ts');
    });
  });

  it.each(['release-v1-6-feature', 'release-v2-0-feature'])('Rule B fails on any %s reference, with the plan message', (key) => {
    const v = ruleB([file('packages/anything/src/Foo.tsx', `const x = useFeatureFlag('${key}');`)]);
    expect(v).toEqual([
      `capabilityEntryPoints: '${key}' is retired for co-managed gating — use useCapability('co-managed') or the server adapter (packages/anything/src/Foo.tsx:1)`,
    ]);
  });

  it('Rule B gives the gate registry no exemption', () => {
    const seed = `const SEEDS = { 'ticket-conversations': { featureFlag: 'release-v2-0-feature' } };`;
    expect(ruleB([file('packages/core/src/lib/capability.ts', seed)])).toHaveLength(1);
  });

  it("Rule C fails on a raw useFeatureFlag('release-v2-0-feature') in a co-managed entry point", () => {
    const f = file(
      'server/src/app/msp/co-managed/page.tsx',
      `export default function P() {\n  const { enabled } = useFeatureFlag('release-v2-0-feature');\n  return null;\n}`,
    );
    const v = ruleC([f]);
    expect(v).toHaveLength(1);
    expect(v[0]).toBe(
      "capabilityEntryPoints: raw useFeatureFlag('release-v2-0-feature') at server/src/app/msp/co-managed/page.tsx:2 — co-managed UI must read useCapability('co-managed'); a release flag alone never changes co-managed behaviour",
    );
  });

  it("Rule C fails on useFeatureFlag('capability:*') and ignores the same call outside entry points", () => {
    expect(ruleC([file(ACTION, `useFeatureFlag('capability:co-managed');`)])).toHaveLength(1);
    expect(ruleC([file('packages/projects/src/components/ProjectTemplates.tsx', `useFeatureFlag('release-v2-0-feature');`)])).toEqual([]);
  });

  it('Rule C catches DO-NOT-PORT 24 at its own path: a raw-flag CoManagedFeatureBoundary', () => {
    const boundary = file(
      'server/src/components/co-managed/CoManagedFeatureBoundary.tsx',
      `export function CoManagedFeatureBoundary({ children }) {\n  const { enabled } = useFeatureFlag('release-v2-0-feature');\n  return enabled ? children : null;\n}`,
    );
    expect(ruleC([boundary])).toHaveLength(1);
    expect(ruleC([file('packages/co-managed/src/components/Tab.tsx', `useFeatureFlag('capability:co-managed');`)])).toHaveLength(1);
    // UI component trees are gated at their mount; a child without an adapter is not a Rule A failure.
    expect(ruleA([file('server/src/components/co-managed/Panel.tsx', `export const Panel = () => null;`)])).toEqual([]);
  });

  describe('ticket-conversations families', () => {
    const TC_ACTION = 'packages/tickets/src/actions/conversationActions.ts';

    it("Rule C fails on a raw useFeatureFlag('ticket-conversations') in the conversations UI", () => {
      const source = `export function Foo() {\n  const { enabled } = useFeatureFlag('ticket-conversations');\n  return enabled ? null : null;\n}`;
      expect(ruleC([file('packages/tickets/src/components/ticket/conversations/Foo.tsx', source)])).toEqual([
        "capabilityEntryPoints: raw useFeatureFlag('ticket-conversations') at packages/tickets/src/components/ticket/conversations/Foo.tsx:2 — ticket-conversations UI must read useCapability('ticket-conversations'); the raw release flag is not the ticket-conversations gate",
      ]);
      expect(source).toMatch(RAW_GATE_FLAG_READ);
    });

    it("Rules B and C accept useCapability('ticket-conversations') in the conversations UI", () => {
      const f = file(
        'packages/tickets/src/components/ticket/conversations/Foo.tsx',
        `export function Foo() {\n  const { enabled } = useCapability('ticket-conversations');\n  return enabled ? null : null;\n}`,
      );
      expect(ruleB([f])).toEqual([]);
      expect(ruleC([f])).toEqual([]);
      expect(f.source).not.toMatch(RAW_GATE_FLAG_READ);
    });

    it('Rule A fails on a stub conversation action that does DB work with no adapter', () => {
      const v = ruleA([
        file(
          TC_ACTION,
          `export async function listConversations() {\n  const { knex } = await createTenantKnex();\n  return knex('conversations').select('*');\n}`,
        ),
      ]);
      expect(v).toEqual([
        `capabilityEntryPoints: ${TC_ACTION} (glob packages/tickets/src/actions/**/conversation*) never calls a capability adapter for 'ticket-conversations'`,
      ]);
    });

    it("Rule A fails on a conversation action gated on 'co-managed', and passes when it names its own key", () => {
      const gated = (key: string) =>
        file(TC_ACTION, `export async function a(tenant: string) {\n  await requireCapabilityForAction('${key}', tenant);\n  await createTenantKnex();\n}`);
      expect(ruleA([gated('co-managed')])).toEqual([
        `capabilityEntryPoints: ${TC_ACTION} (glob packages/tickets/src/actions/**/conversation*) never calls a capability adapter for 'ticket-conversations' (it gates on 'co-managed')`,
      ]);
      expect(ruleA([gated('ticket-conversations')])).toEqual([]);
    });

    it("Rule A2 names the family's capability", () => {
      const v = ruleA2([file(TC_ACTION, `export async function a(t: string) { await requireCapabilityForAction('ticket-conversations', t); }`)]);
      expect(v).toHaveLength(1);
      expect(v[0]).toContain("'ticket-conversations' entry point");
    });

    it('every family names a capability from CAPABILITY_KEYS, and every capability has a family', () => {
      for (const family of ENTRY_POINT_FAMILIES) expect(CAPABILITY_KEYS, family.id).toContain(family.capability);
      // co-managed-seat's entry points are the seat UI families, registered separately.
      for (const key of CAPABILITY_KEYS.filter((k) => k !== 'co-managed-seat')) expect(ENTRY_POINT_FAMILIES.some((f) => f.capability === key), key).toBe(true);
      expect(SEAT_UI_FAMILIES.length).toBeGreaterThan(0);
    });

    it.each([
      ['packages/tickets/src/components/ticket/conversations/Thread.tsx', 'tc-ticket-ui'],
      ['packages/conversations/src/lib/actions.ts', 'tc-package-actions'],
      ['packages/tickets/src/actions/conversationActions.ts', 'tc-ticket-actions'],
      ['packages/tickets/src/actions/ticketActions/conversationList.ts', 'tc-ticket-actions'],
      ['server/src/app/api/v1/tickets/[id]/conversations/route.ts', 'tc-rest-routes'],
    ])('%s belongs to %s', (path, id) => {
      expect(entryPointFamily(path)?.id).toBe(id);
    });

    it.each([
      'server/src/components/chat/ConversationList.tsx',
      'packages/tickets/src/actions/ticketActions.ts',
      'packages/tickets/src/components/ticket/TicketConversation.tsx',
      'server/src/app/api/chat/conversations/route.ts',
    ])('%s is not matched by a tc-* family', (path) => {
      expect(entryPointFamily(path)?.id ?? '').not.toMatch(/^tc-/);
    });
  });

  it('registry sanity fails when a family is dropped, swapped for another, or narrowed', () => {
    const dropped = ENTRY_POINT_FAMILIES.filter((f) => f.id !== 'server-ui');
    expect(registrySanity(dropped, repoFiles).some((m) => m.includes('!= expected ['))).toBe(true);

    const swapped = [...dropped, { id: 'something-else', glob: 'server/src/elsewhere/**', capability: 'co-managed' as const, ruleA: true }];
    expect(registrySanity(swapped, repoFiles).some((m) => m.includes('!= expected ['))).toBe(true);

    const narrowed = ENTRY_POINT_FAMILIES.map((f) => (f.id === 'server-actions' ? { ...f, glob: 'server/src/lib/actions/coManagedX*' } : f));
    expect(registrySanity(narrowed, repoFiles).some((m) => m.includes('family server-actions glob'))).toBe(true);

    const withFile = [...repoFiles, file('server/src/lib/actions/coManagedRegistryFixture.ts', 'export {}')];
    expect(registrySanity(ENTRY_POINT_FAMILIES, withFile)).toEqual([
      `capabilityEntryPoints: family server-actions matches ${EXPECTED_FAMILY_FILE_COUNTS['server-actions'].files + 1} production files, expected ${EXPECTED_FAMILY_FILE_COUNTS['server-actions'].files}`,
    ]);
  });

  it('Rule E fails on a production import of the test hatch, by subpath, relative path or dynamic import', () => {
    expect(ruleE([file('server/src/lib/foo.ts', `import { resetCapabilityRegistry } from '@alga-psa/core/capability/testing';`)])).toHaveLength(1);
    expect(ruleE([file('packages/core/src/lib/bar.ts', `export * from '../capability/testing';`)])).toHaveLength(1);
    expect(ruleE([file('shared/x.ts', `const t = await import('@alga-psa/core/capability/testing');`)])).toHaveLength(1);
    expect(ruleE([file('server/src/lib/ok.ts', `import { admits } from '@alga-psa/core/capability';`)])).toEqual([]);
  });

  it('serves-has-no-flag rule fails when serves references the flag evaluator', () => {
    const bad = `export async function serves(c, t) { return isFeatureFlagEnabled('x', { tenantId: t }); }
                 async function servesBatch() {}
                 export async function filterServed() {}`;
    expect(ruleServesHasNoFlag(bad)).toHaveLength(1);
  });

  it('Rule D fails when the pure capability entry gains a next/* import', () => {
    const real = readFileSync(join(REPO, 'packages/core/src/lib/capability.ts'), 'utf8');
    const target = join(REPO, 'packages/core/src/lib/capability.ts');
    const v = ruleD([], (f) => (f === target ? `import { notFound } from 'next/navigation';\n${real}` : undefined));
    expect(v.some((m) => m.includes('next/navigation reachable from packages/core/src/lib/capability.ts'))).toBe(true);
  });

  it('Rule D fails when a pure entry reaches posthog-js/react or capability/server', () => {
    const target = join(REPO, 'packages/jobs/src/lib/jobs/capabilityJob.ts');
    const real = readFileSync(target, 'utf8');
    const v = ruleD([], (f) => (f === target ? `import 'posthog-js/react';\nimport '@alga-psa/core/capability/server';\n${real}` : undefined));
    expect(v.some((m) => m.includes('posthog-js/react'))).toBe(true);
    expect(v.some((m) => m.includes('capability/server'))).toBe(true);
  });

  it('Rule D fails when a services entry imports a Next module', () => {
    const entry = 'services/email-service/src/index.ts';
    const target = join(REPO, entry);
    const real = readFileSync(target, 'utf8');
    const v = ruleD([entry], (f) => (f === target ? `import 'next/headers';\n${real}` : undefined), []);
    expect(v).toContain(`capabilityEntryPoints: next/headers reachable from worker entry ${entry}`);
  });
});

// ---------------------------------------------------------------------------
// UI-slot mounts: every place that resolves a capability-gated UI slot is
// enumerated here, and each one derives its served set from the capability
// hook (never a raw flag read). A new mount is added to this list in the same
// diff, with its test.
// ---------------------------------------------------------------------------

const UI_SLOT_MOUNTS: Readonly<Record<string, readonly string[]>> = {
  'server/src/components/layout/SidebarWithFeatureFlags.tsx': ['msp.navigation.group'],
  'server/src/components/co-managed/CoManagedConversationFiles.tsx': ['ticket.conversation.comment-attachments', 'ticket.conversation.thread-header'],
  'packages/tickets/src/components/ticket/SeatResponsibilitySlot.tsx': ['ticket.details.responsibility'],
};
/** Every contribution file: its surfaces and the one capability it must name. Seat contributions name 'co-managed-seat'. */
const UI_SLOT_CONTRIBUTIONS: Readonly<Record<string, { surfaces: readonly string[]; capability: CapabilityKey }>> = {
  'server/src/config/coManagedMenu.ts': { surfaces: ['msp.navigation.group'], capability: 'co-managed' },
  'server/src/config/coManagedConversationSlots.ts': {
    surfaces: ['ticket.conversation.comment-attachments', 'ticket.conversation.thread-header'], capability: 'co-managed' },
  'packages/tickets/src/config/seatTicketSlots.ts': { surfaces: ['ticket.details.responsibility'], capability: 'co-managed-seat' },
};
/** Seat surfaces: any contribution to one of these must name 'co-managed-seat'. */
const SEAT_SURFACES: readonly string[] = ['ticket.details.responsibility'];
const MOUNT_SERVED_SET = /useServedCapabilities\(\s*\)|useCapability\(\s*'[a-z-]+'\s*\)/;

/**
 * The capability keys a source reads: `useCapability('<k>')` for a mount, `capability: '<k>'` for a
 * contribution. Generalised over CAPABILITY_KEYS, so L3's ticket-conversations mounts and contributions
 * (L3's `ticket.details.sidebar`) pass by naming their own key.
 */
const capabilityKeysUsed = (source: string, form: (key: CapabilityKey) => string): CapabilityKey[] =>
  CAPABILITY_KEYS.filter((key) => source.includes(form(key)));
const mountKeys = (source: string) => capabilityKeysUsed(source, (k) => `useCapability('${k}')`);
const contributionKeys = (source: string) => capabilityKeysUsed(source, (k) => `capability: '${k}'`);

describe('UI-slot mounts (A8)', () => {
  const sourceFiles = repoFiles.filter((f) => isSourcePath(f.path) && !isTestPath(f.path) && !f.path.endsWith('uiSlotRegistry.ts'));
  const mounts = sourceFiles.filter((f) => /\bresolveUiSlots\s*[<(]/.test(f.source));
  const contributions = sourceFiles.filter((f) => /\bregisterUiSlot\s*[<(]/.test(f.source));

  it('enumerates every resolveUiSlots mount', () => {
    expect(mounts.map((f) => f.path).sort()).toEqual(Object.keys(UI_SLOT_MOUNTS).sort());
  });

  it('each mount derives its served set from the capability hook and names its surfaces', () => {
    for (const f of mounts) {
      expect(f.source, f.path).toMatch(MOUNT_SERVED_SET);
      for (const surface of UI_SLOT_MOUNTS[f.path]) expect(f.source, f.path).toContain(`'${surface}'`);
      expect(f.source, f.path).not.toMatch(RAW_GATE_FLAG_READ);
    }
  });

  it('a mount never hand-builds its served set', () => {
    for (const f of mounts) expect(f.source, f.path).not.toMatch(/new Set\(\s*\w+\s*\?\s*\[/);
  });

  it('every registerUiSlot contribution is enumerated and names a registered capability', () => {
    expect(contributions.map((f) => f.path).sort()).toEqual(Object.keys(UI_SLOT_CONTRIBUTIONS).sort());
    for (const f of contributions) {
      const expected = UI_SLOT_CONTRIBUTIONS[f.path];
      expect(CAPABILITY_KEYS as readonly string[], f.path).toContain(expected.capability);
      const named = [...f.source.matchAll(/capability:\s*'([^']+)'/g)].map((m) => m[1]);
      expect(named.length, f.path).toBeGreaterThan(0);
      for (const key of named) expect(key, f.path).toBe(expected.capability);
      for (const surface of expected.surfaces) expect(f.source, f.path).toContain(`'${surface}'`);
    }
  });

  it("a contribution to a seat surface names 'co-managed-seat' and no other file does", () => {
    for (const f of contributions) {
      const seatSurface = SEAT_SURFACES.some((surface) => f.source.includes(`'${surface}'`));
      if (seatSurface) expect(f.source, f.path).toMatch(/capability:\s*'co-managed-seat'/);
      else expect(f.source, f.path).not.toMatch(/capability:\s*'co-managed-seat'/);
    }
  });

  it('every seat surface is a declared UI slot surface', () => {
    for (const surface of SEAT_SURFACES) expect(isUiSlotSurface(surface), surface).toBe(true);
  });

  it('ticket-conversations ships no mount or contribution at L0a; the key matchers accept it once one lands', () => {
    for (const f of mounts) expect(mountKeys(f.source), f.path).not.toContain('ticket-conversations');
    for (const f of contributions) expect(contributionKeys(f.source), f.path).not.toContain('ticket-conversations');
    expect(mountKeys(`const x = useCapability('ticket-conversations');`)).toEqual(['ticket-conversations']);
    expect(contributionKeys(`registerUiSlot({ capability: 'ticket-conversations' })`)).toEqual(['ticket-conversations']);
    expect(mountKeys(`useFeatureFlag('ticket-conversations')`)).toEqual([]);
    expect(`const served = useCapability('ticket-conversations');`).toMatch(MOUNT_SERVED_SET);
  });

  it('a mount that hand-builds its served set, or a contribution naming an unregistered capability, is caught', () => {
    expect("const served = useMemo(() => new Set(enabled ? ['co-managed' as const] : []), [enabled]);").toMatch(/new Set\(\s*\w+\s*\?\s*\[/);
    expect("registerUiSlot('x', { id: 'a', capability: 'co-managed-seats', order: 1 })").not.toMatch(/capability:\s*'(co-managed|co-managed-seat)'/);
  });
});

// ---------------------------------------------------------------------------
// Seat UI (S37 / T047, plan F090): the seat entry points are gated by the capability, never the raw flag.
// ---------------------------------------------------------------------------

describe('Seat UI entry points (T047)', () => {
  const seatFiles = repoFiles.filter((f) => isSeatUiPath(f.path));
  const file = (path: string, source: string): SourceFile => ({ path, source });

  it('registry sanity: exactly the expected seat families, globs and per-family file counts', () => {
    expect(registrySanity(SEAT_UI_FAMILIES, repoFiles, EXPECTED_SEAT_FAMILY_FILE_COUNTS)).toEqual([]);
  });

  it('seat registry sanity fails when a family is dropped, narrowed or gains a file', () => {
    const dropped = SEAT_UI_FAMILIES.filter((f) => f.id !== 'seat-ticket-list');
    expect(registrySanity(dropped, repoFiles, EXPECTED_SEAT_FAMILY_FILE_COUNTS).some((m) => m.includes('!= expected ['))).toBe(true);
    const narrowed = SEAT_UI_FAMILIES.map((f) => (f.id === 'seat-components' ? { ...f, glob: 'server/src/components/co-managed/CoManagedSeatX*' } : f));
    expect(registrySanity(narrowed, repoFiles, EXPECTED_SEAT_FAMILY_FILE_COUNTS).some((m) => m.includes('family seat-components glob'))).toBe(true);
    const withFile = [...repoFiles, file('server/src/components/co-managed/CoManagedSeatFixture.tsx', 'export {}')];
    expect(registrySanity(SEAT_UI_FAMILIES, withFile, EXPECTED_SEAT_FAMILY_FILE_COUNTS)).toEqual([
      `capabilityEntryPoints: family seat-components matches ${EXPECTED_SEAT_FAMILY_FILE_COUNTS['seat-components'].files + 1} production files, expected ${EXPECTED_SEAT_FAMILY_FILE_COUNTS['seat-components'].files}`,
    ]);
  });

  it('Rule C: no seat UI file reads the raw release flag', () => {
    expect(seatFiles.length).toBeGreaterThan(0);
    expect(ruleC(seatFiles, isSeatUiPath)).toEqual([]);
  });

  it("Rule C for seat files fails on a raw useFeatureFlag('release-v2-0-feature') in a seat file", () => {
    const f = file(
      'packages/tickets/src/components/ticket/TicketResponsibilityControl.tsx',
      `export default function C() {\n  const { enabled } = useFeatureFlag('release-v2-0-feature');\n  return enabled ? null : null;\n}`,
    );
    expect(ruleC([f], isSeatUiPath)).toHaveLength(1);
    // Outside the seat registry (and any co-managed glob) the same read is not this rule's business.
    expect(ruleC([file('packages/projects/src/components/ProjectTemplates.tsx', `useFeatureFlag('release-v2-0-feature');`)], isSeatUiPath)).toEqual([]);
  });

  it("every gated seat family reads the seat capability, and the gate check fails without it", () => {
    expect(seatGateRule(SEAT_UI_FAMILIES, repoFiles)).toEqual([]);
    const stripped = repoFiles.map((f) => (f.path.endsWith('TicketingDashboard.tsx') && f.path.includes('packages/tickets')
      ? { ...f, source: f.source.replace(/useCapability\(\s*'co-managed-seat'\s*\)/g, '') } : f));
    expect(seatGateRule(SEAT_UI_FAMILIES, stripped)).toHaveLength(1);
  });

  it('seat UI names no raw release flag anywhere, including strings in the slot contributions', () => {
    for (const f of seatFiles) expect(f.source, f.path).not.toMatch(RAW_GATE_FLAG_READ);
  });
});

describe('billing catalog context loader registration (co-managed-offer-context-at-the-gate)', () => {
  // The licensing gate resolves the offer catalog through a loader that EE's surfaceProbe registers as an
  // import side effect. An entry point that can reach the gate (`isCoManagedPurchaseSurfaceOpen`, or
  // `admits('co-managed-seat')` through the trial path) without importing it would silently fall back to
  // the env var. Add the new entry to this list, or its bootstrap to one that already imports the module.
  const EE_GATE_ENTRY_POINTS = [
    { file: 'ee/server/src/instrumentation.ts', importPath: '@enterprise/lib/stripe/offerCatalog/surfaceProbe' },
    { file: 'server/src/instrumentation.ts', importPath: '@enterprise/lib/stripe/offerCatalog/surfaceProbe' },
    // The Temporal worker registers through a worker-safe module (it must not import StripeService).
    { file: 'ee/temporal-workflows/src/worker.ts', importPath: '@ee/lib/stripe/offerCatalog/workerRegistration' },
  ] as const;

  const importsModule = (source: string, importPath: string): boolean => {
    const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
    let found = false;
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === importPath) found = true;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === importPath) found = true;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  };

  it.each(EE_GATE_ENTRY_POINTS)('$file imports surfaceProbe', ({ file: path, importPath }) => {
    expect(importsModule(readFileSync(join(REPO, path), 'utf8'), importPath)).toBe(true);
  });

  it('the matcher bites when the import is missing', () => {
    expect(importsModule(`export async function register() { await import('@/lib/initializeApp'); }`, '@enterprise/lib/stripe/offerCatalog/surfaceProbe')).toBe(false);
    expect(importsModule(`import "@ee/lib/stripe/offerCatalog/surfaceProbe";`, '@ee/lib/stripe/offerCatalog/surfaceProbe')).toBe(true);
  });

  it('the worker registration registers the loader and stays out of StripeService and Next', () => {
    const source = readFileSync(join(REPO, 'ee/server/src/lib/stripe/offerCatalog/workerRegistration.ts'), 'utf8');
    expect(source).toMatch(/^registerBillingCatalogContextLoader\(loadWorkerBillingCatalogContext\);$/m);
    expect(source).not.toMatch(/from ['"][^'"]*(StripeService|next\/)/);
    // The worker's fail-open import sits inside a try block, like the write-admission install.
    expect(readFileSync(join(REPO, 'ee/temporal-workflows/src/worker.ts'), 'utf8'))
      .toMatch(/try \{\s*await import\('@ee\/lib\/stripe\/offerCatalog\/workerRegistration'\);\s*\} catch/);
  });

  it('EE surfaceProbe registers the loader and the CE alias registers nothing', () => {
    expect(readFileSync(join(REPO, 'ee/server/src/lib/stripe/offerCatalog/surfaceProbe.ts'), 'utf8'))
      .toMatch(/^registerBillingCatalogContextLoader\(loadBillingCatalogContext\);$/m);
    expect(readFileSync(join(REPO, 'packages/ee/src/lib/stripe/offerCatalog/surfaceProbe.ts'), 'utf8'))
      .not.toMatch(/registerBillingCatalogContextLoader|@alga-psa\/licensing/);
  });
});
