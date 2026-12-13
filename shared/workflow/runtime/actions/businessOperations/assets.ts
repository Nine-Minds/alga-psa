import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import { getActionRegistryV2 } from '../../registries/actionRegistry';
import {
  uuidSchema,
  isoDateTimeSchema,
  withTenantTransaction,
  requirePermission,
  throwActionError,
  type TenantTxContext,
} from './shared';
import { withWorkflowPicker, withWorkflowNotFoundPolicy } from '@alga-psa/event-schemas';
import {
  authorizeReadableAssets,
  createAssetReadContext,
  type AssetAuthUser,
  type AssetReadAuthorizationContext,
} from '@alga-psa/authorization/assetReadAuthorization';
import {
  ASSET_CONDITION_SIGNAL_FIELDS,
  assetConditionsSchema,
  buildAssetConditionQuery,
  projectAssetConditionSignals,
  toAssetConditionSignals,
  type AssetConditionCursor,
  type AssetConditionRow,
  type AssetConditionSignalRecord,
  type AssetConditions,
} from '../../../../lib/assets/assetConditions';
import { registerAssetMaintenanceActions } from './assetMaintenance';

function tenantScopedTable(
  tx: Pick<TenantTxContext, 'tenantId' | 'trx'>,
  table: string
): Knex.QueryBuilder {
  return tenantDb(tx.trx, tx.tenantId).table(table);
}

/**
 * The actor's asset read context, built from the canonical module the asset UI
 * uses so a workflow denies wherever the UI denies. `asset:read` as a coarse
 * permission is not the asset read boundary: a bundle can narrow it to the
 * actor's own client, their team's devices or a client portfolio, and a client
 * user carries their client on the users row. Resolving the real user_type
 * rather than asserting 'internal' leaves that decision to the rules — unlike
 * the maintenance actions, finding devices is a read.
 *
 * The verdict is only half of a read decision: each one also names the fields
 * it redacts, and every other asset reader applies those too (the MSP list
 * projects each row, the REST summary nulls the derived values it can no
 * longer justify, `tickets.find` does the same for a ticket). So does this —
 * see `projectAssetConditionSignals`.
 */
async function createAssetReadContextForActor(
  tx: Pick<TenantTxContext, 'tenantId' | 'trx' | 'actorUserId'>
): Promise<AssetReadAuthorizationContext> {
  const actor = await tenantScopedTable(tx, 'users')
    .where('user_id', tx.actorUserId)
    .first<{ user_type?: string | null; client_id?: string | null }>();
  const userType: AssetAuthUser['user_type'] =
    actor?.user_type === 'client' || actor?.user_type === 'service' || actor?.user_type === 'internal'
      ? actor.user_type
      : 'internal';
  return createAssetReadContext(tx.trx, tx.tenantId, {
    user_id: tx.actorUserId,
    user_type: userType,
    clientId: actor?.client_id ?? null,
  });
}

/**
 * How many candidate rows `assets.find` will read before giving up on filling
 * its cap. Reached only when record-level authorization rejects most matches.
 */
const ASSET_FIND_MAX_CANDIDATE_SCAN = 5_000;

/**
 * The largest candidate page the scan will ask for. An actor who may read
 * everything is served by one page of `limit + 1` rows; the page size only
 * grows (doubling, below) once a decision has actually refused rows, so the
 * narrowed case reaches the scan bound in a couple of dozen statements instead
 * of a hundred, and the common case still runs the single statement it always
 * ran.
 */
const ASSET_FIND_MAX_SCAN_PAGE = 500;

// See also tickets.find_linked_entities (the ticket -> linked assets/entities direction).
export function registerAssetActions(): void {
  registerAssetMaintenanceActions();
  const registry = getActionRegistryV2();

  const associatedTicketSchema = z.object({
    ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
    ticket_number: z.string(),
    title: z.string().nullable(),
    status_id: uuidSchema.nullable(),
    is_closed: z.boolean().nullable(),
    entered_at: isoDateTimeSchema.nullable(),
    updated_at: isoDateTimeSchema.nullable(),
    relationship_type: z.string(),
  });

  // ---------------------------------------------------------------------------
  // assets.find
  // Select the devices matching a condition set, so a scheduled workflow can
  // act on them: "every month, ticket the devices with pending updates".
  //
  // The output carries both a flat list and the same assets grouped by client,
  // plus one-line and bulleted text. That is not redundancy: the expression
  // allowlist (shared/workflow/runtime/expressionFunctions.ts) offers no
  // grouping, aggregation or array-mapping function, so a workflow author
  // cannot derive either shape from the flat list. One ticket per client and a
  // readable ticket body have to be buildable from what this action returns.
  // ---------------------------------------------------------------------------
  // Every field but the asset's own id is nullable, the way the ticket
  // summary this action's sibling returns is: a published asset:read rule can
  // redact a field from the workflow's actor, and a redacted field comes back
  // null rather than as a value the actor may not see. A rule that redacts the
  // asset's identity drops the device from the result entirely, which is the
  // same answer the REST asset endpoints give it.
  const matchedAssetSchema = z.object({
    asset_id: withWorkflowPicker(uuidSchema, 'Asset id', 'asset'),
    name: z.string().nullable(),
    asset_tag: z.string().nullable(),
    client_id: withWorkflowPicker(uuidSchema.nullable(), 'Client id', 'client'),
    client_name: z.string().nullable(),
    asset_type: z.string().nullable(),
    pending_patches: z.number().nullable(),
    failed_patches: z.number().nullable(),
    agent_status: z.string().nullable(),
    last_seen_at: isoDateTimeSchema.nullable(),
    last_reboot_at: isoDateTimeSchema.nullable(),
    warranty_end_date: isoDateTimeSchema.nullable(),
    warranty_days_remaining: z.number().nullable(),
    disk_utilization_percent: z.number().nullable(),
    antivirus_status: z.string().nullable(),
    summary: z
      .string()
      .describe(
        'One language-neutral line: the device name, then the signals behind the match as field=value pairs. Compose your own wording per device with compose_text if you need a sentence in a specific language.'
      ),
  });

  type MatchedAsset = z.infer<typeof matchedAssetSchema>;

  // Deliberately not the full matchedAssetSchema: a workflow step only ever
  // reads `asset_id` off a grouped entry to link it, and the per-client text
  // is already in `summary_markdown`. The signal values live once, on the
  // top-level `assets` list — duplicating them per client is exactly the
  // weight that sinks the recipe's own forEach against the engine's
  // per-evaluation context-size budget (expressionEngine.ts) well under this
  // action's own `limit` cap; see the `limit` field below.
  const linkedAssetSchema = z.object({
    asset_id: withWorkflowPicker(uuidSchema, 'Asset id', 'asset'),
    name: z.string().nullable(),
    asset_tag: z.string().nullable(),
  });

  const matchedClientSchema = z.object({
    client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
    client_name: z.string().nullable(),
    count: z.number().int(),
    assets: z.array(linkedAssetSchema).describe('Id, name and tag — enough to link each device. Signal values are on the top-level `assets` list.'),
    summary_markdown: z.string().describe("Bulleted list of this client's matched devices, for a ticket body"),
  });

  const day = (value: string | null): string | null => (value ? value.slice(0, 10) : null);

  /**
   * The signals behind the match, as `field=value` pairs in a fixed order so
   * the text is stable run to run.
   *
   * Deliberately wordless. This text lands in a ticket body, and a ticket is
   * read on surfaces AlgaPSA translates into eleven locales — but it is
   * composed here on the workflow worker, which has no request locale, so
   * `getServerTranslation` would fall back to English however it were called
   * (see packages/auth/src/lib/localizeActionError.ts). English prose here
   * would reintroduce exactly what assetSignals.ts was refactored to remove:
   * hardcoded English showing through on every other locale. Naming the
   * output fields instead keeps the line language-neutral, and the tokens are
   * the ones the author already binds in the designer. An author who wants a
   * sentence in their own language composes it per device with compose_text
   * inside the forEach — only the array as a whole is beyond the expression
   * allowlist.
   */
  function summaryLine(asset: Omit<MatchedAsset, 'summary'>): string {
    const parts: string[] = [];
    if (asset.pending_patches !== null) parts.push(`pending_patches=${asset.pending_patches}`);
    if (asset.failed_patches !== null) parts.push(`failed_patches=${asset.failed_patches}`);
    if (asset.agent_status) parts.push(`agent_status=${asset.agent_status}`);
    if (asset.last_seen_at) parts.push(`last_seen_at=${day(asset.last_seen_at)}`);
    if (asset.last_reboot_at) parts.push(`last_reboot_at=${day(asset.last_reboot_at)}`);
    if (asset.warranty_end_date) parts.push(`warranty_end_date=${day(asset.warranty_end_date)}`);
    if (asset.warranty_days_remaining !== null) parts.push(`warranty_days_remaining=${asset.warranty_days_remaining}`);
    if (asset.disk_utilization_percent !== null) {
      parts.push(`disk_utilization_percent=${Math.round(asset.disk_utilization_percent)}`);
    }
    if (asset.antivirus_status) parts.push(`antivirus_status=${asset.antivirus_status}`);
    // Composed from the projected record, so a field the actor's read decision
    // redacts cannot reappear in the text this pastes into a ticket body.
    // Either label can be the redacted one; the asset id is the last resort.
    const head = asset.name && asset.asset_tag && asset.name !== asset.asset_tag
      ? `${asset.name} (${asset.asset_tag})`
      : asset.name ?? asset.asset_tag ?? asset.asset_id;
    return parts.length ? `${head} — ${parts.join(', ')}` : head;
  }

  const bulletList = (assets: MatchedAsset[]): string => assets.map((asset) => `- ${asset.summary}`).join('\n');

  registry.register({
    id: 'assets.find',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema.optional(), 'Client id — leave empty to search every client', 'client'),
      asset_type: z
        .string()
        .min(1)
        .optional()
        .describe('Asset type slug to restrict to, e.g. workstation or server. Leave empty for every type.'),
      rmm_managed: z
        .boolean()
        .optional()
        .describe('True restricts to devices with an RMM agent, false to devices without one. Leave empty for both.'),
      include_out_of_service: z
        .boolean()
        .default(false)
        .describe(
          'Include devices whose status is inactive or retired. Off by default: a retired device keeps its last reported patch counts, so a monthly run would otherwise raise work for hardware that has left the floor.'
        ),
      conditions: assetConditionsSchema
        .optional()
        .describe('Device conditions, all of which must hold. Leave empty to list every asset in scope.'),
      // 50, not a rounder-looking 100 or 500: a recipe built on this action's
      // own documented shape (forEach over `assets`, or forEach over
      // `clients` with a client's whole bucket in one body) hands the matched
      // devices back to the workflow engine as one evaluation context, and
      // that context is budgeted at 1MB per evaluation (MAX_INPUT_BYTES,
      // expressionEngine.ts).
      //
      // Measured by running both recipes through the real engine at rising
      // device counts, with the longest field values a fleet plausibly has
      // (FQDN names, renewal-coded tags, all nine signals set) and every match
      // on ONE client, which is the shape that sinks the per-client recipe's
      // inner forEach first: 76 devices still completes, 80 fails outright
      // mid-run. The flat recipe survives past 100. The binding ceiling is
      // therefore ~78 on the grouped shape, cap or no cap, and 50 keeps about
      // a third of the budget in hand for whatever else a longer-running
      // workflow has already saved to `vars`. The measurement is pinned in
      // assetFindMonthlyPatchRecipe.test.ts so raising this cap has to face it.
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .default(25)
        .describe('Maximum devices to return (hard cap 50 — the workflow engine cannot safely forEach over more in one run). When more match, truncated is true: narrow the conditions, or run one client at a time with client_id.'),
      on_not_found: withWorkflowNotFoundPolicy(
        z.enum(['return_empty', 'error']).default('return_empty'),
        'What to do when no device matches'
      ),
    }),
    outputSchema: z.object({
      assets: z.array(matchedAssetSchema),
      clients: z.array(matchedClientSchema).describe('The same devices grouped by client, for one ticket per client'),
      count: z.number().int(),
      truncated: z
        .boolean()
        .describe('True when more devices matched than were returned — raise the limit, narrow the conditions, or run one client at a time with client_id'),
      first_asset: matchedAssetSchema.nullable(),
      summary_markdown: z.string().describe('Bulleted list of every matched device, for a ticket body'),
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Find Assets',
      category: 'Business Operations',
      description: 'Select the devices matching a condition — pending patches, failed patches, agent status, stale check-in, reboot age, warranty, disk utilisation or antivirus status.',
    },
    examples: {
      minimal: {
        conditions: { pending_patches_at_least: 10 },
      },
    },
    handler: async (input, ctx) => withTenantTransaction(ctx, async (tx) => {
      await requirePermission(ctx, tx, { resource: 'asset', action: 'read' });

      const startedAt = Date.now();
      const limit = input.limit ?? 25;
      const now = new Date(ctx.nowIso());

      const candidateQuery = (after: AssetConditionCursor | null) => buildAssetConditionQuery({
        conn: tx.trx,
        tenant: tx.tenantId,
        now,
        after,
        conditions: input.conditions ?? null,
        scope: {
          client_id: input.client_id,
          asset_type: input.asset_type,
          rmm_managed: input.rmm_managed,
          include_out_of_service: input.include_out_of_service,
        },
      });

      // The signals this run's conditions were matched on. A device is only
      // reported to an actor who may read every signal that selected it:
      // nulling a redacted value but still filtering on it would report the
      // hidden value through the membership of the result.
      const matchedOn = Object.keys(input.conditions ?? {})
        .map((condition) => ASSET_CONDITION_SIGNAL_FIELDS[condition as keyof AssetConditions])
        .filter((field): field is NonNullable<typeof field> => Boolean(field));

      // Record-level asset authorization is decided per row, so which devices
      // the actor may see is not known until the candidates have been
      // authorized. Authorizing only the first `limit` rows would hand a
      // bundle-narrowed actor an empty list whenever their readable devices
      // sort late, so scan the ordered candidates in pages until the cap is
      // filled — bounded by ASSET_FIND_MAX_CANDIDATE_SCAN, because a workflow
      // step must not become a full-table walk just because the actor can read
      // almost nothing.
      //
      // The first page is one row past the cap, so an actor who may read
      // everything is still served by a single query whose extra row doubles
      // as the truncation probe: the statement this action always ran. Pages
      // after it resume from a cursor rather than an offset and double in
      // size, so an actor whose rules refuse most devices does not re-sort and
      // re-skip the whole matching set once per page.
      const authorization = await createAssetReadContextForActor(tx);
      const scanBound = Math.max(ASSET_FIND_MAX_CANDIDATE_SCAN, limit + 1);
      const readable: AssetConditionSignalRecord[] = [];
      let scanned = 0;
      let pageSize = limit + 1;
      let cursor: AssetConditionCursor | null = null;
      let candidatesRemain = true;
      let withheldByFieldPolicy = 0;

      while (readable.length <= limit && scanned < scanBound && candidatesRemain) {
        const take = Math.min(pageSize, scanBound - scanned);
        const page = (await candidateQuery(cursor).limit(take)) as unknown as AssetConditionRow[];
        scanned += page.length;
        candidatesRemain = page.length === take;
        if (page.length === 0) break;
        const last = page[page.length - 1];
        cursor = { name: last.name, asset_id: last.asset_id };
        pageSize = Math.min(ASSET_FIND_MAX_SCAN_PAGE, pageSize * 2);

        // One association query for the page, then one decision per row: the
        // decision carries both the verdict and the fields it redacts, and
        // both are applied before the row is described or counted.
        for (const { asset, redactedFields } of await authorizeReadableAssets(tx.trx, tx.tenantId, authorization, page)) {
          const projection = projectAssetConditionSignals({
            asset_id: asset.asset_id,
            name: asset.name ?? null,
            asset_tag: asset.asset_tag ?? null,
            client_id: asset.client_id ?? null,
            client_name: asset.client_name ?? null,
            asset_type: asset.asset_type ?? null,
            ...toAssetConditionSignals(asset, now),
          }, redactedFields);
          if (!projection || matchedOn.some((field) => !projection.readable(field))) {
            withheldByFieldPolicy += 1;
            continue;
          }
          readable.push(projection.record);
        }
      }

      // Either more readable devices than the cap, or candidates still unread
      // at the scan bound: both mean the caller is not seeing everything.
      const truncated = readable.length > limit || (candidatesRemain && scanned >= scanBound);
      const assets: MatchedAsset[] = readable
        .slice(0, limit)
        .map((record) => matchedAssetSchema.parse({ ...record, summary: summaryLine(record) }));

      if (assets.length === 0 && input.on_not_found === 'error') {
        throwActionError(ctx, {
          category: 'ActionError',
          code: 'NOT_FOUND',
          message: 'No assets matched the conditions',
        });
      }

      // Client order follows first appearance, so the grouped list keeps the
      // flat list's ordering rather than inventing a second one. A device
      // whose client the actor's read decision redacts cannot be put in a
      // per-client bucket — there is no client to raise a ticket against — so
      // it is reported in the flat list only.
      const grouped = new Map<string, MatchedAsset[]>();
      for (const asset of assets) {
        if (!asset.client_id) continue;
        const bucket = grouped.get(asset.client_id);
        if (bucket) bucket.push(asset);
        else grouped.set(asset.client_id, [asset]);
      }

      const clients = Array.from(grouped.entries()).map(([clientId, clientAssets]) => matchedClientSchema.parse({
        client_id: clientId,
        client_name: clientAssets[0].client_name,
        count: clientAssets.length,
        assets: clientAssets.map((asset) => ({ asset_id: asset.asset_id, name: asset.name, asset_tag: asset.asset_tag })),
        summary_markdown: bulletList(clientAssets),
      }));

      ctx.logger?.info('workflow_action:assets.find', {
        duration_ms: Date.now() - startedAt,
        conditions: Object.keys(input.conditions ?? {}),
        scoped_to_client: Boolean(input.client_id),
        asset_type: input.asset_type ?? null,
        rmm_managed: input.rmm_managed ?? null,
        include_out_of_service: input.include_out_of_service,
        // The gap between the two is what record-level authorization removed.
        candidates_scanned: scanned,
        // Of that gap, the devices a published rule allowed but whose identity
        // or matching signal it redacts: why a result can look short without
        // anything being wrong.
        withheld_by_field_policy: withheldByFieldPolicy,
        result_count: assets.length,
        client_count: clients.length,
        limit,
        truncated,
      });

      return {
        assets,
        clients,
        count: assets.length,
        truncated,
        first_asset: assets[0] ?? null,
        summary_markdown: bulletList(assets),
      };
    }),
  });

  // ---------------------------------------------------------------------------
  // assets.find_associated_tickets
  // Look up tickets associated with an asset. Resolves the asset by either its
  // Alga UUID or an external_id mapped via tenant_external_entity_mappings, then
  // joins asset_associations → tickets and returns the matching tickets.
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'assets.find_associated_tickets',
    version: 1,
    inputSchema: z
      .object({
        asset_id: uuidSchema.optional().describe('Alga asset UUID'),
        asset_tag: z.string().optional().describe('Alga asset_tag value (typically matches RMM device tag/hostname)'),
        external_id: z.string().optional().describe('External asset identifier (resolves via tenant_external_entity_mappings)'),
        integration_type: z
          .string()
          .optional()
          .describe('Integration type to scope the external_id lookup (e.g. inbound webhook slug). Required when external_id is used unless tenant has a single mapping per external_id.'),
        external_realm_id: z
          .string()
          .nullable()
          .optional()
          .describe('Optional realm scope used when external systems namespace IDs by realm/org'),
        relationship_type: z
          .enum(['affected', 'related', 'any'])
          .default('affected')
          .describe('Filter associations by relationship_type'),
        status_filter: z
          .enum(['open', 'closed', 'all'])
          .default('open')
          .describe('Filter resulting tickets by closed flag'),
        limit: z.number().int().positive().max(50).default(10).describe('Maximum number of tickets to return'),
        on_not_found: withWorkflowNotFoundPolicy(z.enum(['return_empty', 'error']).default('return_empty'), 'What to do when nothing is found'),
      })
      .refine((val) => Boolean(val.asset_id || val.asset_tag || val.external_id), {
        message: 'asset_id, asset_tag, or external_id is required',
      }),
    outputSchema: z.object({
      asset_id: uuidSchema.nullable(),
      tickets: z.array(associatedTicketSchema),
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Find Tickets for Asset',
      category: 'Business Operations',
      description: 'Return tickets associated with an asset, resolved by asset_id or external_id.',
    },
    examples: {
      minimal: {
        external_id: 'WL-WS-001',
        integration_type: 'workflow-webhook',
      },
    },
    handler: async (input, ctx) => withTenantTransaction(ctx, async (tx) => {
      await requirePermission(ctx, tx, { resource: 'asset', action: 'read' });
      await requirePermission(ctx, tx, { resource: 'ticket', action: 'read' });

      let resolvedAssetId: string | null = input.asset_id ?? null;

      if (!resolvedAssetId && input.asset_tag) {
        const asset = await tenantScopedTable(tx, 'assets')
          .where({ asset_tag: input.asset_tag })
          .first<{ asset_id: string }>('asset_id');
        resolvedAssetId = asset?.asset_id ?? null;
      }

      if (!resolvedAssetId && input.external_id) {
        const mappingQuery = tenantScopedTable(tx, 'tenant_external_entity_mappings')
          .where({
            alga_entity_type: 'asset',
            external_entity_id: input.external_id,
          });

        if (input.integration_type) {
          mappingQuery.andWhere('integration_type', input.integration_type);
        }

        if (input.external_realm_id !== undefined) {
          if (input.external_realm_id === null || input.external_realm_id === '') {
            mappingQuery.whereNull('external_realm_id');
          } else {
            mappingQuery.andWhere('external_realm_id', input.external_realm_id);
          }
        }

        const mapping = await mappingQuery
          .orderByRaw('external_realm_id IS NOT NULL ASC')
          .orderBy('updated_at', 'desc')
          .first<{ alga_entity_id: string }>('alga_entity_id');

        resolvedAssetId = mapping?.alga_entity_id ?? null;
      }

      if (!resolvedAssetId) {
        if (input.on_not_found === 'error') {
          throwActionError(ctx, {
            category: 'ActionError',
            code: 'NOT_FOUND',
            message: 'Asset could not be resolved from inputs',
          });
        }
        return { asset_id: null, tickets: [] };
      }

      // resolvedAssetId comes from tenant_external_entity_mappings.alga_entity_id which
      // is varchar(255); asset_associations.asset_id is uuid. Cast explicitly so the
      // join doesn't trip "operator does not exist: uuid = character varying".
      const db = tenantDb(tx.trx, tx.tenantId);
      const associationsQuery = db.table('asset_associations as aa');
      db.tenantJoin(associationsQuery, 'tickets as t', 't.ticket_id', 'aa.entity_id', {
        rootTenantColumn: 'aa.tenant',
      });
      associationsQuery
        .andWhereRaw('aa.asset_id = ?::uuid', [resolvedAssetId])
        .andWhere('aa.entity_type', 'ticket');

      if (input.relationship_type !== 'any') {
        associationsQuery.andWhere('aa.relationship_type', input.relationship_type);
      }

      if (input.status_filter === 'open') {
        associationsQuery.andWhere(function openOnly() {
          this.whereNull('t.closed_at').orWhere('t.is_closed', false);
        });
      } else if (input.status_filter === 'closed') {
        associationsQuery.andWhere(function closedOnly() {
          this.whereNotNull('t.closed_at').orWhere('t.is_closed', true);
        });
      }

      const rows = (await associationsQuery
        .select(
          't.ticket_id',
          't.ticket_number',
          't.title',
          't.status_id',
          't.is_closed',
          't.entered_at',
          't.updated_at',
          'aa.relationship_type as relationship_type',
        )
        .orderBy('t.updated_at', 'desc')
        .limit(input.limit ?? 10)) as unknown as Array<{
          ticket_id: string;
          ticket_number: string;
          title: string | null;
          status_id: string | null;
          is_closed: boolean | null;
          entered_at: Date | string | null;
          updated_at: Date | string | null;
          relationship_type: string;
        }>;

      if (rows.length === 0 && input.on_not_found === 'error') {
        throwActionError(ctx, {
          category: 'ActionError',
          code: 'NOT_FOUND',
          message: 'No associated tickets found for asset',
        });
      }

      const tickets = rows.map((row) => associatedTicketSchema.parse({
        ticket_id: row.ticket_id,
        ticket_number: row.ticket_number,
        title: row.title ?? null,
        status_id: row.status_id ?? null,
        is_closed: row.is_closed ?? null,
        entered_at: row.entered_at ? new Date(row.entered_at).toISOString() : null,
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        relationship_type: row.relationship_type,
      }));

      return { asset_id: resolvedAssetId, tickets };
    }),
  });
}
