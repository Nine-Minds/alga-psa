/**
 * assets.find is what makes "every month, ticket the devices with pending
 * updates" buildable, so this pins the three things a workflow author depends
 * on: the query is tenant- and scope-bound, the cap is honest about being a
 * cap, and the output can be fed to forEach / tickets.create / link_entities
 * without an expression function the allowlist does not have.
 *
 * The real tenantDb and the real condition module build the query here —
 * `recordingKnex` compiles it and hands back canned rows instead of opening a
 * connection, so the captured SQL is the SQL production runs.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingKnex, type CapturedKnexQuery } from '@alga-psa/db/testing';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const CLIENT_A = '33333333-3333-4333-8333-333333333333';
const CLIENT_B = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-12-07T12:00:00.000Z';

const state = vi.hoisted(() => ({
  actions: [] as any[],
  rows: [] as any[],
  captured: [] as CapturedKnexQuery[],
  denied: '',
  actor: { user_type: 'internal', client_id: null } as Record<string, unknown>,
  /** asset_ids record-level authorization refuses. */
  unreadable: new Set<string>(),
  /** Fields a published asset:read rule redacts, for every row. */
  redacted: [] as string[],
  /** Fields redacted for one asset_id only, overriding `redacted`. */
  redactedByAsset: {} as Record<string, string[]>,
  authorizedBatches: [] as string[][],
  /** When set, successive candidate pages come from here instead of `rows`. */
  pages: null as any[][] | null,
}));

vi.mock('../../../registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({ register: (action: any) => state.actions.push(action) }),
}));

// The maintenance actions have their own suite; registering them here would
// drag their ticket-creation dependencies into this one.
vi.mock('../assetMaintenance', () => ({ registerAssetMaintenanceActions: () => undefined }));

// The canonical asset read boundary. Only the kernel's decision is stubbed —
// which rows it allows and which fields it says to redact; applying those
// redactions is the real packages/authorization projector, reached through the
// shared condition module, so the field policy asserted below is the product's
// own and not a second implementation of it.
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async (_trx: unknown, tenant: string, user: unknown) => ({
    subject: { tenant, user },
    authorizationKernel: {},
    requestCache: {},
  })),
  authorizeReadableAssets: vi.fn(async (_trx: unknown, _tenant: string, _context: unknown, assets: any[]) => {
    state.authorizedBatches.push(assets.map((asset) => asset.asset_id));
    return assets.flatMap((asset, index) => state.unreadable.has(asset.asset_id)
      ? []
      : [{ asset, index, redactedFields: state.redactedByAsset[asset.asset_id] ?? state.redacted }]);
  }),
}));

vi.mock('../shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared')>()),
  withTenantTransaction: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({ tenantId: TENANT, actorUserId: ACTOR, workflowId: CLIENT_A, lineage: [], trx }),
  requirePermission: async (_ctx: unknown, _tx: unknown, permission: { resource: string; action: string }) => {
    if (`${permission.resource}:${permission.action}` === state.denied) {
      throw { category: 'ActionError', code: 'PERMISSION_DENIED', message: 'Permission denied' };
    }
  },
}));

// The actor lookup and the candidate read share one connection, so the canned
// response is chosen by the statement rather than by call order.
const trx = recordingKnex(state.captured, ({ sql }) => {
  if (/ from "users"/.test(sql)) return { rows: [state.actor], command: 'SELECT' };
  const rows = state.pages ? state.pages.shift() ?? [] : state.rows;
  return { rows, command: 'SELECT' };
}) as any;

import { createAssetReadContext } from '@alga-psa/authorization/assetReadAuthorization';
import { registerAssetActions } from '../assets';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const ctx = {
  tenantId: TENANT,
  runId: CLIENT_A,
  stepPath: 'root.steps[0]',
  idempotencyKey: 'test',
  attempt: 1,
  nowIso: () => NOW,
  env: {},
  logger,
} as any;

const row = (overrides: Record<string, unknown> = {}) => ({
  asset_id: '55555555-5555-4555-8555-555555555555',
  name: 'WS-001',
  asset_tag: 'WS-001',
  client_id: CLIENT_A,
  client_name: 'Acme',
  asset_type: 'workstation',
  agent_status: null,
  last_seen_at: null,
  warranty_end_date: null,
  pending_patches: null,
  failed_patches: null,
  last_reboot_at: null,
  antivirus_status: null,
  disk_usage: [],
  ...overrides,
});

async function find(input: Record<string, unknown> = {}) {
  const action = state.actions.find((candidate) => candidate.id === 'assets.find');
  if (!action) throw new Error('assets.find is not registered');
  const output = await action.handler(action.inputSchema.parse(input), ctx);
  return action.outputSchema.parse(output);
}

/** The candidate reads, without the actor lookup the read context needs. */
const candidateQueries = () => state.captured.filter((query) => / from "assets"/.test(query.sql));

describe('assets.find', () => {
  beforeAll(() => registerAssetActions());
  beforeEach(() => {
    vi.clearAllMocks();
    state.captured.length = 0;
    state.rows = [];
    state.denied = '';
    state.actor = { user_type: 'internal', client_id: null };
    state.unreadable = new Set();
    state.redacted = [];
    state.redactedByAsset = {};
    state.authorizedBatches = [];
    state.pages = null;
  });

  it('registers one discoverable read action under Business Operations', () => {
    const action = state.actions.find((candidate) => candidate.id === 'assets.find');
    expect(action).toMatchObject({
      version: 1,
      sideEffectful: false,
      idempotency: { mode: 'engineProvided' },
      ui: { label: 'Find Assets', category: 'Business Operations' },
    });
    expect(action.ui.description).toBeTruthy();
    expect(action.examples?.minimal).toBeTruthy();
  });

  it('binds the tenant, the client and every scope filter into one ordered query', async () => {
    state.rows = [row()];

    await find({
      client_id: CLIENT_B,
      asset_type: 'workstation',
      rmm_managed: true,
      conditions: { pending_patches_at_least: 10, agent_status: 'offline' },
      limit: 25,
    });

    // An actor who may read everything is served by a single candidate read.
    expect(candidateQueries()).toHaveLength(1);
    const { sql, bindings } = candidateQueries()[0];
    // Tenant scoping is the facade's, not the action's — but it must be there.
    expect(bindings).toContain(TENANT);
    expect(bindings).toContain(CLIENT_B);
    expect(bindings).toContain('workstation');
    expect(bindings).toContain(10);
    expect(bindings).toContain('offline');
    expect(sql).toContain('"assets"."rmm_provider" is not null');
    expect(sql).toContain('order by "assets"."name" asc, "assets"."asset_id" asc');
    // One row past the cap: that probe is how truncated is known.
    expect(bindings).toContain(26);
  });

  it('defaults to every client and every type when no scope is given', async () => {
    state.rows = [row()];

    await find({});

    const { sql, bindings } = candidateQueries()[0];
    expect(sql).not.toContain('"assets"."client_id" =');
    expect(sql).not.toContain('"assets"."asset_type" =');
    expect(sql).not.toContain('rmm_provider" is not null');
    expect(bindings).toContain(26);
  });

  it('reports a cap as a cap and drops the probe row', async () => {
    state.rows = [
      row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'A' }),
      row({ asset_id: '55555555-5555-4555-8555-555555555552', name: 'B' }),
      row({ asset_id: '55555555-5555-4555-8555-555555555553', name: 'C' }),
    ];

    const result = await find({ limit: 2 });

    expect(result.count).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.assets.map((asset) => asset.name)).toEqual(['A', 'B']);
    expect(result.first_asset?.name).toBe('A');
  });

  it('does not call an exact fill truncated', async () => {
    state.rows = [row({ asset_id: '55555555-5555-4555-8555-555555555551' }), row({ asset_id: '55555555-5555-4555-8555-555555555552' })];

    expect((await find({ limit: 2 })).truncated).toBe(false);
  });

  it('describes each match by the signals behind it', async () => {
    state.rows = [
      row({
        pending_patches: 14,
        failed_patches: 2,
        agent_status: 'offline',
        last_seen_at: '2026-11-01T08:30:00.000Z',
      }),
      row({
        asset_id: '55555555-5555-4555-8555-555555555556',
        name: 'Reception PC',
        asset_tag: 'WS-002',
        pending_patches: 3,
        disk_usage: [{ name: 'C:', total_gb: 500, utilization_percent: 91.2 }, { name: 'D:', total_gb: 1000 }],
      }),
    ];

    const result = await find({ conditions: { pending_patches_at_least: 1 } });

    expect(result.assets[0].summary)
      .toBe('WS-001 — pending_patches=14, failed_patches=2, agent_status=offline, last_seen_at=2026-11-01');
    expect(result.assets[1].summary).toBe('Reception PC (WS-002) — pending_patches=3, disk_utilization_percent=91');
    expect(result.assets[1].disk_utilization_percent).toBe(91.2);
    expect(result.summary_markdown).toBe(`- ${result.assets[0].summary}\n- ${result.assets[1].summary}`);
  });

  it('keeps the generated device text free of any one language', async () => {
    // This text lands in a ticket body, which is read on surfaces AlgaPSA
    // translates into eleven locales — but it is composed on the workflow
    // worker, which has no request locale, so English prose here would show
    // through untranslated everywhere. Field names, not words.
    state.rows = [
      row({ pending_patches: 14, failed_patches: 2, agent_status: 'offline', antivirus_status: 'at_risk' }),
      row({ asset_id: '55555555-5555-4555-8555-555555555556', warranty_end_date: '2026-11-07T12:00:00.000Z' }),
    ];

    const result = await find({});

    const fields = Object.keys(result.assets[0]);
    for (const asset of result.assets) {
      const [head, signals] = asset.summary.split(' — ');
      // The only free text is the device's own name and tag.
      expect(head).toBe(asset.name);
      // Everything else is `field=value`: no word that would need translating,
      // and every name is an output field the author already binds.
      for (const part of signals.split(', ')) {
        expect(part, part).toMatch(/^[a-z_]+=[^ ]+$/);
        expect(fields, part).toContain(part.split('=')[0]);
      }
    }
    expect(result.summary_markdown).toBe(result.assets.map((asset) => `- ${asset.summary}`).join('\n'));
  });

  it('reports a lapsed warranty as negative days remaining rather than a phrase', async () => {
    state.rows = [row({ warranty_end_date: '2026-11-07T12:00:00.000Z' })];

    const result = await find({ conditions: { warranty_ends_within_days: 30 } });

    expect(result.assets[0].warranty_days_remaining).toBe(-30);
    expect(result.assets[0].summary).toBe('WS-001 — warranty_end_date=2026-11-07, warranty_days_remaining=-30');
  });

  it('reports nothing for a device type with no extension row and no agent', async () => {
    // A printer has no workstation/server record, so every RMM signal is null
    // from the left joins — the row still describes itself.
    state.rows = [row({ name: 'Front desk printer', asset_tag: 'PR-001', asset_type: 'printer' })];

    const result = await find({});

    expect(result.assets[0]).toMatchObject({
      asset_type: 'printer',
      pending_patches: null,
      failed_patches: null,
      agent_status: null,
      last_seen_at: null,
      last_reboot_at: null,
      warranty_end_date: null,
      warranty_days_remaining: null,
      disk_utilization_percent: null,
      antivirus_status: null,
      summary: 'Front desk printer (PR-001)',
    });
  });

  it('groups the same assets by client so one ticket per client is buildable', async () => {
    state.rows = [
      row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'A', asset_tag: 'A', pending_patches: 4 }),
      row({ asset_id: '55555555-5555-4555-8555-555555555552', name: 'B', asset_tag: 'B', client_id: CLIENT_B, client_name: 'Globex', pending_patches: 7 }),
      row({ asset_id: '55555555-5555-4555-8555-555555555553', name: 'C', asset_tag: 'C', pending_patches: 9 }),
    ];

    const result = await find({ conditions: { pending_patches_at_least: 1 } });

    expect(result.clients).toHaveLength(2);
    // First appearance order, so the grouped list does not invent a second ordering.
    expect(result.clients.map((group) => group.client_id)).toEqual([CLIENT_A, CLIENT_B]);
    expect(result.clients[0]).toMatchObject({ client_name: 'Acme', count: 2 });
    expect(result.clients[0].assets.map((asset) => asset.name)).toEqual(['A', 'C']);
    // Link-only fields, not the full matched-asset record: duplicating every
    // signal value per client is exactly the weight that sinks this recipe's
    // own forEach against the workflow engine's per-evaluation context-size
    // budget well under this action's own `limit` cap.
    expect(result.clients[0].assets[0]).toEqual({
      asset_id: result.assets[0].asset_id,
      name: 'A',
      asset_tag: 'A',
    });
    expect(result.clients[0].summary_markdown).toBe('- A — pending_patches=4\n- C — pending_patches=9');
    expect(result.clients[1]).toMatchObject({ client_id: CLIENT_B, count: 1 });
    expect(result.clients[1].summary_markdown).toBe('- B — pending_patches=7');
  });

  it('returns an empty result rather than failing when nothing matches', async () => {
    const result = await find({ conditions: { has_failed_patches: true } });

    expect(result).toMatchObject({ assets: [], clients: [], count: 0, truncated: false, first_asset: null, summary_markdown: '' });
  });

  it('fails the step on an empty result only when asked to', async () => {
    await expect(find({ on_not_found: 'error' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses to read assets without asset:read', async () => {
    state.denied = 'asset:read';

    await expect(find({})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(state.captured).toHaveLength(0);
  });

  it('excludes devices the actor cannot read at record level', async () => {
    // asset:read is a coarse gate, not the asset read boundary: a bundle can
    // narrow it to the actor's own client, team or portfolio, and the asset UI
    // filters every row through the canonical rule. A lookup must deny
    // wherever the UI denies.
    const hidden = '55555555-5555-4555-8555-555555555552';
    state.rows = [
      row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'Mine', asset_tag: 'Mine' }),
      row({ asset_id: hidden, name: 'Not mine', asset_tag: 'Not mine', client_id: CLIENT_B, client_name: 'Globex' }),
    ];
    state.unreadable = new Set([hidden]);

    const result = await find({});

    expect(result.assets.map((asset) => asset.name)).toEqual(['Mine']);
    expect(result.count).toBe(1);
    // The hidden device must not survive anywhere in the output, including the
    // grouped shape and the text destined for a ticket body.
    expect(result.clients.map((group) => group.client_id)).toEqual([CLIENT_A]);
    expect(result.summary_markdown).not.toContain('Not mine');
    // Every candidate row was offered to the boundary, not just the first.
    expect(state.authorizedBatches).toEqual([[result.assets[0].asset_id, hidden]]);
  });

  it('builds the read context from the actor on the users row, not a hardcoded type', async () => {
    state.actor = { user_type: 'client', client_id: CLIENT_B };
    state.rows = [row()];

    await find({});

    expect(createAssetReadContext).toHaveBeenCalledWith(trx, TENANT, {
      user_id: ACTOR,
      user_type: 'client',
      clientId: CLIENT_B,
    });
  });

  it('keeps scanning past unreadable candidates rather than returning a short list', async () => {
    // A bundle-narrowed actor whose readable devices sort late would otherwise
    // get an empty list from a full first page.
    const page = (start: number, count: number) => Array.from({ length: count }, (_, index) => row({
      asset_id: `55555555-5555-4555-8555-5555555555${String(start + index).padStart(2, '0')}`,
      name: `A${start + index}`,
      asset_tag: `A${start + index}`,
    }));
    const first = page(10, 3);
    const second = page(20, 1);
    state.pages = [first, second];
    state.unreadable = new Set(first.map((candidate) => candidate.asset_id));

    const result = await find({ limit: 2 });

    expect(result.assets.map((asset) => asset.name)).toEqual(['A20']);
    expect(result.truncated).toBe(false);
    expect(candidateQueries()).toHaveLength(2);
    // The second page resumes from the last row of the first by key, not by
    // offset: an offset would make every page re-sort and re-skip the whole
    // matching set, which for an actor who can read almost nothing is the
    // entire tenant's devices once per page.
    expect(candidateQueries()[0].sql).not.toContain('offset');
    expect(candidateQueries()[1].sql).not.toContain('offset');
    expect(candidateQueries()[1].sql).toMatch(/\("assets"\."name", "assets"\."asset_id"\) > \(\$\d+, \$\d+::uuid\)/);
    expect(candidateQueries()[1].bindings).toContain(first[2].name);
    expect(candidateQueries()[1].bindings).toContain(first[2].asset_id);
  });

  it('grows the page only once a decision has actually refused rows', async () => {
    // The common case — an actor who may read everything — must still be one
    // statement of limit + 1 rows, and a narrowed one must reach the scan
    // bound in a couple of dozen statements rather than a hundred.
    const page = (start: number, count: number) => Array.from({ length: count }, (_, index) => row({
      asset_id: `55555555-5555-4555-8555-${String(start + index).padStart(12, '0')}`,
      name: `A${String(start + index).padStart(6, '0')}`,
      asset_tag: `A${start + index}`,
    }));
    const first = page(0, 3);
    state.pages = [first, page(100, 1)];
    state.unreadable = new Set(first.map((candidate) => candidate.asset_id));

    await find({ limit: 2 });

    const pageSizes = candidateQueries().map((query) => query.bindings[query.bindings.length - 1]);
    expect(pageSizes).toEqual([3, 6]);
  });

  it('logs the shape of the run without logging the matched devices', async () => {
    state.rows = [row({ pending_patches: 12 })];

    await find({ client_id: CLIENT_A, conditions: { pending_patches_at_least: 10 } });

    expect(logger.info).toHaveBeenCalledWith('workflow_action:assets.find', expect.objectContaining({
      conditions: ['pending_patches_at_least'],
      scoped_to_client: true,
      result_count: 1,
      client_count: 1,
      limit: 25,
      truncated: false,
      // The gap to result_count is what record-level authorization removed.
      candidates_scanned: 1,
    }));
  });

  it('caps the limit a workflow can ask for', async () => {
    // 50, not 500: past roughly that many devices on one client, the recipe's
    // own forEach exceeds the workflow engine's per-evaluation context-size
    // budget and the run fails outright — see the `limit` field's comment.
    const action = state.actions.find((candidate) => candidate.id === 'assets.find');
    expect(() => action.inputSchema.parse({ limit: 51 })).toThrow();
    expect(action.inputSchema.parse({}).limit).toBe(25);
  });

  it('leaves retired hardware out unless it is asked for', async () => {
    // A retired device keeps its last reported patch counts, so a monthly run
    // would otherwise raise work for hardware that has left the floor.
    state.rows = [row()];

    await find({});
    expect(candidateQueries()[0].sql).toContain('not exists (select 1 from "asset_statuses"');
    expect(candidateQueries()[0].bindings).toContain('archived');

    state.captured.length = 0;
    await find({ include_out_of_service: true });
    expect(candidateQueries()[0].sql).not.toContain('asset_statuses');
  });

  it('still selects devices on a status carried over from before the status registry', async () => {
    // The status-registry migration recorded every pre-existing free-text
    // `assets.status` value as a CUSTOM status of kind undeployable, so a
    // fleet whose live machines said "Deployed" would otherwise never be
    // selected by the monthly run at all. Only a builtin undeployable status,
    // or any archived one, counts as having left service.
    state.rows = [row()];

    await find({});

    const { sql, bindings } = candidateQueries()[0];
    // 'archived' excludes unconditionally; 'undeployable' only alongside is_builtin.
    expect(sql).toMatch(/"asset_statuses"\."kind" in \(\$\d+\) or \("asset_statuses"\."is_builtin" = \$\d+ and "asset_statuses"\."kind" in \(\$\d+, \$\d+\)\)/);
    expect(bindings.filter((binding) => binding === 'undeployable')).toHaveLength(1);
    const undeployableAt = bindings.indexOf('undeployable');
    expect(bindings[undeployableAt - 1]).toBe(true);
  });

  describe('field redaction', () => {
    // A read decision names the fields it redacts as well as the rows it
    // allows, and every other asset reader applies both: the MSP list projects
    // each row, GET /assets/{id}/summary nulls the derived values it can no
    // longer justify, tickets.find does the same for a ticket. An action whose
    // output is stored on the run record and pasted into a ticket body cannot
    // apply only half of it.
    it('nulls a redacted field and the values derived from it', async () => {
      state.rows = [row({
        warranty_end_date: '2027-03-07T12:00:00.000Z',
        failed_patches: 4,
        pending_patches: 11,
        agent_status: 'online',
      })];
      state.redacted = ['assets.warranty_end_date', 'values.extension_data.failed_patches'];

      const result = await find({});

      expect(result.assets[0]).toMatchObject({
        warranty_end_date: null,
        // Days remaining is the redacted date with arithmetic applied to it.
        warranty_days_remaining: null,
        failed_patches: null,
        // Untouched signals survive.
        pending_patches: 11,
        agent_status: 'online',
      });
      // The text destined for a ticket body is composed after projection.
      expect(result.assets[0].summary).toBe('WS-001 — pending_patches=11, agent_status=online');
      expect(result.summary_markdown).not.toContain('warranty');
      expect(result.clients[0].summary_markdown).not.toContain('failed_patches');
    });

    it('drops a device whose identity the decision hides', async () => {
      // Whole-asset suppression answers 404 at the REST boundary and is
      // dropped from the list, yet the decision itself is still "allowed".
      const hidden = '55555555-5555-4555-8555-555555555552';
      state.rows = [
        row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'Mine', asset_tag: 'Mine' }),
        row({ asset_id: hidden, name: 'Suppressed', asset_tag: 'Suppressed', client_id: CLIENT_B, client_name: 'Globex' }),
      ];
      state.redactedByAsset = { [hidden]: ['assets'] };

      const result = await find({});

      expect(result.assets.map((asset) => asset.name)).toEqual(['Mine']);
      expect(result.count).toBe(1);
      expect(result.clients.map((group) => group.client_id)).toEqual([CLIENT_A]);
      expect(result.summary_markdown).not.toContain('Suppressed');
    });

    it('does not select on a signal the actor may not read', async () => {
      // Nulling the value but keeping the row would report the hidden value
      // through the membership of the result: every device returned is one
      // whose failed-patch count is above zero.
      state.rows = [row({ failed_patches: 3 })];
      state.redacted = ['values.extension_data.failed_patches'];

      const result = await find({ conditions: { has_failed_patches: true } });

      expect(result).toMatchObject({ assets: [], clients: [], count: 0 });
      expect(logger.info).toHaveBeenCalledWith('workflow_action:assets.find', expect.objectContaining({
        // Not silent: the run records why the result is short.
        candidates_scanned: 1,
        withheld_by_field_policy: 1,
        result_count: 0,
      }));
    });

    it('still selects on signals that are readable', async () => {
      state.rows = [row({ pending_patches: 12, failed_patches: 3 })];
      state.redacted = ['values.extension_data.failed_patches'];

      const result = await find({ conditions: { pending_patches_at_least: 10 } });

      expect(result.count).toBe(1);
      expect(result.assets[0]).toMatchObject({ pending_patches: 12, failed_patches: null });
    });

    it('reports a device whose client is redacted in the flat list only', async () => {
      // There is no client to raise a per-client ticket against, but the
      // device is still linkable by id.
      state.rows = [row()];
      state.redacted = ['assets.client_id'];

      const result = await find({});

      expect(result.assets[0]).toMatchObject({ client_id: null, client_name: null, name: 'WS-001' });
      expect(result.clients).toEqual([]);
      expect(result.count).toBe(1);
    });

    it('falls back to the tag, then the id, when the name is redacted', async () => {
      state.rows = [row({ name: 'WS-001', asset_tag: 'NW-0001', pending_patches: 5 })];
      state.redacted = ['assets.name'];

      const result = await find({});

      expect(result.assets[0].name).toBeNull();
      expect(result.assets[0].summary).toBe('NW-0001 — pending_patches=5');
    });

    it('costs an unrestricted reader nothing', async () => {
      state.rows = [row({ pending_patches: 7 })];

      const result = await find({});

      expect(result.assets[0]).toMatchObject({ name: 'WS-001', pending_patches: 7, client_id: CLIENT_A });
    });
  });
});
