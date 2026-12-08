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
  assetConditionsSchema,
  buildAssetConditionQuery,
  toAssetConditionSignals,
  type AssetConditionRow,
  type AssetConditionSignals,
} from '../../../../lib/assets/assetConditions';
import { registerAssetMaintenanceActions } from './assetMaintenance';

function tenantScopedTable(
  tx: Pick<TenantTxContext, 'tenantId' | 'trx'>,
  table: string
): Knex.QueryBuilder {
  return tenantDb(tx.trx, tx.tenantId).table(table);
}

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
  const matchedAssetSchema = z.object({
    asset_id: withWorkflowPicker(uuidSchema, 'Asset id', 'asset'),
    name: z.string(),
    asset_tag: z.string(),
    client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
    client_name: z.string().nullable(),
    asset_type: z.string(),
    pending_patches: z.number().nullable(),
    failed_patches: z.number().nullable(),
    agent_status: z.string().nullable(),
    last_seen_at: isoDateTimeSchema.nullable(),
    last_reboot_at: isoDateTimeSchema.nullable(),
    warranty_end_date: isoDateTimeSchema.nullable(),
    warranty_days_remaining: z.number().nullable(),
    disk_utilization_percent: z.number().nullable(),
    antivirus_status: z.string().nullable(),
    summary: z.string().describe('One line naming the device and the signal values behind the match'),
  });

  type MatchedAsset = z.infer<typeof matchedAssetSchema>;

  const matchedClientSchema = z.object({
    client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
    client_name: z.string().nullable(),
    count: z.number().int(),
    assets: z.array(matchedAssetSchema),
    summary_markdown: z.string().describe("Bulleted list of this client's matched devices, for a ticket body"),
  });

  const day = (value: string | null): string | null => (value ? value.slice(0, 10) : null);

  /** The signals worth naming, in a fixed order so the text is stable run to run. */
  function summaryLine(asset: Omit<MatchedAsset, 'summary'>): string {
    const parts: string[] = [];
    if (asset.pending_patches !== null) parts.push(`${asset.pending_patches} pending patches`);
    if (asset.failed_patches !== null) parts.push(`${asset.failed_patches} failed patches`);
    if (asset.agent_status) parts.push(`agent ${asset.agent_status}`);
    if (asset.last_seen_at) parts.push(`last seen ${day(asset.last_seen_at)}`);
    if (asset.last_reboot_at) parts.push(`last reboot ${day(asset.last_reboot_at)}`);
    if (asset.warranty_days_remaining !== null) {
      parts.push(
        asset.warranty_days_remaining < 0
          ? `warranty expired ${Math.abs(asset.warranty_days_remaining)}d ago`
          : `warranty ends in ${asset.warranty_days_remaining}d`
      );
    }
    if (asset.disk_utilization_percent !== null) parts.push(`disk ${Math.round(asset.disk_utilization_percent)}% used`);
    if (asset.antivirus_status) parts.push(`antivirus ${asset.antivirus_status}`);
    const head = asset.name === asset.asset_tag ? asset.name : `${asset.name} (${asset.asset_tag})`;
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
      conditions: assetConditionsSchema
        .optional()
        .describe('Device conditions, all of which must hold. Leave empty to list every asset in scope.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .default(100)
        .describe('Maximum devices to return (hard cap 500). When more match, truncated is true.'),
      on_not_found: withWorkflowNotFoundPolicy(
        z.enum(['return_empty', 'error']).default('return_empty'),
        'What to do when no device matches'
      ),
    }),
    outputSchema: z.object({
      assets: z.array(matchedAssetSchema),
      clients: z.array(matchedClientSchema).describe('The same devices grouped by client, for one ticket per client'),
      count: z.number().int(),
      truncated: z.boolean().describe('True when more devices matched than the limit returned'),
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
      const limit = input.limit ?? 100;
      const now = new Date(ctx.nowIso());

      // One row past the cap tells truncation from an exact fill.
      const rows = (await buildAssetConditionQuery({
        conn: tx.trx,
        tenant: tx.tenantId,
        now,
        conditions: input.conditions ?? null,
        scope: {
          client_id: input.client_id,
          asset_type: input.asset_type,
          rmm_managed: input.rmm_managed,
        },
      }).limit(limit + 1)) as unknown as AssetConditionRow[];

      const truncated = rows.length > limit;
      const assets: MatchedAsset[] = rows.slice(0, limit).map((row) => {
        const signals: AssetConditionSignals = toAssetConditionSignals(row, now);
        const base = {
          asset_id: row.asset_id,
          name: row.name ?? '',
          asset_tag: row.asset_tag ?? '',
          client_id: row.client_id as string,
          client_name: row.client_name ?? null,
          asset_type: row.asset_type ?? '',
          ...signals,
        };
        return matchedAssetSchema.parse({ ...base, summary: summaryLine(base) });
      });

      if (assets.length === 0 && input.on_not_found === 'error') {
        throwActionError(ctx, {
          category: 'ActionError',
          code: 'NOT_FOUND',
          message: 'No assets matched the conditions',
        });
      }

      // Client order follows first appearance, so the grouped list keeps the
      // flat list's ordering rather than inventing a second one.
      const grouped = new Map<string, MatchedAsset[]>();
      for (const asset of assets) {
        const bucket = grouped.get(asset.client_id);
        if (bucket) bucket.push(asset);
        else grouped.set(asset.client_id, [asset]);
      }

      const clients = Array.from(grouped.entries()).map(([clientId, clientAssets]) => matchedClientSchema.parse({
        client_id: clientId,
        client_name: clientAssets[0].client_name,
        count: clientAssets.length,
        assets: clientAssets,
        summary_markdown: bulletList(clientAssets),
      }));

      ctx.logger?.info('workflow_action:assets.find', {
        duration_ms: Date.now() - startedAt,
        conditions: Object.keys(input.conditions ?? {}),
        scoped_to_client: Boolean(input.client_id),
        asset_type: input.asset_type ?? null,
        rmm_managed: input.rmm_managed ?? null,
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
