/**
 * One version end to end (A1, A2).
 *
 * A draft save must leave the template's projected rating columns exactly where
 * they were — the invitation email and the analytics read those, and an author
 * mid-edit must not change what a survey already in flight asks. A publish
 * writes the next version row, moves the pointer and re-projects the columns in
 * one transaction. And an invitation answers the version it pinned, however
 * many times the author has published since.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const state: Record<string, Row[]> = {
  survey_templates: [],
  survey_form_versions: [],
};

function reset(templates: Row[], versions: Row[]) {
  state.survey_templates = templates.map((row) => ({ ...row }));
  state.survey_form_versions = versions.map((row) => ({ ...row }));
}

const statements: Array<{ kind: string; table: string; where: Row; values?: Row }> = [];

class FakeBuilder {
  private criteria: Row = {};
  private orderColumn: string | null = null;

  constructor(
    private readonly table: string,
    private readonly tenant: string
  ) {}

  private rows(): Row[] {
    return (state[this.table] ?? []).filter(
      (row) =>
        row.tenant === this.tenant &&
        Object.entries(this.criteria).every(([key, value]) => row[key] === value)
    );
  }

  select(..._columns: unknown[]) {
    return this;
  }

  where(criteria: Row) {
    this.criteria = { ...this.criteria, ...criteria };
    return this;
  }

  orderBy(column: string, _direction: string) {
    this.orderColumn = column;
    return this;
  }

  async first(): Promise<Row | undefined> {
    const rows = this.rows();
    if (this.orderColumn) {
      rows.sort((a, b) => Number(a[this.orderColumn!]) - Number(b[this.orderColumn!]));
    }
    return rows[0];
  }

  async max(spec: Record<string, string>): Promise<Array<Record<string, number | null>>> {
    const [alias, column] = Object.entries(spec)[0]!;
    const values = this.rows().map((row) => Number(row[column]));
    return [{ [alias]: values.length > 0 ? Math.max(...values) : null }];
  }

  insert(values: Row) {
    const row = { version_id: `version-${(state[this.table] ?? []).length + 1}`, ...values };
    state[this.table] = [...(state[this.table] ?? []), row];
    statements.push({ kind: 'insert', table: this.table, where: {}, values: row });
    return {
      returning: async (_columns: unknown) => [row],
    };
  }

  async update(values: Row): Promise<number> {
    statements.push({ kind: 'update', table: this.table, where: { ...this.criteria }, values });
    const matched = this.rows();
    for (const row of matched) Object.assign(row, values);
    return matched.length;
  }
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (name: string) => new FakeBuilder(name, tenant),
  }),
}));

const trx = { fn: { now: () => 'NOW()' } } as never;

const {
  loadSurveyFormEditorState,
  publishSurveyForm,
  resolveInvitationSurveyForm,
  saveSurveyFormDraft,
} = await import('./surveyFormVersions');
const { buildDefaultSurveyFormSchema } = await import('./surveyFormSchema');

const template = {
  tenant: 'tenant-a',
  template_id: 'template-1',
  rating_type: 'emojis',
  rating_scale: 5,
  rating_labels: { '1': 'Awful', '5': 'Great' },
  prompt_text: 'How did we do?',
  comment_prompt: 'Anything else?',
  thank_you_text: 'Thanks!',
  form_schema: null,
  published_version_id: null,
};

describe('a survey form draft', () => {
  it('saves without touching the projected rating columns', async () => {
    reset([{ ...template }], []);
    statements.length = 0;

    const schema = buildDefaultSurveyFormSchema({
      ratingType: 'stars',
      ratingScale: 10,
      promptText: 'Rate us out of ten',
      commentPrompt: 'Tell us more',
      thankYouText: 'Much obliged',
    });
    await saveSurveyFormDraft(trx, 'tenant-a', 'template-1', schema);

    const update = statements.find((entry) => entry.kind === 'update');
    expect(Object.keys(update!.values!).sort()).toEqual(['form_schema', 'updated_at']);

    const row = state.survey_templates[0]!;
    expect(row.rating_type).toBe('emojis');
    expect(row.rating_scale).toBe(5);
    expect(row.prompt_text).toBe('How did we do?');
    expect(row.published_version_id).toBeNull();
  });
});

describe('publishing a survey form', () => {
  it('writes the next version, moves the pointer and re-projects the columns', async () => {
    reset([{ ...template }], []);

    const schema = buildDefaultSurveyFormSchema({
      ratingType: 'stars',
      ratingScale: 10,
      ratingLabels: { '1': 'Dreadful' },
      promptText: 'Rate us out of ten',
      commentPrompt: 'Tell us more',
      thankYouText: 'Much obliged',
    });
    const first = await publishSurveyForm(trx, 'tenant-a', 'template-1', schema);

    expect(first.version.versionNumber).toBe(1);
    const row = state.survey_templates[0]!;
    expect(row.published_version_id).toBe(first.version.versionId);
    expect(row.rating_type).toBe('stars');
    expect(row.rating_scale).toBe(10);
    expect(row.prompt_text).toBe('Rate us out of ten');
    expect(row.comment_prompt).toBe('Tell us more');
    expect(row.thank_you_text).toBe('Much obliged');
    expect(JSON.parse(row.rating_labels)['1']).toBe('Dreadful');

    const second = await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ ratingType: 'emojis', ratingScale: 3, promptText: 'Quick one' })
    );
    expect(second.version.versionNumber).toBe(2);
    expect(state.survey_form_versions).toHaveLength(2);
    expect(state.survey_templates[0]!.rating_scale).toBe(3);
  });

  it('refuses a template that is not this tenant\'s', async () => {
    reset([{ ...template }], []);
    await expect(
      publishSurveyForm(trx, 'tenant-b', 'template-1', buildDefaultSurveyFormSchema({}))
    ).rejects.toThrow('Survey template not found');
  });
});

describe('the version an invitation answers', () => {
  it('stays the one it pinned after a later publish', async () => {
    reset([{ ...template }], []);
    const pinned = await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ ratingScale: 5, promptText: 'First question' })
    );
    await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ ratingScale: 10, promptText: 'Second question' })
    );

    const resolved = await resolveInvitationSurveyForm({} as never, 'tenant-a', {
      formVersionId: pinned.version.versionId,
      templateId: 'template-1',
    });
    expect(resolved?.versionNumber).toBe(1);
    expect(resolved?.schema.fields[0]?.label).toBe('First question');
    expect(resolved?.schema.fields[0]?.rating?.scale).toBe(5);
  });

  it('resolves to version 1 when the invitation predates the designer', async () => {
    reset([{ ...template }], []);
    await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ promptText: 'The original question' })
    );
    await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ promptText: 'A later question' })
    );

    const resolved = await resolveInvitationSurveyForm({} as never, 'tenant-a', {
      formVersionId: null,
      templateId: 'template-1',
    });
    expect(resolved?.versionNumber).toBe(1);
    expect(resolved?.schema.fields[0]?.label).toBe('The original question');
  });
});

describe('the designer opens', () => {
  it('the draft when there is one, else the published version, else the default', async () => {
    reset([{ ...template }], []);
    const defaulted = await loadSurveyFormEditorState({} as never, 'tenant-a', 'template-1');
    // Nothing stored yet: the template's own settings, as a form.
    expect(defaulted?.draft.fields[0]?.label).toBe('How did we do?');
    expect(defaulted?.draft.fields[0]?.rating?.labels?.['1']).toBe('Awful');
    expect(defaulted?.published).toBeNull();

    await publishSurveyForm(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ promptText: 'Published question' })
    );
    const afterPublish = await loadSurveyFormEditorState({} as never, 'tenant-a', 'template-1');
    expect(afterPublish?.published?.versionNumber).toBe(1);
    expect(afterPublish?.draft.fields[0]?.label).toBe('Published question');

    await saveSurveyFormDraft(
      trx,
      'tenant-a',
      'template-1',
      buildDefaultSurveyFormSchema({ promptText: 'Draft question' })
    );
    const afterDraft = await loadSurveyFormEditorState({} as never, 'tenant-a', 'template-1');
    expect(afterDraft?.draft.fields[0]?.label).toBe('Draft question');
    // The published version is untouched by the draft.
    expect(afterDraft?.published?.schema.fields[0]?.label).toBe('Published question');
  });

  it('returns nothing for a template in another tenant', async () => {
    reset([{ ...template }], []);
    expect(await loadSurveyFormEditorState({} as never, 'tenant-b', 'template-1')).toBeNull();
  });
});

describe('the template actions (A2)', () => {
  const source = readFileSync(
    new URL('../actions/surveyActions.ts', import.meta.url),
    'utf8'
  );

  it('never writes a projected rating column directly', () => {
    const updatePayload = source.slice(
      source.indexOf('function buildTemplateUpdatePayload'),
      source.indexOf('async function assertTemplateBelongsToTenant')
    );
    for (const column of [
      'rating_type',
      'rating_scale',
      'rating_labels',
      'prompt_text',
      'comment_prompt',
      'thank_you_text',
    ]) {
      expect(updatePayload, `${column} must come from the form, not from the update payload`)
        .not.toContain(`payload.${column} =`);
    }
  });

  it('starts a new template from the default form and publishes it', () => {
    // The resolver fills a blank score label in the author's language.
    expect(source).toContain('buildDefaultSurveyFormSchema(parsed, defaults.ratingDefaultLabel)');
    expect(source).toContain('publishSurveyForm(trx, tenant, row.template_id, form');
  });

  it('routes a rating or prompt change through the form', () => {
    expect(source).toContain('templateSettingsTouched(parsed) ? await surveyTemplateDefaults()');
    expect(source).toContain('applySurveyTemplateSettingsToForm(');
  });
});
