// Contract types for the client command center (see ee/docs/plans/2026-07-02-client-command-center).
// Pure types only — no runtime imports. Consumed by the command center UI and by
// clientPulseActions / clientTimelineActions.

export type ClientAttentionFlagKind =
  | 'draft_invoices'
  | 'so_partial'
  | 'ticket_overdue'
  | 'client_waiting'
  | 'rma_open'
  // Ops-depth batch (W1-W3): computed from per-ticket SLA columns and
  // unbilled time/materials — never from due_date proxies (D6).
  | 'sla_breached'
  | 'sla_at_risk'
  | 'ticket_unassigned'
  | 'wip_aging';

export type ClientAttentionSeverity = 'amber' | 'blue' | 'gray';

export type ClientAttentionRefType = 'invoice' | 'sales_order' | 'ticket' | 'rma';

export interface CurrencyAmount {
  currencyCode: string;
  amountCents: number;
}

/**
 * Structured attention flag — labels are built client-side (i18n), so the server
 * only ships facts. A flag is emitted only when its condition is genuinely present
 * in the data (D6/D8: no placeholder flags).
 */
export interface ClientAttentionFlag {
  kind: ClientAttentionFlagKind;
  severity: ClientAttentionSeverity;
  count: number;
  amountCents?: number | null;
  amountsByCurrency?: CurrencyAmount[];
  refType?: ClientAttentionRefType;
  refId?: string | null;
  refLabel?: string | null;
  /** Days since the triggering moment (overdue since, waiting since, opened since). */
  daysAgo?: number | null;
  /** so_partial only. */
  linesFulfilled?: number | null;
  linesTotal?: number | null;
}

export interface ClientPulsePermissions {
  tickets: boolean;
  billing: boolean;
  inventory: boolean;
  assets: boolean;
  documents: boolean;
}

/**
 * Per-ticket SLA state derived from the tickets.sla_* columns (same rules as
 * calculateSlaStatus in ticket-columns): at_risk = ≥80% of the window elapsed.
 * null when the ticket has no SLA policy or no pending due date.
 */
export interface ClientPulseTicketSla {
  status: 'on_track' | 'at_risk' | 'response_breached' | 'resolution_breached' | 'paused';
  /** Minutes until the pending due (response first, else resolution); negative when breached. */
  remainingMinutes: number | null;
}

export interface ClientPulseServiceTicket {
  ticket_id: string;
  ticket_number: string;
  title: string;
  priority_name: string | null;
  priority_color: string | null;
  entered_at: string;
  is_overdue: boolean;
  /** Primary assignee (tickets.assigned_to → users), null when unassigned. */
  assigned_to_name?: string | null;
  sla?: ClientPulseTicketSla | null;
}

export interface ClientPulseService {
  openCount: number;
  oldestOpenDays: number | null;
  overdueCount: number;
  /** Open tickets with no primary assignee. */
  unassignedCount?: number;
  topOpen: ClientPulseServiceTicket[];
}

/** All cents. Buckets by days past due: current (not past due), 1–30, 31–60, >60. */
export interface ClientPulseAging {
  currentCents: number;
  d30Cents: number;
  d60Cents: number;
  d90PlusCents: number;
}

export interface ClientPulseDraftInvoice {
  currencyCode?: string;
  invoice_id: string;
  invoice_number: string | null;
  totalCents: number;
  created_at: string;
}

/**
 * Unbilled work (W2). Time is reported in hours — time_entries carry no rate,
 * and inventing dollars from rate resolution would violate D6. Materials carry
 * real rates, so their value is exact cents.
 */
export interface ClientPulseWip {
  unbilledHours: number;
  unbilledEntryCount: number;
  /** A scalar exists only when materials share a currency. */
  unbilledMaterialsCents: number | null;
  materialsByCurrency: CurrencyAmount[];
  unbilledMaterialCount: number;
  /** Days since the oldest unbilled entry or material; null when nothing is unbilled. */
  oldestUnbilledDays: number | null;
}

/**
 * One billing profile's slice of the client's AR (F113, F115).
 *
 * Present only when the client is segmented; a client with one profile has one
 * row identical to the client totals, and showing it would be noise.
 */
export interface ClientPulseProfileAr {
  billingProfileId: string;
  name: string;
  isDefault: boolean;
  aging: ClientPulseAging;
  outstandingTotalCents: number;
  unpaidInvoiceCount: number;
}

export interface ClientPulseCurrencyAr {
  currencyCode: string;
  aging: ClientPulseAging;
  outstandingTotalCents: number;
  unpaidInvoiceCount: number;
  /**
   * Per-entity breakdown of the same figures above, which they sum to exactly.
   * Absent for an unsegmented client (decision D6).
   */
  agingByProfile?: ClientPulseProfileAr[];
}

export interface ClientPulseMoney extends ClientPulseCurrencyAr {
  byCurrency?: ClientPulseCurrencyAr[];
  /** Preview only (newest first, capped at 5) — draftInvoiceCount is the full count. */
  draftInvoices: ClientPulseDraftInvoice[];
  draftInvoiceCount: number;
  activeContractCount: number;
  wip?: ClientPulseWip;
}

export interface ClientPulseRecentUnit {
  unit_id: string;
  product_name: string;
  serial_number: string | null;
  status: string;
  delivered_at: string | null;
  asset_id: string | null;
}

/**
 * Warranty posture across delivered stock units (warranty_expires_at) and
 * managed assets (warranty_end_date). null when NO unit or asset carries a
 * warranty date at all — many fleets don't track it, and zeros would read as
 * "everything's fine" (D6: nothing, not zeros-as-insight).
 */
export interface ClientPulseWarranty {
  expiredCount: number;
  /** Expiring within 90 days. */
  expiringSoonCount: number;
  /** Units/assets that carry a warranty date (the denominator). */
  trackedCount: number;
}

/**
 * The client's most recent completed site audit. null means "never audited";
 * absent (undefined) means the caller cannot read assets, so the tile says
 * nothing about audits rather than implying there were none.
 */
export interface ClientPulseLastAudit {
  audit_id: string;
  completed_at: string | null;
  missing_count: number;
}

export interface ClientPulseInstallBase {
  /** null when the caller lacks asset:read (inventory:read alone got them here). */
  managedAssetCount: number | null;
  soldUnitCount: number;
  openRmaCount: number;
  recentUnits: ClientPulseRecentUnit[];
  warranty?: ClientPulseWarranty | null;
  lastAudit?: ClientPulseLastAudit | null;
}

export interface ClientPulseContact {
  contact_name_id: string;
  full_name: string;
  role: string | null;
  email: string | null;
  /** Default number from contact_phone_numbers, when one exists. */
  phone: string | null;
  phone_extension: string | null;
  is_default: boolean;
  avatarUrl: string | null;
}

export interface ClientPulsePeople {
  totalCount: number;
  top: ClientPulseContact[];
}

export interface ClientPulseLocation {
  location_id: string;
  location_name: string | null;
  address_line1: string | null;
  city: string | null;
  phone: string | null;
  phone_extension: string | null;
  country_code: string | null;
  email: string | null;
  is_default: boolean;
  is_billing: boolean;
  is_shipping: boolean;
  /** How many contacts work here — the same count the Manage Locations cards show. */
  contact_count: number;
  /**
   * When this site was last audited (audits are scoped to a location). null
   * when it never was; absent when the caller cannot read assets.
   */
  last_audit_at?: string | null;
}

export interface ClientPulseDocument {
  document_id: string;
  document_name: string;
  updated_at: string;
}

export interface ClientPulseDocuments {
  totalCount: number;
  recent: ClientPulseDocument[];
}

/**
 * Preview of the client's shared BlockNote note (clients.notes_document_id).
 * hasNotes is true only when the note contains actual text — an empty saved
 * doc reads as "no notes" (D6: no zeros-as-insight).
 */
export interface ClientPulseNotes {
  hasNotes: boolean;
  /** Plain text of the first non-empty blocks (preview only, capped). */
  previewLines: string[];
  lastEditedAt: string | null;
}

export interface ClientPulseRecord {
  clientName: string | null;
  /** Client website URL, for the identity strip. */
  url: string | null;
  accountManagerName: string | null;
  defaultContactName: string | null;
  /** Set only when the named contact still belongs to this client. */
  defaultContactId: string | null;
  defaultContactGroupName: string | null;
  /** Set only when the named group still belongs to this client. */
  defaultContactGroupId: string | null;
  inboundDomains: string[];
  taxRegion: string | null;
  /** 'YYYY-MM-DD' — clients.client_since, falling back to created_at. */
  clientSince: string | null;
  isInactive: boolean;
}

export interface ClientPulse {
  generatedAt: string;
  permissions: ClientPulsePermissions;
  attention: ClientAttentionFlag[];
  /** Absent when caller lacks ticket:read. */
  service?: ClientPulseService;
  /** Absent when caller lacks billing:read. */
  money?: ClientPulseMoney;
  /** Absent when caller lacks inventory:read. */
  installBase?: ClientPulseInstallBase;
  people: ClientPulsePeople;
  locations: ClientPulseLocation[];
  /** Absent when caller lacks document:read. */
  documents?: ClientPulseDocuments;
  notes: ClientPulseNotes;
  record: ClientPulseRecord;
}

export type ClientTimelineEventType =
  | 'ticket_opened'
  | 'ticket_closed'
  | 'material_added'
  | 'invoice_created'
  | 'invoice_finalized'
  | 'unit_delivered'
  | 'so_created'
  | 'rma_opened'
  | 'rma_closed'
  | 'interaction'
  | 'quote_activity';

export type ClientTimelineRefType =
  | 'ticket'
  | 'invoice'
  | 'sales_order'
  | 'quote'
  | 'rma'
  | 'stock_unit'
  | 'interaction';

export interface ClientTimelineEvent {
  /** `${source}:${pk}[:${suffix}]` — unique and stable, used for cursoring. */
  id: string;
  type: ClientTimelineEventType;
  /** ISO timestamp. */
  occurredAt: string;
  refType: ClientTimelineRefType;
  refId: string;
  /** '#1042', 'INV-000006', 'SO-000001', a serial number, a quote number… */
  refLabel: string;
  /** Human detail straight from data: ticket title, product name, activity description. */
  summary: string;
  amountCents?: number | null;
  currencyCode?: string;
  status?: string | null;
  /** unit_delivered: the auto-created/linked asset, when present. */
  linkedAssetId?: string | null;
}

export interface ClientTimelineQuery {
  /** Opaque cursor from a previous page. */
  cursor?: string | null;
  types?: ClientTimelineEventType[];
  /** Default 20, max 50. */
  limit?: number;
}

export interface ClientTimelinePage {
  events: ClientTimelineEvent[];
  nextCursor: string | null;
}
