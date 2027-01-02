import { WARRANTY_AGING_MINIMUM_TIER, type ProductCode, type TenantTier } from '@alga-psa/types';
import type { ReportDataResources } from '../lib/reports/clientScope/reportClientScope';
import type { ClientScopeRefusalCode } from '../lib/reports/clientScope/refusal';

/**
 * The one catalog of user-facing reports.
 *
 * Every entry says, in one place, what the report is and who may see it: the hub list filters by it, the
 * `/msp/reports/<id>` route refuses by it, and each data action asserts against it. Adding a report is this
 * entry plus its module — nothing else.
 *
 * This file is pure data: no database, no React, no server-only imports, so the browser bundle and the
 * server read exactly the same definitions. The metric engine in `lib/reports` (ReportRegistry/ReportEngine)
 * stays what it is — the engine behind billing.overview and the platform reports — and is deliberately not
 * merged with this: one answers "what may this person open?", the other "how is this metric computed?".
 */

export type ReportCategory = 'helpdesk' | 'operations' | 'service' | 'billing' | 'sales' | 'inventory' | 'assets';

/**
 * Which range control the hub shows: rolling-days + custom span, a single month, or none at all.
 *
 * `none` is for a report whose window is not the reader's to choose — life-to-date against an estimate,
 * or the pipeline as it stands right now. Those entries say what window they cover in `fixedWindowKey`,
 * so the header explains the missing control instead of leaving a gap where every other report has one.
 */
export type ReportRangeMode = 'days' | 'monthly' | 'none';

/** Icon names resolved to components by the hub, so this module stays free of React imports. */
export type ReportIconName =
  | 'bar-chart'
  | 'timer'
  | 'mail'
  | 'clock'
  | 'users'
  | 'gauge'
  | 'target'
  | 'file-bar-chart'
  | 'hand-coins'
  | 'percent'
  | 'package'
  | 'ghost'
  | 'shield-check'
  | 'smile'
  | 'trending-up'
  | 'wallet';

export interface ReportPermission {
  resource: string;
  action: string;
}

/**
 * How the report behaves for an internal user whose client access is narrowed by a bundle rule.
 *
 * Mandatory on every entry, so no report can be mounted in the hub without someone having decided this.
 * `narrowed` means the data actions run through `clientScopedTenantDb` and the viewer sees their clients'
 * numbers; `unrestricted-only` means the report cannot be limited to a set of clients at all, so a narrowed
 * viewer never sees it listed and is refused with the catalogued reason if they ask for it by id.
 */
export type ReportClientScopeRule =
  | 'narrowed'
  | {
      mode: 'unrestricted-only';
      reason: ClientScopeRefusalCode;
      /** The table to blame, for the refusal sentences that name one (`{{table}}`). */
      table?: string;
    };

/**
 * Whether the report shows a roster of people.
 *
 * `roster-or-self`: whose hours the viewer may see follows the rule timesheet approval already applies —
 * `time_sheet:approve` for the people they manage, widened to everyone by `time_sheet:read_all`, and
 * otherwise themselves alone. The action narrows every per-person query to that set and echoes which of
 * the three it was ({@link ReportRosterScope}) so the hub can say whose work the figures cover.
 * `none`: the report shows no per-person breakdown.
 */
export type ReportEmployeeScope = 'none' | 'roster-or-self';

/**
 * Whose rows a `roster-or-self` report actually covered.
 *
 * Echoed in the payload because a narrowed report must not read as the whole tenant's: a manager's
 * "Avg. resolution time" over their own team is a different number from the company's, and only the
 * server knows which one it just computed.
 */
export type ReportRosterScope =
  /** Everyone in the tenant. */
  | 'all'
  /** The viewer and the people they manage. */
  | 'managed'
  /** The viewer alone. */
  | 'self';

/** A resource whose bundle client rules can limit which clients a report viewer may see. */
export type ReportScopeResource = 'client' | 'billing';

export interface ReportCatalogEntry {
  id: ReportId;
  titleKey: string;
  titleDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  category: ReportCategory;
  icon: ReportIconName;
  products: ProductCode[];
  minimumTier: TenantTier;
  /** Every one of these must be held; an empty list would mean "any internal user", which no report is. */
  requiredPermissions: ReportPermission[];
  /**
   * The screen that also hosts this report, where it has one.
   *
   * Every report is mounted in the hub, so this is not a substitute for the report: it is the richer
   * screen around it (the drill-through on Opportunities, the AI triage lane on Ghost Usage), kept
   * reachable and kept working for the links and bookmarks that already point at it.
   */
  href?: string;
  rangeMode: ReportRangeMode;
  /** For `rangeMode: 'none'`: the window the figures cover, said in the header. */
  fixedWindowKey?: string;
  fixedWindowDefault?: string;
  clientScope: ReportClientScopeRule;
  dataResources?: ReportDataResources;
  employeeScope: ReportEmployeeScope;
}

export const REPORT_IDS = [
  'ticket-workload',
  'ticket-aging',
  'email-channel-health',
  'time-utilization',
  'team-performance',
  'employee-utilization',
  'project-hours',
  'client-service-summary',
  'sla',
  'sla-breach',
  'csat-dashboard',
  'csat-analytics',
  'contract-reports',
  'profitability',
  'spend-by-billing-profile',
  'deferred-revenue',
  'ar-aging',
  'opportunity-pipeline',
  'inventory-margin',
  'inventory-write-offs',
  'inventory-ghost-usage',
  'inventory-value',
  'warranty-aging',
] as const;

export type ReportId = (typeof REPORT_IDS)[number];

const READ_REPORTS: ReportPermission = { resource: 'reports', action: 'read' };
const READ_TICKETS: ReportPermission = { resource: 'ticket', action: 'read' };
const READ_BILLING: ReportPermission = { resource: 'billing', action: 'read' };
const READ_INVENTORY: ReportPermission = { resource: 'inventory', action: 'read' };
const READ_ASSETS: ReportPermission = { resource: 'asset', action: 'read' };

const SURVEY_REPORT_RESOURCES: ReportDataResources = {
  clients: ['client'],
  tickets: ['ticket'],
  survey_invitations: ['ticket', 'project'],
  survey_responses: ['ticket', 'project'],
  survey_form_versions: [],
  survey_templates: [],
};

export const REPORT_CATALOG: readonly ReportCatalogEntry[] = [
  {
    id: 'ticket-workload',
    titleKey: 'reportsPage.reportCatalog.ticketWorkload.title',
    titleDefault: 'Ticket workload',
    descriptionKey: 'reportsPage.reportCatalog.ticketWorkload.description',
    descriptionDefault: 'Created, closed, and currently open tickets grouped by status, priority, and assignee.',
    category: 'helpdesk',
    icon: 'bar-chart',
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    rangeMode: 'days',
    // Tickets are client-owned; already narrowed through clientScopedTenantDb.
    clientScope: 'narrowed',
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'none',
  },
  {
    id: 'ticket-aging',
    titleKey: 'reportsPage.reportCatalog.ticketAging.title',
    titleDefault: 'Ticket aging',
    descriptionKey: 'reportsPage.reportCatalog.ticketAging.description',
    descriptionDefault: 'Open-ticket age buckets, response ownership, and oldest active tickets.',
    category: 'helpdesk',
    icon: 'timer',
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'none',
  },
  {
    id: 'email-channel-health',
    titleKey: 'reportsPage.reportCatalog.emailChannelHealth.title',
    titleDefault: 'Email channel health',
    descriptionKey: 'reportsPage.reportCatalog.emailChannelHealth.description',
    descriptionDefault: 'Email intake volume, ticket creation speed, and mailbox connection health.',
    category: 'helpdesk',
    icon: 'mail',
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: [READ_REPORTS],
    rangeMode: 'days',
    // Tickets are narrowed; the mailbox roster itself is configuration and passes through.
    clientScope: 'narrowed',
    dataResources: { email_processed_messages: ['ticket'], email_providers: [] },
    employeeScope: 'none',
  },
  {
    id: 'time-utilization',
    titleKey: 'reportsPage.reportCatalog.timeUtilization.title',
    titleDefault: 'Time utilization',
    descriptionKey: 'reportsPage.reportCatalog.timeUtilization.description',
    descriptionDefault: 'Tracked work by person and service area for PSA operations.',
    category: 'operations',
    icon: 'clock',
    products: ['psa'],
    minimumTier: 'solo',
    requiredPermissions: [READ_REPORTS, { resource: 'time_entry', action: 'read' }],
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: { time_entries: ['time_entry'] },
    // Per-person hours are other people's timesheet data, so they follow the rule that governs seeing
    // someone else's time: `time_sheet:approve`, widened to the whole tenant by `time_sheet:read_all`
    // and otherwise limited to the people the caller manages. Anyone else sees only their own rows.
    employeeScope: 'roster-or-self',
  },
  {
    id: 'team-performance',
    titleKey: 'reportsPage.reportCatalog.teamPerformance.title',
    titleDefault: 'Team performance',
    descriptionKey: 'reportsPage.reportCatalog.teamPerformance.description',
    descriptionDefault: 'Team-level throughput and response ownership for multi-user workspaces.',
    category: 'operations',
    icon: 'users',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'roster-or-self',
  },
  {
    id: 'employee-utilization',
    titleKey: 'reportsPage.reportCatalog.employeeUtilization.title',
    titleDefault: 'Employee utilization',
    descriptionKey: 'reportsPage.reportCatalog.employeeUtilization.description',
    descriptionDefault: 'Hours worked against each team member’s weekly capacity.',
    category: 'operations',
    icon: 'gauge',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, { resource: 'time_entry', action: 'read' }],
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: { time_entries: ['time_entry'], users: [], resources: [], user_work_schedules: [] },
    employeeScope: 'roster-or-self',
  },
  {
    id: 'project-hours',
    titleKey: 'reportsPage.reportCatalog.projectHours.title',
    titleDefault: 'Project hours vs estimates',
    descriptionKey: 'reportsPage.reportCatalog.projectHours.description',
    descriptionDefault: 'Tracked hours against task estimates and project budgets, with the phases running long.',
    category: 'operations',
    icon: 'target',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, { resource: 'project', action: 'read' }, { resource: 'time_entry', action: 'read' }],
    // Life-to-date against the estimate: no window narrows it.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.allActiveProjects',
    fixedWindowDefault: 'All active projects, life-to-date',
    clientScope: 'narrowed',
    dataResources: {
      projects: ['project'],
      project_phases: ['project'],
      project_tasks: ['project'],
      time_entries: ['project', 'time_entry'],
    },
    employeeScope: 'none',
  },
  {
    id: 'client-service-summary',
    titleKey: 'reportsPage.reportCatalog.clientServiceSummary.title',
    titleDefault: 'Client service summary',
    descriptionKey: 'reportsPage.reportCatalog.clientServiceSummary.description',
    descriptionDefault: 'One client, one period: tickets, service levels, hours, prepaid balance, projects and satisfaction — printable for a review meeting.',
    category: 'operations',
    icon: 'file-bar-chart',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, { resource: 'client', action: 'read' }],
    rangeMode: 'days',
    clientScope: 'narrowed',
    employeeScope: 'none',
  },
  {
    id: 'sla',
    titleKey: 'reportsPage.reportCatalog.sla.title',
    titleDefault: 'SLA attainment',
    descriptionKey: 'reportsPage.reportCatalog.sla.description',
    descriptionDefault: 'Compliance rate, breaches by priority, technician and client, and the tickets at risk now.',
    category: 'service',
    icon: 'shield-check',
    // SLA is not an AlgaDesk capability and `/msp/settings/sla` does not exist for that product, so the
    // hub must not offer a report for a feature the tenant has no way to configure.
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    // The settings tab it also lives on keeps its own selector; in the hub the window comes from the
    // header like every other report, so there is one range control on screen and it is the one in the URL.
    href: '/msp/settings/sla?tab=dashboard',
    rangeMode: 'days',
    // Every figure is rooted in tickets, which are client-owned; boards and policies are configuration.
    clientScope: 'narrowed',
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'none',
  },
  {
    id: 'sla-breach',
    titleKey: 'reportsPage.reportCatalog.slaBreach.title',
    titleDefault: 'SLA breach rate',
    descriptionKey: 'reportsPage.reportCatalog.slaBreach.description',
    descriptionDefault:
      'Response and resolution breach rates per technician and per client, with the breached tickets behind each rate.',
    category: 'service',
    icon: 'shield-check',
    // Same capability as SLA attainment: no policies to configure, no report to read.
    products: ['psa'],
    minimumTier: 'pro',
    // Ticket-derived outcomes, so `ticket:read` — not `sla_policy:read`, which governs who may configure
    // policies. The same pair the `sla` entry above carries, because it is the same data read two ways.
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    rangeMode: 'days',
    clientScope: 'narrowed',
    // Per-technician rows are breach outcomes on tickets, not timesheet data, so they follow the same
    // rule as the technician breakdown the `sla` entry already shows rather than the roster rule that
    // governs seeing someone else's hours. The action carries a `rowScope` so an "own rows only" mode
    // is one predicate away if that is ever decided differently for both entries at once.
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'none',
  },
  {
    id: 'csat-dashboard',
    titleKey: 'reportsPage.reportCatalog.csatDashboard.title',
    titleDefault: 'CSAT dashboard',
    descriptionKey: 'reportsPage.reportCatalog.csatDashboard.description',
    descriptionDefault: 'Survey response rate, satisfaction distribution and the issues customers raise most.',
    category: 'service',
    icon: 'smile',
    // Surveys are a PSA capability: `/msp/surveys` is an upgrade boundary for AlgaDesk, so listing CSAT
    // for that product would send the viewer from the hub into an upgrade wall.
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    href: '/msp/surveys/dashboard',
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: SURVEY_REPORT_RESOURCES,
    employeeScope: 'none',
  },
  {
    id: 'csat-analytics',
    titleKey: 'reportsPage.reportCatalog.csatAnalytics.title',
    titleDefault: 'CSAT analytics',
    descriptionKey: 'reportsPage.reportCatalog.csatAnalytics.description',
    descriptionDefault: 'Response trend, rating distribution and the full response log with filters.',
    category: 'service',
    icon: 'trending-up',
    // Same surface as the CSAT dashboard, so the same product.
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_TICKETS],
    href: '/msp/surveys/analytics',
    rangeMode: 'days',
    clientScope: 'narrowed',
    dataResources: SURVEY_REPORT_RESOURCES,
    employeeScope: 'none',
  },
  {
    id: 'contract-reports',
    titleKey: 'reportsPage.reportCatalog.contractReports.title',
    titleDefault: 'Contract reports',
    descriptionKey: 'reportsPage.reportCatalog.contractReports.description',
    descriptionDefault: 'Contract revenue, renewals due, bucket utilization and hour-block consumption.',
    category: 'billing',
    icon: 'file-bar-chart',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_BILLING],
    href: '/msp/billing?tab=reports',
    // The contract book as it stands, with revenue year to date: a rolling window would not change a
    // renewal date or a bucket's remaining hours.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.contractBook',
    fixedWindowDefault: 'Live contract book, revenue year to date',
    // Contracts hang off clients, so every figure can be limited to the viewer's clients.
    clientScope: 'narrowed',
    dataResources: {
      client_contracts: ['billing', 'contracts'],
      contracts: ['billing', 'contracts'],
      invoice_charges: ['billing', 'contracts'],
      hour_blocks: ['billing', 'contracts'],
    },
    employeeScope: 'none',
  },
  {
    id: 'profitability',
    titleKey: 'reportsPage.reportCatalog.profitability.title',
    titleDefault: 'Profitability',
    descriptionKey: 'reportsPage.reportCatalog.profitability.description',
    descriptionDefault: 'Revenue, cost and margin by client, agreement and ticket.',
    category: 'billing',
    icon: 'percent',
    products: ['psa'],
    minimumTier: 'pro',
    // Billing read covers cost rates. Ticket read covers ticket details in live and scheduled output.
    requiredPermissions: [READ_BILLING, READ_TICKETS],
    href: '/msp/billing?tab=reports',
    rangeMode: 'days',
    // Audited during implementation: every profitability figure comes from hand-written CTE SQL
    // (fetchRevenueFacts and its siblings are `knex.raw`), which is the catalogue's `raw_sql` case — there
    // is no table structure to hang a client predicate on. Rather than ship a total that silently covers
    // every client to someone restricted to a few, the report is unrestricted-only until those fact
    // queries are rebuilt as structured ones. "Restricted" covers a `client` or a `billing` bundle rule
    // (see reportScopeResources).
    clientScope: { mode: 'unrestricted-only', reason: 'raw_sql' },
    dataResources: {
      invoices: ['billing'],
      client_contracts: ['contracts'],
      time_entries: ['time_entry'],
      tickets: ['ticket'],
      projects: ['project'],
    },
    employeeScope: 'none',
  },
  {
    id: 'spend-by-billing-profile',
    titleKey: 'reportsPage.reportCatalog.spendByBillingProfile.title',
    titleDefault: 'Spend by billing profile',
    descriptionKey: 'reportsPage.reportCatalog.spendByBillingProfile.description',
    descriptionDefault: 'What each billing profile was charged, and the charges behind the total.',
    category: 'billing',
    icon: 'wallet',
    products: ['psa'],
    minimumTier: 'pro',
    // The live pane must also load the client's billing profiles.
    requiredPermissions: [
      { resource: 'billing_profile_report', action: 'read' },
      { resource: 'billing', action: 'read' },
    ],
    // No `href`: the only other place this report exists is a client's billing view, which is a URL per
    // client rather than one screen, so the hub mounts it with a client picker of its own.
    rangeMode: 'days',
    // Takes one client id, so narrowing is the per-client scope check rather than a scoped handle: a
    // viewer asking about a client outside their scope is refused.
    clientScope: 'narrowed',
    dataResources: {
      // The client anchor governs both the totals and the charge drill-down.
      clients: ['billing', 'contracts'],
      invoices: ['billing'],
      invoice_charges: ['billing'],
      client_billing_profiles: ['billing'],
      client_contracts: ['contracts'],
    },
    employeeScope: 'none',
  },
  {
    id: 'deferred-revenue',
    titleKey: 'reportsPage.reportCatalog.deferredRevenue.title',
    titleDefault: 'Deferred revenue',
    descriptionKey: 'reportsPage.reportCatalog.deferredRevenue.description',
    descriptionDefault: 'Prepaid liability across clients: credit balances and unburned bucket hours by month.',
    category: 'billing',
    icon: 'hand-coins',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_BILLING, { resource: 'time_entry', action: 'read' }],
    rangeMode: 'monthly',
    clientScope: 'narrowed',
    dataResources: {
      clients: ['billing'],
      transactions: ['billing'],
      credit_tracking: ['billing'],
      bucket_usage: ['billing', 'contracts'],
      hour_blocks: ['billing', 'contracts'],
      invoices: ['billing'],
      time_entries: ['time_entry'],
    },
    employeeScope: 'none',
  },
  {
    id: 'ar-aging',
    titleKey: 'reportsPage.reportCatalog.arAging.title',
    titleDefault: 'AR aging',
    descriptionKey: 'reportsPage.reportCatalog.arAging.description',
    descriptionDefault:
      'Outstanding invoice balances per client, aged into current, 1–30, 31–60, 61–90 and 90+ days.',
    category: 'billing',
    icon: 'hand-coins',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [READ_REPORTS, READ_BILLING],
    // A balance as of a day, not a span: a rolling "last 30 days" would filter nothing here, because
    // what a client owes today includes every invoice still unpaid from before the window. So the
    // header says what the figures are, and the as-of day is the report's own control in the pane.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.asOfDate',
    fixedWindowDefault: 'Balances as of the date chosen below',
    // Invoices hang off clients, so a narrowed viewer sees their clients' receivables.
    clientScope: 'narrowed',
    dataResources: { clients: ['billing'], invoices: ['billing'] },
    employeeScope: 'none',
  },
  {
    id: 'opportunity-pipeline',
    titleKey: 'reportsPage.reportCatalog.opportunityPipeline.title',
    titleDefault: 'Opportunity pipeline',
    descriptionKey: 'reportsPage.reportCatalog.opportunityPipeline.description',
    descriptionDefault: 'Weighted pipeline and forecast by stage and currency, with the deals behind each total.',
    category: 'sales',
    icon: 'trending-up',
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: [{ resource: 'opportunities', action: 'read' }],
    // The Opportunities Reports tab walks each total through to the deals behind it; the hub shows the
    // same figures without that tab's drill-through state.
    href: '/msp/opportunities?tab=reports',
    // A snapshot, not a window: open pipeline as it stands, won deals this quarter, deals closing in the
    // next 30 days. A "last 90 days" control would filter none of those, so the header says so instead.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.pipelineSnapshot',
    fixedWindowDefault: 'Open pipeline now, won this quarter, closing in the next 30 days',
    // Audited during implementation: the tenant manifest declares `opportunities` clientKeyed by `client_id`,
    // so every pipeline row is client-attributable and the report narrows cleanly rather than being refused.
    clientScope: 'narrowed',
    dataResources: { opportunities: ['opportunities'] },
    employeeScope: 'none',
  },
  {
    id: 'inventory-margin',
    titleKey: 'reportsPage.reportCatalog.inventoryMargin.title',
    titleDefault: 'Margin report',
    descriptionKey: 'reportsPage.reportCatalog.inventoryMargin.description',
    descriptionDefault: 'Per-product revenue, cost of goods sold, and margin from fulfilled sales orders.',
    category: 'inventory',
    icon: 'percent',
    products: ['psa'],
    // No plan floor, and deliberately so: see INVENTORY_HAS_NO_PLAN_FLOOR below.
    minimumTier: 'essentials',
    requiredPermissions: [READ_INVENTORY],
    href: '/msp/inventory/margin',
    rangeMode: 'days',
    // Margin is computed over the shop's own stock movements, which belong to the MSP and not to any client.
    clientScope: { mode: 'unrestricted-only', reason: 'not_client_attributable', table: 'stock_movements' },
    employeeScope: 'none',
  },
  {
    id: 'inventory-write-offs',
    titleKey: 'reportsPage.reportCatalog.inventoryWriteOffs.title',
    titleDefault: 'Write-offs',
    descriptionKey: 'reportsPage.reportCatalog.inventoryWriteOffs.description',
    descriptionDefault: 'Inventory shrink and adjustments written off, by reason and period.',
    category: 'inventory',
    icon: 'package',
    products: ['psa'],
    // No plan floor, and deliberately so: see INVENTORY_HAS_NO_PLAN_FLOOR below.
    minimumTier: 'essentials',
    requiredPermissions: [READ_INVENTORY],
    href: '/msp/inventory/write-offs',
    rangeMode: 'days',
    // Same ledger as the margin report: stock movements are the shop's, not a client's.
    clientScope: { mode: 'unrestricted-only', reason: 'not_client_attributable', table: 'stock_movements' },
    employeeScope: 'none',
  },
  {
    id: 'inventory-ghost-usage',
    titleKey: 'reportsPage.reportCatalog.inventoryGhostUsage.title',
    titleDefault: 'Ghost usage',
    descriptionKey: 'reportsPage.reportCatalog.inventoryGhostUsage.description',
    descriptionDefault: 'Closed hardware tickets with no recorded parts — cost the shop may have eaten.',
    category: 'inventory',
    icon: 'ghost',
    products: ['psa'],
    // No plan floor, and deliberately so: see INVENTORY_HAS_NO_PLAN_FLOOR below.
    minimumTier: 'essentials',
    requiredPermissions: [READ_INVENTORY, READ_TICKETS],
    href: '/msp/inventory/ghost-usage',
    rangeMode: 'days',
    // Every row is a closed ticket, so unlike the other two inventory reports this one does narrow.
    clientScope: 'narrowed',
    dataResources: { tickets: ['ticket'] },
    employeeScope: 'none',
  },
  {
    id: 'inventory-value',
    titleKey: 'reportsPage.reportCatalog.inventoryValue.title',
    titleDefault: 'Inventory value',
    descriptionKey: 'reportsPage.reportCatalog.inventoryValue.description',
    descriptionDefault: 'Stock on hand valued at cost, by product and location, totalled per currency.',
    category: 'inventory',
    icon: 'package',
    products: ['psa'],
    minimumTier: 'solo',
    requiredPermissions: [READ_REPORTS, READ_INVENTORY],
    href: '/msp/inventory/value',
    // What is on the shelf right now. Valuing it "over the last 30 days" means nothing: a window would
    // not change a single quantity on hand.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.stockOnHandNow',
    fixedWindowDefault: 'Stock on hand now, valued at cost',
    // The shop's own stock, bought with the MSP's money: there is no client to attribute a shelf to, so
    // a narrowed viewer is refused rather than shown a valuation that is nobody's.
    clientScope: { mode: 'unrestricted-only', reason: 'not_client_attributable', table: 'stock_levels' },
    employeeScope: 'none',
  },
  {
    id: 'warranty-aging',
    titleKey: 'reportsPage.reportCatalog.warrantyAging.title',
    titleDefault: 'Warranty aging',
    descriptionKey: 'reportsPage.reportCatalog.warrantyAging.description',
    descriptionDefault:
      'Managed devices grouped by the warranty cover they have left, from already expired to 18 months out.',
    category: 'assets',
    icon: 'shield-check',
    products: ['psa'],
    // The one constant the portal copy of this report shares, so the card, the route and the action
    // cannot drift apart on which plan the report belongs to.
    minimumTier: WARRANTY_AGING_MINIMUM_TIER,
    // A hub report built out of asset records: `reports:read` like every other card here, and
    // `asset:read` because every row is a device, so a tenant that takes assets away from a role
    // takes this report with them rather than leaving a side door into the same columns.
    requiredPermissions: [READ_REPORTS, READ_ASSETS],
    // Measured from today against each device's warranty end date: a rolling window would filter none
    // of it, so the header says which window it is instead of offering a control that does nothing.
    rangeMode: 'none',
    fixedWindowKey: 'reportsPage.dateRange.warrantyAsOfToday',
    fixedWindowDefault: 'Every managed device with a warranty date, measured from today',
    // Assets are client-owned (`assets.client_id`), so every row narrows to the viewer's clients.
    clientScope: 'narrowed',
    dataResources: { assets: ['asset'] },
    employeeScope: 'none',
  },
];

/**
 * The three pre-existing inventory reports carry no plan floor, and the catalog is where that is decided.
 *
 * Each of them has had a screen of its own, in the Inventory sidebar, since long before this hub, and
 * nothing in the app has ever gated inventory on the plan — there is no `TIER_FEATURES` entry for it, the
 * nav items are not tier-gated, and `essentials` is defined as the Community Edition feature set, where
 * these three reports are simply part of inventory. The `solo` floor they carried in the pre-hub catalog
 * array was a listing rule in the UI alone: it hid the card while the page it linked to answered anyway.
 *
 * Now that one definition drives the list, the route and the data action, a floor here could only be a
 * contradiction — the hub would refuse a report whose action serves it, or the page would load and then
 * show nothing. So the floor is gone rather than enforced three times over. Nobody gains data they could
 * not already read: the reports still require `inventory:read`, internal-only, and refuse a
 * client-restricted viewer where the figures are not a client's.
 */
export const INVENTORY_HAS_NO_PLAN_FLOOR = [
  'inventory-margin',
  'inventory-write-offs',
  'inventory-ghost-usage',
] as const;

const BY_ID = new Map<string, ReportCatalogEntry>(REPORT_CATALOG.map((entry) => [entry.id, entry]));

export function findReport(reportId: string): ReportCatalogEntry | undefined {
  return BY_ID.get(reportId);
}

/**
 * Which resources' client rules limit this report. Anything gated on `billing:read` shows billing records, so
 * a `billing` rule limits it as much as a `client` rule does. Derived from the permissions, so a new billing
 * report cannot forget it.
 */
export function reportScopeResources(entry: ReportCatalogEntry): readonly ReportScopeResource[] {
  const showsBilling = entry.requiredPermissions.some(
    (permission) => permission.resource === 'billing' && permission.action === 'read',
  );
  return showsBilling ? ['client', 'billing'] : ['client'];
}

/** The `unrestricted-only` half of {@link ReportClientScopeRule}, named so the guard below can narrow to it. */
export type ReportUnrestrictedOnlyRule = Extract<ReportClientScopeRule, { mode: 'unrestricted-only' }>;

/** True when the report can only be run unrestricted — a narrowed viewer neither sees nor may open it. */
export function isUnrestrictedOnly(
  entry: ReportCatalogEntry,
): entry is ReportCatalogEntry & { clientScope: ReportUnrestrictedOnlyRule } {
  return entry.clientScope !== 'narrowed';
}

export const CATEGORY_LABELS: Readonly<Record<ReportCategory, { key: string; defaultValue: string }>> = {
  helpdesk: { key: 'reportsPage.categories.helpdesk', defaultValue: 'Help desk' },
  operations: { key: 'reportsPage.categories.operations', defaultValue: 'Operations' },
  service: { key: 'reportsPage.categories.service', defaultValue: 'Service levels' },
  billing: { key: 'reportsPage.categories.billing', defaultValue: 'Billing' },
  sales: { key: 'reportsPage.categories.sales', defaultValue: 'Sales' },
  inventory: { key: 'reportsPage.categories.inventory', defaultValue: 'Inventory' },
  assets: { key: 'reportsPage.categories.assets', defaultValue: 'Assets' },
};

/** Catalog order within the side list; categories are listed in this order. */
export const CATEGORY_ORDER: readonly ReportCategory[] = [
  'helpdesk',
  'operations',
  'service',
  'billing',
  'sales',
  'inventory',
  'assets',
];
