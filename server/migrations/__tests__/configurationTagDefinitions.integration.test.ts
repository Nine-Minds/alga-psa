import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const migration = createRequire(import.meta.url)('../20261227090000_bind_configuration_tag_definitions.cjs');
let db: Knex;

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ recreate: false });
}, 120_000);

afterAll(async () => db?.destroy());

it('binds scoped configuration tags and leaves published version JSON intact', async () => {
  const trx = await db.transaction();
  try {
    // Shadow the migrated tables with isolated copies of the pre-migration shapes.
    await trx.raw(`
      CREATE TEMP TABLE tenants (tenant uuid PRIMARY KEY);
      CREATE TEMP TABLE tag_definitions (
        tenant uuid, tag_id uuid DEFAULT gen_random_uuid(), tagged_type text, tag_text text,
        background_color text, text_color text, UNIQUE (tenant, tagged_type, tag_text)
      );
      CREATE TEMP TABLE tag_mappings (tenant uuid, tag_id uuid, mapping_id uuid, created_at timestamp, created_by uuid);
      CREATE TEMP TABLE tag_references (
        tenant uuid, tag_id uuid, referrer_type text, referrer_id uuid,
        PRIMARY KEY (tenant, tag_id, referrer_type, referrer_id)
      );
      CREATE TEMP TABLE ticket_templates (tenant uuid, template_id uuid, tags jsonb, created_by uuid);
      CREATE TEMP TABLE recurring_ticket_definitions (tenant uuid, definition_id uuid, tags jsonb, created_by uuid);
      CREATE TEMP TABLE workflow_definitions (tenant uuid, workflow_id uuid, draft_definition jsonb, created_by uuid);
      CREATE TEMP TABLE workflow_definition_versions (tenant uuid, version_id uuid, definition_json jsonb, published_by uuid);
      CREATE TEMP TABLE webhooks (tenant uuid, webhook_id uuid, event_filter jsonb, event_types text[], created_by_user_id uuid);
    `);
    const tenant = randomUUID();
    const other = randomUUID();
    const actor = randomUUID();
    const ticketTag = randomUUID();
    const contactTag = randomUUID();
    const otherTag = randomUUID();
    await trx('tenants').insert([{ tenant }, { tenant: other }]);
    await trx('tag_definitions').insert([
      { tenant, tag_id: ticketTag, tagged_type: 'ticket', tag_text: 'Priority', background_color: '#123456', text_color: '#FFFFFF' },
      { tenant, tag_id: contactTag, tagged_type: 'contact', tag_text: 'Priority', background_color: null, text_color: null },
      { tenant: other, tag_id: otherTag, tagged_type: 'ticket', tag_text: 'Priority', background_color: null, text_color: null },
    ]);
    await trx('tag_mappings').insert({ tenant, tag_id: ticketTag, mapping_id: randomUUID(), created_by: actor });
    const template = randomUUID();
    const otherTemplate = randomUUID();
    const schedule = randomUUID();
    const workflow = randomUUID();
    const version = randomUUID();
    const webhook = randomUUID();
    const expression = { $expr: 'payload.tag' };
    const definition = { steps: [{ type: 'control.tryCatch', try: [{
      type: 'action.call', config: { actionId: 'contacts.search', inputMapping: { filters: { tags: ['Priority', expression] } } },
    }] }] };
    await trx('ticket_templates').insert([
      { tenant, template_id: template, created_by: actor, tags: JSON.stringify(['Priority', ' New ', 'New', '', null, 12]) },
      { tenant: other, template_id: otherTemplate, created_by: null, tags: JSON.stringify(['Priority']) },
    ]);
    await trx('recurring_ticket_definitions').insert({ tenant, definition_id: schedule, tags: JSON.stringify(['Priority']), created_by: actor });
    await trx('workflow_definitions').insert({ tenant, workflow_id: workflow, draft_definition: definition });
    await trx('workflow_definition_versions').insert({ tenant, version_id: version, definition_json: definition });
    await trx('webhooks').insert({
      tenant, webhook_id: webhook, event_filter: { tags: ['PRIORITY'] }, event_types: ['ticket.created'], created_by_user_id: actor,
    });

    await migration.up(trx);
    const newTag = await trx('tag_definitions').where({ tenant, tag_text: 'New', tagged_type: 'ticket' }).first();
    expect(newTag).toMatchObject({ created_by: actor, text_color: '#2C3E50' });
    expect(await trx('tag_definitions').where({ tenant, tag_id: ticketTag }).first()).toMatchObject({
      tag_id: ticketTag, created_by: actor, background_color: '#123456', text_color: '#FFFFFF',
    });
    expect((await trx('ticket_templates').where({ template_id: template }).first()).tags).toEqual([ticketTag, newTag.tag_id]);
    expect((await trx('ticket_templates').where({ template_id: otherTemplate }).first()).tags).toEqual([otherTag]);
    expect((await trx('recurring_ticket_definitions').where({ definition_id: schedule }).first()).tags).toEqual([ticketTag]);
    const published = await trx('workflow_definition_versions').where({ version_id: version }).first();
    expect(published.definition_json).toEqual(definition);
    expect(Object.values(published.legacy_tag_bindings.by_literal)).toEqual([{ tag_ids: { contact: contactTag } }]);
    const draft = await trx('workflow_definitions').where({ workflow_id: workflow }).first();
    expect(draft.draft_definition.steps[0].try[0].config.inputMapping.filters.tags)
      .toEqual([{ tag_ids: { contact: contactTag } }, expression]);
    const comparison = await trx.raw(
      "SELECT md5((?::jsonb - 'id' - 'version')::text) = ? AS unchanged",
      [JSON.stringify(draft.draft_definition), published.legacy_tag_bindings.draft_comparison_digest],
    );
    expect(comparison.rows[0].unchanged).toBe(true);
    const { bindLegacyWorkflowTags } = await import('../../../shared/workflow/runtime/actions/workflowTagMappings');
    const { resolveInputMapping } = await import('../../../shared/workflow/runtime/utils/mappingResolver');
    const config = published.definition_json.steps[0].try[0].config;
    const resolved = await resolveInputMapping(
      bindLegacyWorkflowTags(config.actionId, config.inputMapping, published.legacy_tag_bindings.by_literal),
      { expressionContext: { payload: { tag: 'Priority' }, vars: {}, meta: {} } },
    );
    // A dynamic value equal to the original label remains a text input.
    expect(resolved?.filters).toEqual({ tags: [{ tag_ids: { contact: contactTag } }, 'Priority'] });
    expect(await trx('tag_references').where({ tenant, tag_id: ticketTag }).pluck('referrer_id'))
      .toEqual(expect.arrayContaining([template, schedule, webhook]));
    expect(await trx('tag_references').where({ tenant, tag_id: contactTag }).pluck('referrer_id'))
      .toEqual(expect.arrayContaining([workflow, version]));

    await migration.down(trx);
    expect((await trx('ticket_templates').where({ template_id: template }).first()).tags).toEqual(['Priority', 'New']);
    expect((await trx('workflow_definition_versions').where({ version_id: version }).first()).definition_json).toEqual(definition);
    expect(await trx('tag_references')).toHaveLength(0);
  } finally {
    await trx.rollback();
  }
});

it('retains version references across draft edits and rolls back a failed workflow write', async () => {
  const { tenantDb } = await import('@alga-psa/db');
  const { default: DraftModel } = await import('../../../shared/workflow/persistence/workflowDefinitionModelV2');
  const { default: VersionModel } = await import('../../../shared/workflow/persistence/workflowDefinitionVersionModelV2');
  const { default: TagDefinition } = await import('@alga-psa/tags/models/tagDefinition');
  const { createTenant, createUser } = await import('../../test-utils/testDataFactory');
  const trx = await db.transaction();
  try {
    const tenant = await createTenant(trx, 'Workflow tag references');
    const otherTenant = await createTenant(trx, 'Other workflow tenant');
    const actor = await createUser(trx, tenant);
    const scoped = tenantDb(trx, tenant);
    const workflowId = randomUUID();
    const wrongId = randomUUID();
    const otherId = randomUUID();
    const expression = { $expr: 'payload.dynamicTag' };
    const makeDefinition = (tags: unknown[]) => ({ steps: [{
      id: 'tag', type: 'action.call',
      config: { actionId: 'clients.add_tag', version: 1, inputMapping: { tags } },
    }] });
    await scoped.table('tag_definitions').insert({ tenant, tag_id: wrongId, tagged_type: 'contact', tag_text: 'Priority' });
    await tenantDb(trx, otherTenant).table('tag_definitions').insert({
      tenant: otherTenant, tag_id: otherId, tagged_type: 'client', tag_text: 'Priority',
    });
    const draft = await DraftModel.create(trx, tenant, {
      workflow_id: workflowId, name: 'Workflow with tags', payload_schema_ref: 'test',
      status: 'draft', draft_version: 1, draft_definition: makeDefinition(['Priority', expression]),
      created_by: actor,
    });
    const tags = (draft.draft_definition as ReturnType<typeof makeDefinition>).steps[0].config.inputMapping.tags;
    const tagId = (tags[0] as { tag_ids: { client: string } }).tag_ids.client;
    expect(tags).toEqual([{ tag_ids: { client: tagId } }, expression]);
    const version = await VersionModel.create(trx, {
      tenant, workflow_id: workflowId, version: 1, definition_json: draft.draft_definition, published_by: actor,
    });

    for (const invalidId of [wrongId, otherId]) {
      await expect(trx.transaction(async (savepoint) => DraftModel.update(savepoint, tenant, workflowId, {
        draft_definition: makeDefinition(['Should roll back', { tag_ids: { client: invalidId } }]),
      }))).rejects.toThrow(/invalid client tag definition id/i);
      expect(await scoped.table('tag_definitions').where({ tag_text: 'Should roll back' })).toHaveLength(0);
    }
    expect((await DraftModel.getById(trx, tenant, workflowId))?.draft_definition).toEqual(draft.draft_definition);

    const mappingId = randomUUID();
    await scoped.table('tag_definitions').where({ tag_id: tagId }).update({
      tag_text: 'Renamed priority', background_color: '#123456', text_color: '#FFFFFF',
    });
    await scoped.table('tag_mappings').insert({
      tenant, mapping_id: mappingId, tag_id: tagId, tagged_type: 'client', tagged_id: randomUUID(), created_by: actor,
    });
    await scoped.table('tag_mappings').where({ mapping_id: mappingId }).del();
    expect(await TagDefinition.deleteOrphaned(trx, tenant, [tagId])).toBe(0);
    await DraftModel.update(trx, tenant, workflowId, { draft_definition: makeDefinition([]) });
    expect(await scoped.table('tag_references').where({ tag_id: tagId }).pluck('referrer_id')).toEqual([version.version_id]);
    expect(await scoped.table('tag_definitions').where({ tag_id: tagId }).first()).toMatchObject({
      tag_id: tagId, tag_text: 'Renamed priority', background_color: '#123456', text_color: '#FFFFFF', created_by: actor,
    });
    const { exportWorkflowTagSelections, writeWorkflowTagReferences } = await import('../../../shared/workflow/persistence/workflowTagReferences');
    expect(await exportWorkflowTagSelections(trx, tenant, version.definition_json))
      .toEqual(makeDefinition(['Renamed priority', expression]));
    await scoped.table('workflow_definition_versions').where({ version_id: version.version_id }).del();
    await writeWorkflowTagReferences(trx, tenant, 'workflow_version', version.version_id, null);
    expect(await scoped.table('tag_definitions').where({ tag_id: tagId })).toHaveLength(0);
  } finally {
    await trx.rollback();
  }
});
