/**
 * The decisions a client merge makes, expressed without a database.
 *
 * The merge itself is a long sequence of tenant-scoped UPDATEs, which is
 * exactly the kind of code that is impossible to reason about once it is
 * interleaved with SQL. Everything here is the part that can be wrong in an
 * interesting way — which merges are refused, which profile ends up carrying
 * the source's identity, whether a contract moves or is cut over — so it lives
 * apart from the writes and is tested directly.
 */

export type MergeBlockerCode =
  | 'SAME_CLIENT'
  | 'SOURCE_NOT_FOUND'
  | 'TARGET_NOT_FOUND'
  | 'SOURCE_ALREADY_MERGED'
  | 'TARGET_ALREADY_MERGED'
  | 'SOURCE_IS_TENANT_DEFAULT'
  | 'PARENT_LINK_CYCLE'
  | 'INVALID_CONTRACT_CUTOVER'
  | 'INVALID_CONTACT_LOCATION'
  | 'SOURCE_HAS_CO_MANAGEMENT';

export interface MergeBlocker {
  code: MergeBlockerCode;
  message: string;
  /** i18n key for the UI; the message is the fallback. */
  i18nKey: string;
}

export interface MergeClientFacts {
  clientId: string;
  clientName: string;
  mergedIntoClientId: string | null;
  /** The tenant's own client record cannot be absorbed into a customer. */
  isTenantDefault: boolean;
  /** A live co-managed workspace or seat arrangement still belongs to this client. */
  hasLiveCoManagement?: boolean;
}

export interface MergeGuardInput {
  source: MergeClientFacts | null;
  target: MergeClientFacts | null;
  /**
   * The target's soft parent chain (`clients.properties.parent_client_id`),
   * nearest first. If the source appears in it, the target is a descendant of
   * the source and the merge would invert the recorded hierarchy.
   */
  targetAncestorClientIds: string[];
}

const blocker = (code: MergeBlockerCode, message: string, i18nKey: string): MergeBlocker => ({
  code,
  message,
  i18nKey,
});

/**
 * A chosen contact location has to be one of the merged client's own: a source location (which the
 * merge moves to the target) or a target location. Anything else would leave a link straddling two
 * clients, which the engine refuses at write time — the dry run runs this same check so the
 * operator reads it before they commit rather than after.
 */
export function evaluateContactLocationChoices(input: {
  assignments: ReadonlyArray<{ contactNameId: string; locations: ReadonlyArray<{ locationId: string }> }>;
  /** Contacts the merge moves; an assignment for anyone else is ignored, not refused. */
  sourceContactIds: ReadonlySet<string>;
  /** Locations of the source and the target, the two sets that end up on the merged client. */
  allowedLocationIds: ReadonlySet<string>;
}): MergeBlocker[] {
  const blockers: MergeBlocker[] = [];
  for (const assignment of input.assignments) {
    if (!input.sourceContactIds.has(assignment.contactNameId)) continue;
    for (const choice of assignment.locations) {
      if (input.allowedLocationIds.has(choice.locationId)) continue;
      blockers.push(blocker(
        'INVALID_CONTACT_LOCATION',
        'CLIENT_MERGE_ERROR: contact '
        + `${assignment.contactNameId} cannot be linked to location ${choice.locationId}: `
        + 'it belongs to neither the source nor the destination client',
        'msp/clients:errors.clientMerge.invalidContactLocation',
      ));
    }
  }
  return blockers;
}

export function evaluateMergeGuards(input: MergeGuardInput): MergeBlocker[] {
  const blockers: MergeBlocker[] = [];

  if (!input.source) {
    blockers.push(blocker(
      'SOURCE_NOT_FOUND',
      'The client being merged no longer exists.',
      'msp/clients:errors.clientMerge.sourceNotFound',
    ));
  }
  if (!input.target) {
    blockers.push(blocker(
      'TARGET_NOT_FOUND',
      'The client being merged into no longer exists.',
      'msp/clients:errors.clientMerge.targetNotFound',
    ));
  }
  if (!input.source || !input.target) {
    return blockers;
  }

  if (input.source.clientId === input.target.clientId) {
    blockers.push(blocker(
      'SAME_CLIENT',
      'A client cannot be merged into itself.',
      'msp/clients:errors.clientMerge.sameClient',
    ));
  }
  if (input.source.mergedIntoClientId) {
    blockers.push(blocker(
      'SOURCE_ALREADY_MERGED',
      'This client has already been merged into another client.',
      'msp/clients:errors.clientMerge.sourceAlreadyMerged',
    ));
  }
  if (input.target.mergedIntoClientId) {
    blockers.push(blocker(
      'TARGET_ALREADY_MERGED',
      'The destination client has itself been merged into another client. Merge into that one instead.',
      'msp/clients:errors.clientMerge.targetAlreadyMerged',
    ));
  }
  if (input.source.isTenantDefault) {
    blockers.push(blocker(
      'SOURCE_IS_TENANT_DEFAULT',
      'Your own organisation record cannot be merged into a client.',
      'msp/clients:errors.clientMerge.sourceIsTenantDefault',
    ));
  }
  // The co-managed setup records its client by id; merging the client away
  // would orphan the workspace and the seats it holds.
  if (input.source.hasLiveCoManagement) {
    blockers.push(blocker(
      'SOURCE_HAS_CO_MANAGEMENT',
      'This client has a co-managed IT arrangement. Cancel its setup or end co-management before merging it.',
      'msp/clients:errors.clientMerge.sourceHasCoManagement',
    ));
  }
  // Absorbing a client into one of its own recorded children would leave the
  // parent link pointing at a tombstone and the hierarchy upside down.
  if (input.targetAncestorClientIds.includes(input.source.clientId)) {
    blockers.push(blocker(
      'PARENT_LINK_CYCLE',
      'That client is recorded as a child of the one you are merging, so merging this way would invert the hierarchy.',
      'msp/clients:errors.clientMerge.parentLinkCycle',
    ));
  }

  return blockers;
}

export interface SourceBillingProfile {
  billing_profile_id: string;
  name: string;
  is_default: boolean;
  is_system_managed_default: boolean;
  is_active: boolean;
}

export interface BillingProfileMove {
  billingProfileId: string;
  /** The name the profile carries on the target. */
  name: string;
  /** Set when the merge renamed the profile, for the audit trail. */
  renamedFrom: string | null;
  wasSourceDefault: boolean;
}

export interface BillingProfileMovePlan {
  moves: BillingProfileMove[];
  /**
   * Where work items that arrive with no profile of their own are attributed.
   * Null only when the source somehow has no profiles at all.
   */
  movedDefaultProfileId: string | null;
}

/**
 * Inside the parent, "Default" means nothing and two profiles called
 * "Main Office" are indistinguishable. The source's default profile therefore
 * takes the source client's name on the way across, and any collision with a
 * name already in use on the target is suffixed rather than allowed to stand.
 */
export function planBillingProfileMoves(
  profiles: SourceBillingProfile[],
  sourceClientName: string,
  targetProfileNames: string[] = [],
): BillingProfileMovePlan {
  const used = new Set(targetProfileNames.map((name) => name.trim().toLowerCase()));
  const moves: BillingProfileMove[] = [];
  let movedDefaultProfileId: string | null = null;

  const uniqueName = (desired: string): string => {
    let candidate = desired;
    let suffix = 2;
    while (used.has(candidate.trim().toLowerCase())) {
      candidate = suffix === 2 ? `${desired} (merged)` : `${desired} (merged ${suffix})`;
      suffix += 1;
    }
    used.add(candidate.trim().toLowerCase());
    return candidate;
  };

  // Default first so it gets first claim on the source client's name.
  const ordered = [...profiles].sort((a, b) => Number(b.is_default) - Number(a.is_default));

  for (const profile of ordered) {
    const desired = profile.is_default ? sourceClientName : profile.name;
    const name = uniqueName(desired);
    moves.push({
      billingProfileId: profile.billing_profile_id,
      name,
      renamedFrom: name === profile.name ? null : profile.name,
      wasSourceDefault: profile.is_default,
    });
    if (profile.is_default) {
      movedDefaultProfileId = profile.billing_profile_id;
    }
  }

  return { moves, movedDefaultProfileId };
}

export type ContractDateChoice = 'original' | 'cutover';

export interface MergeableContract {
  clientContractId: string;
  contractId: string;
  contractName: string | null;
  startDate: string;
  endDate: string | null;
  billingProfileId: string | null;
  isActive: boolean;
}

export interface ContractDecision {
  clientContractId: string;
  choice: ContractDateChoice;
  /** Required for 'cutover'; ignored otherwise. */
  cutoverDate?: string | null;
}

export type ContractMovePlan =
  | {
    kind: 'move';
    clientContractId: string;
    /** Non-null when the merge has to stamp an otherwise-NULL profile. */
    stampBillingProfileId: string | null;
  }
  | {
    kind: 'cutover';
    clientContractId: string;
    /** The source assignment is terminated the day before the clone starts. */
    terminateAt: string;
    cutoverDate: string;
    stampBillingProfileId: string | null;
  }
  | {
    kind: 'invalid';
    clientContractId: string;
    reason: string;
  };

const DAY_MS = 24 * 60 * 60 * 1000;

function toUtcDate(value: string): Date | null {
  const parsed = new Date(`${value.length === 10 ? `${value}T00:00:00.000Z` : value}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * The first day of the month after `today`. A cutover mid-period would split a
 * billing period across two clients, so the suggestion is always a boundary the
 * operator can accept without thinking about proration.
 */
export function suggestCutoverDate(today: Date = new Date()): string {
  return toIsoDate(new Date(Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth() + 1,
    1,
  )));
}

export function planContractMove(
  contract: MergeableContract,
  decision: ContractDecision | undefined,
  movedDefaultProfileId: string | null,
): ContractMovePlan {
  // An unstated contract moves with its dates, which is the conservative choice.
  // Its lines can still change billing cycle; see `planClientMergeCadence`.
  const choice = decision?.choice ?? 'original';
  // Stamping matters because the attribution chain terminates at *the client's*
  // default profile. A contract that arrives on the parent with a NULL profile
  // would start billing against the parent's default rather than the segment it
  // came from.
  const stampBillingProfileId = contract.billingProfileId ? null : movedDefaultProfileId;

  if (choice === 'original') {
    return { kind: 'move', clientContractId: contract.clientContractId, stampBillingProfileId };
  }

  const cutoverDate = decision?.cutoverDate ?? null;
  if (!cutoverDate) {
    return {
      kind: 'invalid',
      clientContractId: contract.clientContractId,
      reason: 'A cutover needs a date.',
    };
  }
  const cutover = toUtcDate(cutoverDate);
  const start = toUtcDate(contract.startDate);
  if (!cutover || !start) {
    return {
      kind: 'invalid',
      clientContractId: contract.clientContractId,
      reason: 'The cutover date could not be read.',
    };
  }
  if (cutover.getTime() <= start.getTime()) {
    return {
      kind: 'invalid',
      clientContractId: contract.clientContractId,
      reason: 'The cutover date must fall after the contract starts.',
    };
  }
  const end = contract.endDate ? toUtcDate(contract.endDate) : null;
  if (end && cutover.getTime() > end.getTime()) {
    return {
      kind: 'invalid',
      clientContractId: contract.clientContractId,
      reason: 'The cutover date must fall before the contract ends.',
    };
  }

  return {
    kind: 'cutover',
    clientContractId: contract.clientContractId,
    terminateAt: toIsoDate(new Date(cutover.getTime() - DAY_MS)),
    cutoverDate: toIsoDate(cutover),
    stampBillingProfileId,
  };
}

export interface ClientOwnedMoveTable {
  table: string;
  label: string;
  /**
   * The column that references the client. Defaults to `client_id`; set it where
   * the table names the reference differently (`purchase_orders.drop_ship_client_id`).
   * The generic mover, the conflict-key handling and the result counts all read it.
   */
  clientColumn?: string;
  /** NULL billing profiles on these rows are stamped with the moved default. */
  stampsBillingProfile?: boolean;
  /**
   * Set where the table carries a unique index over `client_id` plus these
   * columns, so a source row can land on one the target already owns.
   * `[]` means `client_id` alone is the key (one row per client).
   */
  conflictKeyColumns?: string[];
  /**
   * What happens to a source row whose key is already taken on the target.
   * 'drop' where the target's row supersedes it; 'leave' where the row names
   * something outside Alga that must not be discarded on a guess.
   */
  onCollision?: 'drop' | 'leave';
  /** Present in one edition only; skipped when the table is not installed. */
  editionOptional?: boolean;
}

export const DEFAULT_CLIENT_COLUMN = 'client_id';

/** The column a roster entry uses to reference the client. */
export const clientColumnOf = (entry: { clientColumn?: string }): string =>
  entry.clientColumn ?? DEFAULT_CLIENT_COLUMN;

/**
 * Tables keyed on `client_id` whose rows simply follow the client.
 *
 * Everything with a polymorphic key (documents, asset associations), a
 * name-uniqueness rule needing a rename (visibility groups, tag mappings) or a
 * billing-profile relationship (contracts, invoices) is handled explicitly in
 * the merge engine instead — a table in this list is one where a single UPDATE,
 * possibly after dropping a row the target already has, is the whole story.
 *
 * The list is exhaustive over the schema by policy: every table with a uuid
 * `client_id` either appears here, is handled explicitly, or appears in
 * CLIENT_KEYED_TABLES_LEFT_BEHIND with a reason. A row left on the tombstone is
 * not inert — it keeps a live write path pointed at an archived client, which is
 * how a merged-away sales order later raises an invoice against a client nobody
 * is looking at.
 */
export const CLIENT_OWNED_MOVE_TABLES: ClientOwnedMoveTable[] = [
  // Work items and the people and things they are about.
  { table: 'tickets', label: 'ticket', stampsBillingProfile: true },
  { table: 'projects', label: 'project', stampsBillingProfile: true },
  { table: 'contacts', label: 'contact' },
  { table: 'interactions', label: 'interaction' },
  // FR-F5: assets and RMM organization mappings now carry a billing profile,
  // so they follow the same stamping rule as tickets and projects.
  { table: 'assets', label: 'asset', stampsBillingProfile: true },
  // FR-E11: groups belong to a client, so they move with it (and with their
  // members and people, which are keyed by group). This is also why a merge is
  // exempt from FR-E5's "a client change removes the asset from its group".
  { table: 'asset_groups', label: 'asset group' },
  // Equipment custody records the owning client of the held asset. The asset
  // moves, so its custody (open or closed) follows; one open record per asset,
  // not per client, so a move cannot collide.
  { table: 'asset_custody', label: 'equipment custody record' },
  // The destination client changes; the reserved physical label stays fixed.
  { table: 'asset_number_reservations', label: 'asset number reservation' },
  // A site audit is a record of walking one client's location. The location and
  // the audited assets both move, so the audit follows them; audits are keyed by
  // audit_id alone, so nothing can collide. Its items are keyed by audit, not client.
  { table: 'asset_audits', label: 'site audit' },
  { table: 'client_locations', label: 'location' },
  { table: 'client_inbound_email_domains', label: 'inbound email domain' },
  { table: 'client_name_aliases', label: 'name alias' },
  // A user's portfolio names the clients they are responsible for. A row left on the tombstone
  // would silently drop the surviving client from that user's scope. Where the user already
  // holds the target, that row is the answer and the source's is dropped.
  {
    table: 'user_client_portfolios',
    label: 'client portfolio entry',
    conflictKeyColumns: ['user_id'],
    onCollision: 'drop',
  },
  // A knowledge base article restricted to the merged client stays restricted to the surviving one.
  // Where the article already names the target, that row is the answer and the source's is dropped —
  // never left behind on the tombstone, and never turned into "no restriction", which would publish
  // the article to every client.
  {
    table: 'kb_article_clients',
    label: 'knowledge base article client restriction',
    conflictKeyColumns: ['article_id'],
    onCollision: 'drop',
  },
  // Client-scoped checklist and ticket templates keep applying to the surviving client's tickets.
  { table: 'checklist_templates', label: 'checklist template' },
  { table: 'ticket_templates', label: 'ticket template' },
  { table: 'ticket_materials', label: 'ticket material' },
  { table: 'ticket_fixed_fee_services', label: 'ticket fixed-fee service' },
  { table: 'project_materials', label: 'project material' },
  { table: 'survey_invitations', label: 'survey invitation' },
  { table: 'survey_responses', label: 'survey response' },
  { table: 'service_request_submissions', label: 'service request' },
  { table: 'appointment_requests', label: 'appointment request' },
  { table: 'telephony_call_intents', label: 'call intent' },
  { table: 'telephony_call_ticket_claims', label: 'call ticket claim' },

  // Recurring tickets. An enrolment left behind keeps generating tickets for
  // the archived client. Where the target is already enrolled in the same
  // definition its enrolment supersedes the source's, whose linked assets
  // cascade away with it. Run history follows the tickets it created; its
  // idempotency key does not include `client_id`, so re-stamping cannot collide.
  {
    table: 'recurring_ticket_definition_clients',
    label: 'recurring ticket enrolment',
    conflictKeyColumns: ['definition_id'],
    onCollision: 'drop',
  },
  { table: 'recurring_ticket_occurrences', label: 'recurring ticket run' },

  // Pre-sales. An opportunity or quote left behind disappears from the parent's
  // pipeline while still counting against the archived client.
  { table: 'opportunities', label: 'opportunity' },
  { table: 'opportunity_suggestions', label: 'opportunity suggestion' },
  { table: 'quotes', label: 'quote' },

  // Inventory. `sales_orders.client_id` is what salesOrderInvoicingActions
  // resolves the invoice client from, so an order left behind would raise an
  // invoice against the tombstone and its empty system-managed default profile.
  { table: 'sales_orders', label: 'sales order' },
  { table: 'stock_locations', label: 'stock location' },
  { table: 'stock_units', label: 'stock unit' },
  { table: 'rma_cases', label: 'RMA case' },

  // Integrations that keep writing after the merge. `rmm_organization_mappings`
  // is the one that matters: device sync creates assets against the mapped
  // client, so leaving it behind re-populates the client the merge just emptied.
  { table: 'rmm_organization_mappings', label: 'RMM organisation mapping', stampsBillingProfile: true },
  { table: 'rmm_maintenance_windows', label: 'RMM maintenance window' },
  { table: 'inbound_ticket_defaults', label: 'inbound ticket default' },

  // Billing configuration and measurement that hang off the client rather than
  // off a profile. `client_tax_rates` moves because `client_tax_settings`
  // already does, and splitting tax configuration across two clients is worse
  // than either half being wrong.
  { table: 'client_tax_rates', label: 'tax rate' },
  { table: 'client_billing_settings', label: 'billing setting', conflictKeyColumns: [], onCollision: 'drop' },
  { table: 'contract_line_discounts', label: 'contract line discount' },
  // Mid-period true-ups settle only onto a draft whose `client_id` matches the
  // ledger row's (reconcileContractChangeAdjustments). The invoices and the
  // contract assignments have just moved, so a row left behind would be released
  // from its draft and then never be eligible for any invoice again.
  { table: 'contract_recurring_unit_adjustments', label: 'recurring quantity true-up' },
  { table: 'contract_recurring_unit_adjustment_segments', label: 'recurring quantity true-up segment' },
  // Prepaid hours carry no profile column, so the segment they were bought for
  // cannot be preserved; moving makes them spendable across the parent, which is
  // still better than stranding them on a client that will never file a ticket.
  { table: 'hour_blocks', label: 'hour block' },
  // Prepaid Block issuances follow the hour blocks and contract assignments they schedule.
  { table: 'contract_line_block_issuances', label: 'prepaid block issuance' },
  { table: 'prepaid_balance_alerts', label: 'prepaid balance alert' },
  { table: 'usage_tracking', label: 'usage record' },
  { table: 'bucket_usage', label: 'bucket usage record' },
  { table: 'usage_period_totals', label: 'usage period total' },
  { table: 'usage_period_total_requests', label: 'usage period total request' },
  // Export history follows the invoices it describes, which have just moved.
  { table: 'accounting_export_lines', label: 'accounting export line' },

  // Enterprise-only tables. The engine is shared, so these are moved only where
  // the edition installed them.
  { table: 'credentials', label: 'stored credential', editionOptional: true },
  {
    table: 'client_payment_customers',
    label: 'payment customer',
    conflictKeyColumns: ['provider_type'],
    // A payment customer names a live record at Stripe; a collision is a
    // decision about where money is taken, so the row stays put for a human.
    onCollision: 'leave',
    editionOptional: true,
  },
  {
    table: 'opportunity_qbr_triggers',
    label: 'QBR trigger',
    conflictKeyColumns: ['trigger_key'],
    onCollision: 'drop',
    editionOptional: true,
  },
  { table: 'entra_client_tenant_mappings', label: 'Entra tenant mapping', editionOptional: true },
  { table: 'entra_contact_links', label: 'Entra contact link', editionOptional: true },
  {
    table: 'entra_contact_reconciliation_queue',
    label: 'Entra reconciliation entry',
    editionOptional: true,
  },
  { table: 'entra_sync_run_tenants', label: 'Entra sync run client', editionOptional: true },
  // A drop-ship purchase order is raised with `drop_ship_client_id = so.client_id`
  // (dropShipActions.createDropShipForSoLine). The sales order moves, so the order
  // raised for it must follow or it keeps naming an archived client. The
  // `drop_ship_address` jsonb is a snapshot supplied at creation, not derived from
  // the client, and is deliberately left as written.
  { table: 'purchase_orders', label: 'drop-ship purchase order', clientColumn: 'drop_ship_client_id' },
  // Client references with no foreign key (see CLIENT_REFERENCE_COLUMNS_WITHOUT_FK).
  // Telephony call and chat ledgers: `matched_client_id` is read live to pick the
  // client for a ticket raised from the record, and the ticket-link action rejects a
  // ticket whose client differs from it. Tickets move, so the record must follow.
  { table: 'telephony_call_records', label: 'telephony call record', clientColumn: 'matched_client_id' },
  { table: 'telephony_chat_records', label: 'telephony chat record', clientColumn: 'matched_client_id' },
  // The search ACL filters on `client_scope_id` for client-portal principals. The
  // scoped objects (tickets, comments, invoices, contracts...) move with the client,
  // so a scope left on the absorbed client hides them from the surviving client's users.
  { table: 'app_search_index', label: 'search index entry', clientColumn: 'client_scope_id' },
];

/**
 * Client references that carry no foreign key, so the foreign-key snapshot cannot
 * see them. Each must also be classified by one of the roster lists; the
 * completeness check and the schema-drift test verify the columns exist and are
 * covered.
 */
// LEVERAGE: friction client-reference-columns-no-fk — columns with no FK are invisible to the FK snapshot, so they need a hand-kept list; a generated column catalogue would remove it
export const CLIENT_REFERENCE_COLUMNS_WITHOUT_FK: Array<{ table: string; column: string }> = [
  { table: 'telephony_call_records', column: 'matched_client_id' },
  { table: 'telephony_chat_records', column: 'matched_client_id' },
  { table: 'app_search_index', column: 'client_scope_id' },
];

/**
 * Tables carrying a `client_id` that a merge deliberately does not touch, and
 * why. Kept next to the move matrix so a schema drift test can assert the two
 * lists together cover the schema, and so the next person does not have to
 * re-derive that half of these columns are not Alga clients at all.
 */
export const CLIENT_KEYED_TABLES_LEFT_BEHIND: Array<{ table: string; reason: string }> = [
  {
    table: 'algapay_adjustments',
    reason:
      'S1 installs the adjustment ledger without a production writer. Accepted intent binds the '
      + 'original invoice, billing profile and client. The slice that enables writes must also '
      + 'define how client merge handles that immutable relationship.',
  },
  {
    table: 'co_managed_seat_trials',
    reason:
      'Live arrangements block the merge. The retained trial claim keeps the original client identity '
      + 'to match its arrangement and preserve the sponsor’s trial history.',
  },
  {
    table: 'co_managed_seat_arrangements',
    reason:
      'Live seat arrangements block the merge through SOURCE_HAS_CO_MANAGEMENT. Ended arrangements '
      + 'retain the original client identity, matching their allocation and assignment history; '
      + 'moving them would misattribute that history to the destination client.',
  },
  {
    table: 'tenant_companies',
    reason: "The tenant's own client record. SOURCE_IS_TENANT_DEFAULT refuses the merge instead.",
  },
  {
    table: 'software_licenses',
    reason:
      'Dark software licenses table (asset checkout parity S14): no UI, REST route, or server action '
      + 'creates or reads rows yet, and moving it now would add a visible license count to the client '
      + 'merge preview. Follow-up slices that surface licenses will wire client-merge moves.',
  },
  {
    table: 'client_plan_bundles',
    reason:
      'Dropped by migration 20251008000003, which asserts it is gone. It reappears only where '
      + 'ensureClientPlanBundlesTable recreates it for legacy billing fixtures, so there is no '
      + 'live row to move.',
  },
  {
    table: 'bucket_usage_unmappable_archive',
    reason:
      'A quarantine table written once by migration 20260814090000 and read by nobody; it is not '
      + 'registered with the tenant facade and has no live write path to re-point.',
  },
  {
    table: 'client_tax_id_migration_conflicts',
    reason:
      'A durable audit written once by migration 20260923090000, recording the legacy tax ID that '
      + 'was discarded for this specific client. It has no live write path, and re-stamping it would '
      + 'misattribute the record (and collide with the target\'s own row on the per-client unique key).',
  },
  {
    table: 'co_managed_archive_files',
    reason:
      'An immutable copy-on-retain snapshot of a customer attachment owned by the sponsor tenant. '
      + 'Its client_id records the original relationship provenance, not a live client write target; '
      + 'archive storage and reads use tenant and archive_file_id. Re-pointing it would rewrite retained history.',
  },
  {
    table: 'co_managed_participation_evidence',
    reason:
      'Append-only audit of who touched shared work for this client, kept so access reduction cannot '
      + 'erase history. participationEvidenceStore exports no update or delete and refuses a replay whose '
      + 'content hash differs, so re-pointing client_id would break its immutability; it stays pinned to the original client.',
  },
  {
    table: 'co_managed_project_task_references',
    reason:
      "A copy of the customer relationship's sponsor_client_id, which lives in the customer's workspace and "
      + 'a merge here cannot re-stamp. Participation and queue lookups match the reference on that pair, so '
      + 'moving the row would detach it from its relationship. A live relationship already refuses the merge '
      + '(SOURCE_HAS_CO_MANAGEMENT); what remains afterwards is retained history pinned to the original client.',
  },
  {
    table: 'co_managed_time_work_references',
    reason:
      'Billing provenance of one MSP time entry booked against shared customer work. Its client_id is '
      + "the relationship's sponsor_client_id captured at booking, and co-managed effort totals match it "
      + 'against that relationship; the merge does not re-point relationships, so moving the row would drop '
      + 'the entry from the shared-work totals it describes.',
  },
  {
    table: 'co_managed_ticket_references',
    reason:
      'MSP-side routing row for a customer\'s shared ticket. Its client_id mirrors the co-management '
      + 'relationship\'s sponsor_client_id, which the handoff engine and Working queue match it against; '
      + 'the merge does not re-point relationships, so moving the reference alone would orphan it from '
      + 'its relationship and drop the ticket from the queue.',
  },
  // These columns are OAuth application identifiers (varchar/text, no foreign
  // key to `clients`). Re-stamping one would break the integration outright.
  { table: 'google_calendar_provider_config', reason: 'OAuth client id, not an Alga client.' },
  { table: 'google_email_provider_config', reason: 'OAuth client id, not an Alga client.' },
  { table: 'microsoft_calendar_provider_config', reason: 'OAuth client id, not an Alga client.' },
  { table: 'microsoft_email_provider_config', reason: 'OAuth client id, not an Alga client.' },
  { table: 'microsoft_profiles', reason: 'OAuth client id, not an Alga client.' },
  { table: 'mcp_oauth_clients', reason: 'OAuth client id, not an Alga client.' },
  { table: 'mcp_oauth_grants', reason: 'OAuth client id, not an Alga client.' },
  { table: 'mcp_oauth_auth_codes', reason: 'OAuth client id, not an Alga client.' },
];

/**
 * Client-keyed tables the engine moves with logic of their own rather than
 * through the matrix above — a rename on collision, a polymorphic key, a
 * profile demotion. Listed so the schema-drift check can see the whole picture.
 */
export const CLIENT_KEYED_TABLES_HANDLED_EXPLICITLY: ReadonlyArray<{
  table: string;
  /** Defaults to `client_id`. */
  clientColumn?: string;
}> = [
  { table: 'clients' },
  { table: 'client_billing_profiles' },
  // The absorbed client's copy recipients stay with the billing profiles that came from it.
  { table: 'client_invoice_copy_recipients' },
  { table: 'client_contracts' },
  { table: 'client_portal_visibility_groups' },
  { table: 'checkouts' },
  // Demotes the source's system-managed default contract when the target already
  // owns one (one per owner), then re-points `owner_client_id`; see the "owned
  // contract" step in clientMergeEngine.
  { table: 'contracts', clientColumn: 'owner_client_id' },
];

/**
 * Billing history that hangs off a moved profile. For a row that already names a
 * profile, `billing_profile_id` is never touched — the profile moved, so the
 * history moved with it — and only the redundant `client_id` column is
 * re-stamped, because client-level rollups read it and every consumer assumes
 * `profile.client_id == row.client_id`.
 *
 * `nullableBillingProfile` marks the tables where `billing_profile_id` is
 * nullable by design (20260818050000, 20260818060000: invoices predate profiles
 * entirely, and the ledger treats a profile as a property of the invoice or
 * credit it references rather than an independent fact). Live write paths still
 * produce nulls — a sales-order invoice and its transaction, a transferred
 * credit — and a null matches no moved profile, so those rows are stamped with
 * the moved default *before* the move. Stamping, rather than leaving them null,
 * is what keeps the blast radius: a client-wide credit of the absorbed client
 * must stay inside its own segment instead of becoming a credit the whole parent
 * can spend.
 */
export const PROFILE_HISTORY_TABLES: Array<{
  table: string;
  label: string;
  nullableBillingProfile?: boolean;
  /** Table exists only in some editions; skipped (count 0) where it is not installed. */
  editionOptional?: boolean;
}> = [
  { table: 'invoices', label: 'invoice', nullableBillingProfile: true },
  { table: 'client_billing_cycles', label: 'billing cycle' },
  { table: 'payment_methods', label: 'payment method' },
  { table: 'transactions', label: 'transaction', nullableBillingProfile: true },
  { table: 'credit_tracking', label: 'credit', nullableBillingProfile: true },
  { table: 'client_tax_settings', label: 'tax setting' },
  // Enterprise autopay consent hangs off the profile (PK tenant + billing_profile_id)
  // and repeats the profile's client_id. The profile moves to the target, so the
  // row's client_id must follow it. One row per profile, so no key collision.
  { table: 'billing_profile_autopay', label: 'autopay authorization', editionOptional: true },
  // AlgaPay payer authorization (S13) hangs off the profile (PK tenant + connection_id + billing_profile_id)
  // and repeats the profile's client_id. Moving the profile re-stamps client_id to follow it.
  { table: 'algapay_billing_profile_authorizations', label: 'AlgaPay autopay authorization' },
];

export interface ClientForeignKeyRow {
  child: string;
  parent: string;
  column: string;
}

export interface ClientMergeRoster {
  moved: ReadonlyArray<{ table: string; clientColumn?: string }>;
  leftBehind: ReadonlyArray<{ table: string; clientColumn?: string }>;
  handledExplicitly: ReadonlyArray<{ table: string; clientColumn?: string }>;
  profileHistory: ReadonlyArray<{ table: string; clientColumn?: string }>;
}

export const CLIENT_MERGE_ROSTER: ClientMergeRoster = {
  moved: CLIENT_OWNED_MOVE_TABLES,
  leftBehind: CLIENT_KEYED_TABLES_LEFT_BEHIND,
  handledExplicitly: CLIENT_KEYED_TABLES_HANDLED_EXPLICITLY,
  profileHistory: PROFILE_HISTORY_TABLES,
};

/** Every (table, column) pair some roster list classifies, as `table.column`. */
export function classifiedClientColumns(roster: ClientMergeRoster): Set<string> {
  const pairs = new Set<string>();
  for (const list of [roster.moved, roster.leftBehind, roster.handledExplicitly, roster.profileHistory]) {
    for (const entry of list) pairs.add(`${entry.table}.${clientColumnOf(entry)}`);
  }
  return pairs;
}

/**
 * Completeness check: every foreign key whose parent is `clients` (any column name,
 * duplicate constraints collapsed), plus every declared no-FK reference column,
 * must be classified by the roster. Returns the `table.column` pairs that are not.
 * Pure: takes the snapshot and the roster as inputs.
 */
export function findUnclassifiedClientReferences(
  foreignKeys: ReadonlyArray<ClientForeignKeyRow>,
  roster: ClientMergeRoster,
  columnsWithoutFk: ReadonlyArray<{ table: string; column: string }> = [],
): string[] {
  const classified = classifiedClientColumns(roster);
  const required = new Set<string>();
  for (const fk of foreignKeys) {
    // `clients` referencing itself is the client row, not a reference to merge.
    if (fk.parent === 'clients' && fk.child !== 'clients') required.add(`${fk.child}.${fk.column}`);
  }
  for (const c of columnsWithoutFk) required.add(`${c.table}.${c.column}`);
  return [...required].filter((pair) => !classified.has(pair)).sort();
}
