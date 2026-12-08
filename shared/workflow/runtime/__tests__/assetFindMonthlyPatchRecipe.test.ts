/**
 * The recipe assets.find exists for: "every month, ticket the devices with
 * pending updates". Both shapes of it are built here as real definitions,
 * published through the same validator the designer publishes with, and
 * simulated — so the end-to-end path is checked by the suite rather than by
 * eye. If a later change to the action's output breaks either recipe, this
 * fails instead of the customer's monthly run.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { registerDefaultNodes } from '../nodes/registerDefaultNodes';
import { getNodeTypeRegistry } from '../registries/nodeTypeRegistry';
import { getActionRegistryV2 } from '../registries/actionRegistry';
import { registerBusinessOperationsActionsV2 } from '../actions/registerBusinessOperationsActions';
import { validateWorkflowDefinition } from '../validation/publishValidation';
import { simulateWorkflowDefinition } from '../simulation/simulator';
import { workflowDefinitionSchema, type WorkflowDefinition } from '../types';

const CLIENT_A = '11111111-1111-4111-8111-111111111111';
const CLIENT_B = '22222222-2222-4222-8222-222222222222';
const BOARD = '33333333-3333-4333-8333-333333333333';
const PRIORITY = '44444444-4444-4444-8444-444444444444';
const ASSET_1 = '55555555-5555-4555-8555-555555555551';
const ASSET_2 = '55555555-5555-4555-8555-555555555552';
const ASSET_3 = '55555555-5555-4555-8555-555555555553';
const TICKET = '66666666-6666-4666-8666-666666666666';

/** The monthly trigger the whole recipe hangs off. */
const MONTHLY = { type: 'recurring' as const, cron: '0 7 1 * *', timezone: 'America/New_York' };

const findStep = {
  id: 'find-devices',
  type: 'action.call',
  config: {
    actionId: 'assets.find',
    version: 1,
    saveAs: 'found',
    inputMapping: {
      rmm_managed: true,
      conditions: { pending_patches_at_least: 10 },
      limit: 50,
    },
  },
};

/** One ticket for the whole fleet, with every matched device linked to it. */
const oneTicketRecipe: WorkflowDefinition = workflowDefinitionSchema.parse({
  id: 'wf-monthly-patch-single',
  version: 1,
  name: 'Monthly patch ticket',
  payloadSchemaRef: 'system:default',
  trigger: MONTHLY,
  steps: [
    findStep,
    {
      id: 'any-matches',
      type: 'control.if',
      condition: { $expr: 'found.count > 0' },
      then: [
        {
          id: 'create-ticket',
          type: 'action.call',
          config: {
            actionId: 'tickets.create',
            version: 1,
            saveAs: 'ticket',
            inputMapping: {
              client_id: CLIENT_A,
              board_id: BOARD,
              priority_id: PRIORITY,
              title: 'Devices with pending updates',
              description: { $expr: 'vars.found.summary_markdown' },
            },
          },
        },
        {
          id: 'link-each',
          type: 'control.forEach',
          items: { $expr: 'vars.found.assets' },
          itemVar: 'asset',
          body: [
            {
              id: 'link-asset',
              type: 'action.call',
              config: {
                actionId: 'tickets.link_entities',
                version: 1,
                inputMapping: {
                  ticket_id: { $expr: 'vars.ticket.ticket_id' },
                  entity_type: 'asset',
                  entity_id: { $expr: 'vars.asset.asset_id' },
                  link_type: 'affected',
                },
              },
            },
          ],
        },
      ],
    },
  ],
});

/** One ticket per client, from the grouped output. */
const perClientRecipe: WorkflowDefinition = workflowDefinitionSchema.parse({
  id: 'wf-monthly-patch-per-client',
  version: 1,
  name: 'Monthly patch ticket per client',
  payloadSchemaRef: 'system:default',
  trigger: MONTHLY,
  steps: [
    findStep,
    {
      id: 'per-client',
      type: 'control.forEach',
      items: { $expr: 'vars.found.clients' },
      itemVar: 'client_group',
      body: [
        {
          id: 'create-client-ticket',
          type: 'action.call',
          config: {
            actionId: 'tickets.create',
            version: 1,
            saveAs: 'ticket',
            inputMapping: {
              client_id: { $expr: 'vars.client_group.client_id' },
              board_id: BOARD,
              priority_id: PRIORITY,
              title: 'Devices with pending updates',
              description: { $expr: 'vars.client_group.summary_markdown' },
            },
          },
        },
        {
          id: 'link-client-assets',
          type: 'control.forEach',
          items: { $expr: 'vars.client_group.assets' },
          itemVar: 'asset',
          body: [
            {
              id: 'link-asset',
              type: 'action.call',
              config: {
                actionId: 'tickets.link_entities',
                version: 1,
                inputMapping: {
                  ticket_id: { $expr: 'vars.ticket.ticket_id' },
                  entity_type: 'asset',
                  entity_id: { $expr: 'vars.asset.asset_id' },
                  link_type: 'affected',
                },
              },
            },
          ],
        },
      ],
    },
  ],
});

const asset = (asset_id: string, name: string, clientId: string, clientName: string, pending: number) => ({
  asset_id,
  name,
  asset_tag: name,
  client_id: clientId,
  client_name: clientName,
  asset_type: 'workstation',
  pending_patches: pending,
  failed_patches: null,
  agent_status: 'online',
  last_seen_at: '2026-12-07T06:00:00.000Z',
  last_reboot_at: null,
  warranty_end_date: null,
  warranty_days_remaining: null,
  disk_utilization_percent: null,
  antivirus_status: null,
  summary: `${name} — ${pending} pending patches`,
});

const matched = [
  asset(ASSET_1, 'WS-001', CLIENT_A, 'Acme', 12),
  asset(ASSET_2, 'WS-002', CLIENT_A, 'Acme', 31),
  asset(ASSET_3, 'SV-001', CLIENT_B, 'Globex', 18),
];

const foundFixture = {
  assets: matched,
  clients: [
    {
      client_id: CLIENT_A,
      client_name: 'Acme',
      count: 2,
      assets: matched.slice(0, 2),
      summary_markdown: `- ${matched[0].summary}\n- ${matched[1].summary}`,
    },
    {
      client_id: CLIENT_B,
      client_name: 'Globex',
      count: 1,
      assets: [matched[2]],
      summary_markdown: `- ${matched[2].summary}`,
    },
  ],
  count: 3,
  truncated: false,
  first_asset: matched[0],
  summary_markdown: matched.map((entry) => `- ${entry.summary}`).join('\n'),
};

const fixtures = {
  'assets.find': foundFixture,
  'tickets.create': { ticket_id: TICKET, ticket_number: 'T-1', url: null, created_at: '2026-12-01T12:00:00.000Z' },
};

const callsTo = (result: Awaited<ReturnType<typeof simulateWorkflowDefinition>>, actionId: string) =>
  result.invocations.filter((invocation) => invocation.actionId === actionId);

describe('monthly pending-patch recipe built on assets.find', () => {
  beforeAll(() => {
    if (!getNodeTypeRegistry().get('action.call')) registerDefaultNodes();
    if (!getActionRegistryV2().get('assets.find', 1)) registerBusinessOperationsActionsV2();
  });

  it('publishes: recurring trigger → assets.find → condition on count → ticket → link each asset', () => {
    const validation = validateWorkflowDefinition(oneTicketRecipe);

    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
  });

  it('publishes the one-ticket-per-client shape from the grouped output', () => {
    const validation = validateWorkflowDefinition(perClientRecipe);

    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
  });

  it('runs the fleet-wide recipe: one ticket carrying the device list, one link per device', async () => {
    const result = await simulateWorkflowDefinition({ definition: oneTicketRecipe, fixtures });

    expect(result.errors).toEqual([]);
    expect(result.status).toBe('completed');

    const created = callsTo(result, 'tickets.create');
    expect(created).toHaveLength(1);
    // The ticket body is the action's own text: no expression function in the
    // allowlist can turn a list of devices into one.
    expect((created[0].input as any).description).toBe(foundFixture.summary_markdown);

    // tickets.link_entities takes one entity per call, so the loop is the link step.
    expect(callsTo(result, 'tickets.link_entities').map((call) => (call.input as any).entity_id))
      .toEqual([ASSET_1, ASSET_2, ASSET_3]);
    expect(callsTo(result, 'tickets.link_entities').every((call) => (call.input as any).entity_type === 'asset')).toBe(true);
    expect(callsTo(result, 'tickets.link_entities').every((call) => (call.input as any).ticket_id === TICKET)).toBe(true);
  });

  it('runs the per-client recipe: one ticket per client, each carrying only that client\'s devices', async () => {
    const result = await simulateWorkflowDefinition({ definition: perClientRecipe, fixtures });

    expect(result.errors).toEqual([]);
    expect(result.status).toBe('completed');

    const created = callsTo(result, 'tickets.create');
    expect(created.map((call) => (call.input as any).client_id)).toEqual([CLIENT_A, CLIENT_B]);
    expect(created.map((call) => (call.input as any).description)).toEqual([
      foundFixture.clients[0].summary_markdown,
      foundFixture.clients[1].summary_markdown,
    ]);
    expect(callsTo(result, 'tickets.link_entities').map((call) => (call.input as any).entity_id))
      .toEqual([ASSET_1, ASSET_2, ASSET_3]);
  });

  /**
   * The designer's "+ Set" opens a condition with an empty box for the author
   * to fill. Published with the box still empty, the run used to die on the
   * step with Zod's own sentence — "expected string to have >=1 characters" —
   * naming neither the condition nor the action. A condition that is set but
   * empty is refused here, before it can be saved against a monthly schedule.
   */
  it('refuses to publish a condition that was set and left empty, in words', () => {
    const blank = workflowDefinitionSchema.parse({
      ...oneTicketRecipe,
      id: 'wf-monthly-patch-blank-condition',
      steps: [
        {
          ...findStep,
          config: {
            ...findStep.config,
            inputMapping: { ...findStep.config.inputMapping, conditions: { antivirus_status: '' } },
          },
        },
        ...oneTicketRecipe.steps.slice(1),
      ],
    });

    const validation = validateWorkflowDefinition(blank);

    expect(validation.ok).toBe(false);
    expect(validation.errors).toHaveLength(1);
    expect(validation.errors[0]).toMatchObject({ code: 'EMPTY_LITERAL_VALUE', stepId: 'find-devices' });
    expect(validation.errors[0].message).toContain('inputMapping.conditions.antivirus_status');
    expect(validation.errors[0].message).toContain('set but empty');
    expect(validation.errors[0].message).not.toContain('characters');
  });

  it('creates no ticket on a month where nothing matches', async () => {
    const result = await simulateWorkflowDefinition({
      definition: oneTicketRecipe,
      fixtures: { ...fixtures, 'assets.find': { assets: [], clients: [], count: 0, truncated: false, first_asset: null, summary_markdown: '' } },
    });

    expect(result.status).toBe('completed');
    expect(callsTo(result, 'tickets.create')).toHaveLength(0);
    expect(callsTo(result, 'tickets.link_entities')).toHaveLength(0);
  });

  describe('at assets.find\'s own hard cap', () => {
    // assets.find's `limit` max is 50, chosen because the workflow engine
    // budgets each expression evaluation's context at 1MB (MAX_INPUT_BYTES,
    // expressionEngine.ts): past a certain number of devices on one client a
    // forEach over them fails the run outright, independent of the action's
    // own cap.
    //
    // Measured here against the real engine rather than estimated from the
    // byte walk, because the context the interpreter builds carries more than
    // the action's output: 76 devices still completes and 80 fails. So the cap
    // of 50 keeps roughly a third of the budget in hand, and raising it has to
    // answer the boundary case below.
    const fat = (index: number) => {
      const name = `DESKTOP-ACCOUNTING-${String(index).padStart(4, '0')}.corp.northwind-managed.local`;
      const tag = `NW-WS-ACCT-${String(index).padStart(4, '0')}-RENEWAL-2027`;
      const base = {
        asset_id: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
        name,
        asset_tag: tag,
        client_id: CLIENT_A,
        client_name: 'Northwind Managed IT Services, LLC',
        asset_type: 'workstation',
        pending_patches: 14,
        failed_patches: 2,
        agent_status: 'online',
        last_seen_at: '2026-12-07T06:00:00.000Z',
        last_reboot_at: '2026-10-07T06:00:00.000Z',
        warranty_end_date: '2027-03-07T06:00:00.000Z',
        warranty_days_remaining: 90,
        disk_utilization_percent: 93,
        antivirus_status: 'at_risk',
      };
      const signals = [
        `pending_patches=${base.pending_patches}`,
        `failed_patches=${base.failed_patches}`,
        `agent_status=${base.agent_status}`,
        `last_seen_at=2026-12-07`,
        `last_reboot_at=2026-10-07`,
        `warranty_end_date=2027-03-07`,
        `warranty_days_remaining=${base.warranty_days_remaining}`,
        `disk_utilization_percent=${base.disk_utilization_percent}`,
        `antivirus_status=${base.antivirus_status}`,
      ];
      return { ...base, summary: `${name} (${tag}) — ${signals.join(', ')}` };
    };

    /** `count` matched devices, all on one client — the heaviest shape. */
    const oneClientFixture = (count: number) => {
      const assets = Array.from({ length: count }, (_, index) => fat(index));
      const bullets = assets.map((a) => `- ${a.summary}`).join('\n');
      return {
        assets,
        // The grouped copy is lean (asset_id/name/asset_tag only) — the real
        // action never duplicates the full signal set per client.
        clients: [
          {
            client_id: CLIENT_A,
            client_name: 'Northwind Managed IT Services, LLC',
            count,
            assets: assets.map((a) => ({ asset_id: a.asset_id, name: a.name, asset_tag: a.asset_tag })),
            summary_markdown: bullets,
          },
        ],
        count,
        truncated: false,
        first_asset: assets[0],
        summary_markdown: bullets,
      };
    };

    const run = (definition: WorkflowDefinition, count: number) => simulateWorkflowDefinition({
      definition,
      fixtures: { ...fixtures, 'assets.find': oneClientFixture(count) },
      options: { maxForEachIterations: count },
    });

    it('runs the fleet-wide recipe for 50 devices on one client', async () => {
      const result = await run(oneTicketRecipe, 50);

      expect(result.errors).toEqual([]);
      expect(result.status).toBe('completed');
      expect(callsTo(result, 'tickets.link_entities')).toHaveLength(50);
    });

    it('runs the per-client recipe when the whole cap lands on one client', async () => {
      const result = await run(perClientRecipe, 50);

      expect(result.errors).toEqual([]);
      expect(result.status).toBe('completed');
      expect(callsTo(result, 'tickets.create')).toHaveLength(1);
      expect(callsTo(result, 'tickets.link_entities')).toHaveLength(50);
    });

    it('still runs at 76 devices on one client, and fails the engine at 80', async () => {
      // The measurement the cap rests on. The grouped shape is the binding
      // one: its inner forEach evaluates with the client's whole bucket in
      // scope. If a change to the output makes this pass at 80 the cap can
      // rise; if it starts failing at 76 the cap has to fall.
      expect((await run(perClientRecipe, 76)).status).toBe('completed');

      const over = await run(perClientRecipe, 80);
      expect(over.status).toBe('failed');
      expect(over.errors[0]?.message).toContain('Expression input exceeded max size');
    });

    it('is the grouped shape that binds — the flat list carries past 100', async () => {
      const result = await run(oneTicketRecipe, 100);

      expect(result.status).toBe('completed');
      expect(callsTo(result, 'tickets.link_entities')).toHaveLength(100);
    });
  });
});
