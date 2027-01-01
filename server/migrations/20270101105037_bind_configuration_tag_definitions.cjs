'use strict';

const { tenantDb } = require('./utils/tenantDb.cjs');

const TICKET_CONFIGS = [
  ['ticket_templates', 'template_id', 'ticket_template'],
  ['recurring_ticket_definitions', 'definition_id', 'recurring_ticket_definition'],
];
const GENERIC_TAG_TYPES = ['ticket', 'client', 'contact', 'project_task', 'document', 'knowledge_base_article', 'opportunity'];
const WORKFLOW_TAG_TYPES = {
  'clients.create': ['client'],
  'clients.search': ['client'],
  'contacts.create': ['contact'],
  'projects.search_tasks': ['project_task'],
  'tickets.update_fields': ['ticket'],
  'tags.add': GENERIC_TAG_TYPES,
  'tags.remove': GENERIC_TAG_TYPES,
  'clients.add_tag': ['client'],
  'contacts.add_tag': ['contact'],
  'contacts.search': ['contact'],
  'projects.add_tag': ['project'],
  'projects.add_task_tag': ['project_task'],
  'crm.tag_activity': ['ticket', 'contact', 'client'],
  'tickets.create': ['ticket'],
};

const asArray = (value) => Array.isArray(value) ? value : [];
const tagTexts = (values) => [...new Set(asArray(values)
  .filter((value) => typeof value === 'string').map((value) => value.trim()).filter(Boolean))];

function tagColors(text) {
  // Match shared/models/tagModel.ts's default 70% saturation and 85% lightness.
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = text.charCodeAt(i) + ((hash << 5) - hash);
  const hue = Math.abs(hash) % 360;
  const channel = (n) => {
    const k = (n + hue / 30) % 12;
    const value = 0.85 - 0.105 * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * value).toString(16).padStart(2, '0');
  };
  return { background_color: `#${channel(0)}${channel(8)}${channel(4)}`.toUpperCase(), text_color: '#2C3E50' };
}

async function getDefinition(db, tenant, tagged_type, tag_text, created_by) {
  const key = { tagged_type, tag_text };
  const found = await db.table('tag_definitions').where(key).first('tag_id');
  if (found) return found.tag_id;
  await db.table('tag_definitions').insert({ tenant, ...key, ...tagColors(tag_text), created_by })
    .onConflict(['tenant', 'tag_text', 'tagged_type']).ignore();
  return (await db.table('tag_definitions').where(key).first('tag_id')).tag_id;
}

async function insertReferences(db, tenant, referrer_type, referrer_id, ids) {
  const rows = [...new Set(ids)].map((tag_id) => ({ tenant, tag_id, referrer_type, referrer_id }));
  if (rows.length) {
    await db.table('tag_references').insert(rows)
      .onConflict(['tenant', 'tag_id', 'referrer_type', 'referrer_id']).ignore();
  }
}

// Freeze the action and branch paths as they existed at migration time.
async function visitWorkflowTags(steps, rewrite) {
  for (const step of asArray(steps)) {
    if (!step || typeof step !== 'object') continue;
    if (step.type !== 'action.call') {
      for (const branch of ['then', 'else', 'body', 'try', 'catch']) {
        await visitWorkflowTags(step[branch], rewrite);
      }
      continue;
    }
    const { actionId, inputMapping } = step.config ?? {};
    if (!Object.hasOwn(WORKFLOW_TAG_TYPES, actionId) || !inputMapping) continue;
    const container = ['clients.search', 'contacts.search', 'projects.search_tasks'].includes(actionId)
      ? 'filters'
      : actionId === 'tickets.update_fields' ? 'patch' : null;
    const mapping = container ? inputMapping[container] : inputMapping;
    if (mapping?.$expr === undefined && mapping?.$secret === undefined && Array.isArray(mapping?.tags)) {
      const tags = [];
      for (const value of mapping.tags) tags.push(await rewrite(actionId, value, inputMapping));
      mapping.tags = tags;
    }
  }
}

async function bindWorkflow(db, tenant, definition, actor) {
  const bindings = {};
  const ids = new Set();
  await visitWorkflowTags(definition?.steps, async (actionId, value, mapping) => {
    if (typeof value !== 'string' || !value.trim()) return value;
    // Invalid write literals already failed runtime validation. Leave them as text.
    if (['crm.tag_activity', 'tags.add', 'tickets.update_fields'].includes(actionId) && (value.trim().length > 50
      || !/^[a-zA-Z0-9\-_\s!@#$%^&*()+=\][{};':",./<>?]+$/.test(value.trim()))) return value;
    const generic = actionId === 'tags.add' || actionId === 'tags.remove';
    const types = generic && typeof mapping.entity_type === 'string'
      ? GENERIC_TAG_TYPES.filter((type) => type === mapping.entity_type)
      : WORKFLOW_TAG_TYPES[actionId];
    if (!types.length) return value;
    const key = JSON.stringify(generic ? [actionId, value, types] : [actionId, value]);
    if (!bindings[key]) {
      const tag_ids = {};
      for (const type of types) {
        const label = value.trim();
        const definitions = generic || actionId === 'tickets.update_fields'
          ? await db.table('tag_definitions').where({ tagged_type: type }).orderBy('tag_text').select('tag_id', 'tag_text')
          : [];
        const existing = definitions.reverse().find((tag) => tag.tag_text.toLowerCase() === label.toLowerCase());
        const id = existing?.tag_id ?? await getDefinition(db, tenant, type, label, actor);
        tag_ids[type] = id;
        ids.add(id);
      }
      bindings[key] = { tag_ids };
    }
    return bindings[key];
  });
  return { bindings, ids };
}

async function bindWebhook(db, tenant, row) {
  const filter = row.event_filter;
  const names = [...new Set(asArray(filter?.tags).filter((name) => typeof name === 'string' && name.length)
    .map((name) => name.toLowerCase()))];
  if (!names.length) return;
  const scope = asArray(filter.entity_types);
  const types = new Set(asArray(row.event_types).flatMap((event) => {
    const entity = event.split('.')[0];
    if (scope.length && !scope.includes(entity)) return [];
    if (event.startsWith('project.task.')) return ['project_task'];
    return ['ticket', 'project', 'client', 'contact'].includes(entity) ? [entity] : [];
  }));
  const tag_bindings = {};
  for (const type of types) {
    const definitions = await db.table('tag_definitions').where({ tagged_type: type }).select('tag_id', 'tag_text');
    for (const name of names) {
      tag_bindings[JSON.stringify([type, name])] = definitions
        .filter((tag) => tag.tag_text.toLowerCase() === name).map((tag) => tag.tag_id);
    }
  }
  await db.table('webhooks').where({ webhook_id: row.webhook_id }).update({ event_filter: { ...filter, tag_bindings } });
  await insertReferences(db, tenant, 'webhook_tag_filter', row.webhook_id, Object.values(tag_bindings).flat());
}

async function forEachRow(db, table, key, select, visit) {
  let cursor;
  while (true) {
    const query = db.table(table).orderBy(key).limit(100).select(key, ...select);
    if (cursor) query.where(key, '>', cursor);
    const rows = await query;
    if (!rows.length) return;
    for (const row of rows) await visit(row);
    cursor = rows.at(-1)[key];
  }
}

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE tag_definitions ADD COLUMN IF NOT EXISTS created_by uuid');
  await knex.raw('ALTER TABLE workflow_definition_versions ADD COLUMN IF NOT EXISTS legacy_tag_bindings jsonb');

  const tenants = await tenantDb(knex, '__migration__').unscoped('tenants', 'Enumerate tenants for tag configuration migration').pluck('tenant');
  for (const tenant of tenants) {
    const db = tenantDb(knex, tenant);
    let lastCreatorTagId;
    while (true) {
      const creatorsQuery = db.table('tag_mappings').whereNotNull('created_by')
        .distinctOn('tag_id').orderBy('tag_id').orderBy('created_at').orderBy('mapping_id')
        .limit(100).select('tag_id', 'created_by');
      if (lastCreatorTagId) creatorsQuery.where('tag_id', '>', lastCreatorTagId);
      const creators = await creatorsQuery;
      if (!creators.length) break;
      for (const { tag_id, created_by } of creators) {
        await db.table('tag_definitions').where({ tag_id }).whereNull('created_by').update({ created_by });
      }
      lastCreatorTagId = creators.at(-1).tag_id;
    }

    for (const [table, key, type] of TICKET_CONFIGS) {
      await forEachRow(db, table, key, ['tags', 'created_by'], async (row) => {
        const ids = [];
        for (const text of tagTexts(row.tags)) {
          ids.push(await getDefinition(db, tenant, 'ticket', text, row.created_by));
        }
        // migration-lint: allow UNRESOLVED - table is one of the literal ticket configuration tables above, written by tenant and primary key
        await db.table(table).where(key, row[key]).update({ tags: JSON.stringify([...new Set(ids)]) });
        await insertReferences(db, tenant, type, row[key], ids);
      });
    }

    await forEachRow(db, 'workflow_definitions', 'workflow_id', ['draft_definition', 'created_by'], async (row) => {
      const { ids } = await bindWorkflow(db, tenant, row.draft_definition, row.created_by);
      if (!ids.size) return;
      await db.table('workflow_definitions').where({ workflow_id: row.workflow_id }).update({ draft_definition: row.draft_definition });
      await insertReferences(db, tenant, 'workflow_draft', row.workflow_id, ids);
    });

    await forEachRow(db, 'workflow_definition_versions', 'version_id', ['definition_json', 'published_by'], async (row) => {
      // A run may have pinned the hash of definition_json. Only persist the separate bindings.
      const { bindings, ids } = await bindWorkflow(db, tenant, row.definition_json, row.published_by);
      if (!ids.size) return;
      // Compare migrated drafts with the equivalent published inputs in the designer.
      // This digest is only a draft-change indicator. Executions still hash the original version JSON.
      const { rows: [{ digest }] } = await knex.raw(
        "SELECT md5((?::jsonb - 'id' - 'version')::text) AS digest",
        [JSON.stringify(row.definition_json)],
      );
      await db.table('workflow_definition_versions').where({ version_id: row.version_id }).update({
        legacy_tag_bindings: { by_literal: bindings, draft_comparison_digest: digest },
      });
      await insertReferences(db, tenant, 'workflow_version', row.version_id, ids);
    });

    await forEachRow(db, 'webhooks', 'webhook_id', ['event_filter', 'event_types', 'created_by_user_id'],
      (row) => bindWebhook(db, tenant, row));
  }
};

exports.down = async function down(knex) {
  // Once a new version contains IDs, rolling back the runtime would break it.
  // Refuse the rollback before changing any data. Restore a pre-upgrade backup
  // or use a forward fix if those immutable versions must remain executable.
  const tenants = await tenantDb(knex, '__migration__').unscoped('tenants', 'Enumerate tenants for tag configuration migration').pluck('tenant');
  for (const tenant of tenants) {
    const db = tenantDb(knex, tenant);
    await forEachRow(db, 'workflow_definition_versions', 'version_id', ['definition_json'], async (row) => {
      await visitWorkflowTags(row.definition_json?.steps, async (_action, value) => {
        if (value?.tag_ids) throw new Error('Cannot roll back tag references while a published workflow uses definition IDs');
        return value;
      });
    });
  }
  for (const tenant of tenants) {
    const db = tenantDb(knex, tenant);
    const definitions = await db.table('tag_definitions').select('tag_id', 'tag_text');
    const names = new Map(definitions.map((tag) => [tag.tag_id, tag.tag_text]));
    for (const [table, key] of TICKET_CONFIGS) {
      await forEachRow(db, table, key, ['tags'], async (row) => {
        await db.table(table).where(key, row[key])
          .update({ tags: JSON.stringify(asArray(row.tags).flatMap((id) => names.has(id) ? [names.get(id)] : [])) });
      });
    }
    await forEachRow(db, 'workflow_definitions', 'workflow_id', ['draft_definition'], async (row) => {
      let changed = false;
      await visitWorkflowTags(row.draft_definition?.steps, async (_action, value) => {
        if (!value?.tag_ids) return value;
        const labels = new Set(Object.values(value.tag_ids).map((id) => names.get(id)));
        if (labels.size !== 1 || labels.has(undefined)) {
          throw new Error('Cannot roll back a workflow draft with missing or divergent tag labels');
        }
        changed = true;
        return [...labels][0];
      });
      if (changed) await db.table('workflow_definitions').where({ workflow_id: row.workflow_id }).update({ draft_definition: row.draft_definition });
    });
    await forEachRow(db, 'webhooks', 'webhook_id', ['event_filter'], async (row) => {
      if (!row.event_filter?.tag_bindings) return;
      const { tag_bindings, ...filter } = row.event_filter;
      await db.table('webhooks').where({ webhook_id: row.webhook_id }).update({ event_filter: filter });
    });
    await db.table('tag_references').whereIn('referrer_type', [
      ...TICKET_CONFIGS.map((config) => config[2]), 'workflow_draft', 'workflow_version', 'webhook_tag_filter',
    ]).del();
  }
  await knex.schema.alterTable('workflow_definition_versions', (table) => table.dropColumn('legacy_tag_bindings'));
  // Keep definition creator provenance. Older code can safely ignore the nullable column.
};
