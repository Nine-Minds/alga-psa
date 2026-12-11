/**
 * Every existing survey template becomes a designed form, published as
 * version 1, saying exactly what it already said — so nothing a client sees
 * changes on deploy and an invitation sent before the designer (no pinned
 * version) resolves to that version 1.
 *
 * The migration builds the schema from a frozen literal rather than importing
 * the runtime builder, because a migration must keep producing the same rows
 * after the builder moves on. This compares the two, so the pair cannot drift
 * unnoticed, and it pins the Citus shape of the writes: every statement scoped
 * by tenant, every value a literal.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { createRequire } from 'node:module';

import { buildDefaultSurveyFormSchema } from '@alga-psa/surveys/lib/surveyFormSchema';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(
  __dirname,
  '../../../../migrations/20261204130100_seed_survey_default_forms.cjs',
));

type Row = Record<string, any>;

function stubKnex(templates: Row[]) {
  const state: Record<string, Row[]> = {
    survey_templates: templates.map((row) => ({ ...row })),
    survey_form_versions: [],
  };
  const statements: Array<{ kind: string; table: string; where: Row; values?: Row }> = [];

  const knex: any = (table: string) => {
    let criteria: Row = {};
    const matching = () =>
      (state[table] ?? []).filter((row) =>
        Object.entries(criteria).every(([key, value]) => row[key] === value)
      );

    const builder: any = {
      select: async (..._columns: string[]) => state[table] ?? [],
      where(next: Row) {
        criteria = { ...criteria, ...next };
        return builder;
      },
      async first() {
        return matching()[0];
      },
      insert(values: Row) {
        const row = { version_id: `version-${(state[table] ?? []).length + 1}`, ...values };
        state[table] = [...(state[table] ?? []), row];
        statements.push({ kind: 'insert', table, where: {}, values: row });
        return { returning: async (_column: string) => [row] };
      },
      async update(values: Row) {
        statements.push({ kind: 'update', table, where: { ...criteria }, values });
        for (const row of matching()) Object.assign(row, values);
        return matching().length;
      },
    };
    return builder;
  };

  return { knex, state, statements };
}

const templates: Row[] = [
  {
    tenant: 'tenant-a',
    template_id: 'template-1',
    rating_type: 'stars',
    rating_scale: 10,
    // A tenant that reworded its own scale: the custom text must survive.
    rating_labels: { '1': 'Hopeless', '10': 'Flawless' },
    prompt_text: 'How was the visit?',
    comment_prompt: 'What could we have done better?',
    thank_you_text: 'Much obliged.',
    form_schema: null,
    published_version_id: null,
  },
  {
    tenant: 'tenant-b',
    template_id: 'template-2',
    rating_type: 'emojis',
    rating_scale: 3,
    // The column default: nothing custom to keep.
    rating_labels: {},
    prompt_text: 'Rate your support experience',
    comment_prompt: 'Additional comments (optional)',
    thank_you_text: 'Thank you for your feedback!',
    form_schema: null,
    published_version_id: null,
  },
];

describe('the survey default-form migration', () => {
  it('publishes one version 1 per template and points the template at it', async () => {
    const { knex, state, statements } = stubKnex(templates);
    await migration.up(knex);

    const versions = state.survey_form_versions;
    expect(versions).toHaveLength(2);
    for (const version of versions) {
      expect(version.version_number).toBe(1);
      expect(typeof version.form_schema_snapshot).toBe('string');
    }

    for (const template of state.survey_templates) {
      const version = versions.find(
        (row) => row.tenant === template.tenant && row.template_id === template.template_id
      );
      expect(template.published_version_id).toBe(version!.version_id);
      expect(template.form_schema).toBe(version!.form_schema_snapshot);
    }

    // Citus: every write carries the tenant, and every value is a literal.
    for (const statement of statements.filter((entry) => entry.kind === 'update')) {
      expect(Object.keys(statement.where).sort()).toEqual(['template_id', 'tenant']);
      for (const value of Object.values(statement.values ?? {})) {
        expect(['string', 'number', 'boolean']).toContain(typeof value);
      }
    }
  });

  it('writes the same form the runtime builder would', async () => {
    const { knex, state } = stubKnex(templates);
    await migration.up(knex);

    for (const template of templates) {
      const version = state.survey_form_versions.find(
        (row) => row.tenant === template.tenant && row.template_id === template.template_id
      );
      expect(JSON.parse(version!.form_schema_snapshot)).toEqual(
        buildDefaultSurveyFormSchema({
          ratingType: template.rating_type,
          ratingScale: template.rating_scale,
          ratingLabels: template.rating_labels,
          promptText: template.prompt_text,
          commentPrompt: template.comment_prompt,
          thankYouText: template.thank_you_text,
        })
      );
    }
  });

  it('carries the stored wording and prompts into the form', async () => {
    const { knex, state } = stubKnex(templates);
    await migration.up(knex);

    const [first] = state.survey_form_versions;
    const schema = JSON.parse(first!.form_schema_snapshot);
    expect(schema.fields[0]).toMatchObject({
      type: 'rating',
      label: 'How was the visit?',
      required: true,
      rating: { type: 'stars', scale: 10 },
    });
    expect(schema.fields[0].rating.labels['1']).toBe('Hopeless');
    expect(schema.fields[0].rating.labels['10']).toBe('Flawless');
    // The prompt the fixed respond-page label used to bury.
    expect(schema.fields[1]).toMatchObject({
      type: 'long-text',
      label: 'What could we have done better?',
      binding: { surveyResponseColumn: 'comment' },
    });
    expect(schema.settings.successMessage).toBe('Much obliged.');
  });

  it('leaves a template that already has a published form alone', async () => {
    const { knex, state } = stubKnex([
      { ...templates[0]!, published_version_id: 'version-existing', form_schema: '{"fields":[]}' },
    ]);
    await migration.up(knex);

    expect(state.survey_form_versions).toHaveLength(0);
    expect(state.survey_templates[0]!.form_schema).toBe('{"fields":[]}');
  });

  it('handles rating_labels stored as JSON text', async () => {
    const { knex, state } = stubKnex([
      { ...templates[0]!, rating_labels: JSON.stringify({ '1': 'Hopeless' }) },
    ]);
    await migration.up(knex);

    const schema = JSON.parse(state.survey_form_versions[0]!.form_schema_snapshot);
    expect(schema.fields[0].rating.labels['1']).toBe('Hopeless');
    expect(schema.fields[0].rating.labels['10']).toBe('Perfect');
  });
});
