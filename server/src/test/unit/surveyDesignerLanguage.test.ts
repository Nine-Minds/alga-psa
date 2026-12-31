/**
 * Everything the survey designer stores or says is in the author's language.
 *
 * Two places where English used to leak out:
 *
 *  - A new template's question, comment label, thank-you line and every score's
 *    label are *stored text* that the client later reads in the invitation
 *    email and on the respond page. The settings form used to pre-fill them
 *    from the locale files; now that the form lives in the designer,
 *    `createSurveyTemplate` is the only writer left, so it is where the
 *    language is decided. Leaving it to zod's defaults would hand
 *    "Very Poor / Poor / Average" to a German MSP's clients.
 *  - The publish pre-flight is not a refusal, so `withAuth` does not localize
 *    it through a `messageKey`; the action has to translate its own list, or
 *    the designer shows an English sentence inside a translated screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BasicFormSchema } from '@alga-psa/forms';

const GERMAN: Record<string, string> = {
  'settings.form.defaults.promptText': 'Wie würden Sie Ihre Support-Erfahrung bewerten?',
  'settings.form.defaults.commentPrompt': 'Zusätzliche Kommentare (optional)',
  'settings.form.defaults.thankYouText': 'Danke für Ihre Rückmeldung!',
  'rating.defaults.5.1': 'Sehr schlecht',
  'rating.defaults.5.2': 'Schlecht',
  'rating.defaults.5.3': 'Durchschnittlich',
  'rating.defaults.5.4': 'Gut',
  'rating.defaults.5.5': 'Ausgezeichnet',
  'errors.form.ratingMissing': 'Ein Umfrageformular muss eine Bewertungsfrage enthalten.',
  'errors.form.permission': 'Sie haben keine Berechtigung, Umfrageformulare zu verwalten.',
  'errors.template.notFound': 'Diese Umfragevorlage existiert nicht mehr.',
};

const translations = { current: GERMAN as Record<string, string> | null };

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => {
    if (!translations.current) throw new Error('No request scope');
    return {
      t: (key: string, options?: { defaultValue?: string }) =>
        translations.current?.[key] ?? options?.defaultValue ?? '',
    };
  },
}));

const permission = { granted: true };

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: unknown[]) =>
      fn({ user_id: 'author-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: async () => permission.granted,
}));

const inserted: Array<Record<string, unknown>> = [];
const published: Array<{ templateId: string; schema: BasicFormSchema }> = [];
const editorState = { current: null as { draft: BasicFormSchema; published: null } | null };

vi.mock('@alga-psa/surveys/lib/surveyFormVersions', async () => {
  const actual = await vi.importActual<
    typeof import('@alga-psa/surveys/lib/surveyFormVersions')
  >('@alga-psa/surveys/lib/surveyFormVersions');
  return {
    ...actual,
    loadSurveyFormEditorState: async () => editorState.current,
    publishSurveyForm: async (
      _trx: unknown,
      _tenant: string,
      templateId: string,
      schema: BasicFormSchema,
    ) => {
      published.push({ templateId, schema });
      return { version: { versionId: 'version-1', versionNumber: 1 } };
    },
  };
});

// Only the two calls the create path makes: insert the template, read it back.
function templateTable() {
  const builder: any = {
    where: () => builder,
    update: async () => 1,
    first: async () => inserted.at(-1),
    insert(payload: Record<string, unknown>) {
      inserted.push({
        template_id: 'template-1',
        enabled: true,
        created_at: '2026-12-05T00:00:00Z',
        updated_at: '2026-12-05T00:00:00Z',
        ...payload,
      });
      return builder;
    },
    returning: async () => [inserted.at(-1)],
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => templateTable() }),
  createTenantKnex: async () => ({ knex: { fn: { now: () => 'now()' } }, tenant: 'tenant-1' }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
  withTransaction: async (knex: unknown, fn: (trx: unknown) => Promise<unknown>) => fn(knex),
}));

vi.mock('@alga-psa/reference-data/actions/boardActions', () => ({ getAllBoards: vi.fn() }));
vi.mock('@alga-psa/reference-data/actions/status-actions/statusActions', () => ({
  getTicketStatuses: vi.fn(),
}));
vi.mock('@alga-psa/reference-data/actions/priorityActions', () => ({ getAllPriorities: vi.fn() }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));

import { createSurveyTemplate } from '@alga-psa/surveys/actions/surveyActions';
import {
  getSurveyFormEditorDataAction,
  publishSurveyFormAction,
  replaceSurveyFormSchemaAction,
  validateSurveyFormForPublishAction,
} from '@alga-psa/surveys/actions/surveyFormActions';

describe('a new survey template', () => {
  beforeEach(() => {
    inserted.length = 0;
    published.length = 0;
    translations.current = GERMAN;
  });

  it("stores the prompts and every score label in the author's language", async () => {
    const created = await createSurveyTemplate({ templateName: 'Nach Abschluss' } as never);

    expect(created).toMatchObject({
      promptText: 'Wie würden Sie Ihre Support-Erfahrung bewerten?',
      commentPrompt: 'Zusätzliche Kommentare (optional)',
      thankYouText: 'Danke für Ihre Rückmeldung!',
    });

    const form = published.at(-1)!.schema;
    const rating = form.fields.find((field) => field.type === 'rating')!;
    expect(rating.label).toBe('Wie würden Sie Ihre Support-Erfahrung bewerten?');
    // The labels the redesigned email prints under the tiles.
    expect(rating.rating?.labels).toEqual({
      '1': 'Sehr schlecht',
      '2': 'Schlecht',
      '3': 'Durchschnittlich',
      '4': 'Gut',
      '5': 'Ausgezeichnet',
    });
    expect(form.fields.find((field) => field.key === 'comment')?.label).toBe(
      'Zusätzliche Kommentare (optional)',
    );
    expect(form.settings?.successMessage).toBe('Danke für Ihre Rückmeldung!');
  });

  it('lets the caller override the wording, in any language', async () => {
    await createSurveyTemplate({
      templateName: 'Eigene Frage',
      promptText: 'Wie war der Besuch?',
      ratingLabels: { '1': 'Katastrophe' },
    } as never);

    const rating = published.at(-1)!.schema.fields.find((field) => field.type === 'rating')!;
    expect(rating.label).toBe('Wie war der Besuch?');
    // The author's own label stands; the rest are still filled in their language.
    expect(rating.rating?.labels).toMatchObject({ '1': 'Katastrophe', '5': 'Ausgezeichnet' });
  });

  it('falls back to English rather than refusing outside a request scope', async () => {
    translations.current = null;
    const created = await createSurveyTemplate({ templateName: 'From a worker' } as never);

    expect(created).toMatchObject({
      promptText: 'How would you rate your support experience?',
      commentPrompt: 'Additional comments (optional)',
      thankYouText: 'Thank you for your feedback!',
    });
    expect(
      published.at(-1)!.schema.fields.find((field) => field.type === 'rating')?.rating?.labels,
    ).toMatchObject({ '1': 'Very Poor', '5': 'Excellent' });
  });
});

describe('a designer the caller may not open', () => {
  beforeEach(() => {
    translations.current = GERMAN;
    editorState.current = null;
    permission.granted = false;
  });

  afterEach(() => {
    permission.granted = true;
  });

  it('returns the refusal so the author can read it, keyed for their language', async () => {
    // Thrown, this never reached the browser: Next does not serialize a
    // non-Error object, so the author saw a generic transport message instead.
    for (const refuse of [
      () => getSurveyFormEditorDataAction('template-1'),
      () => replaceSurveyFormSchemaAction('template-1', []),
      () => publishSurveyFormAction('template-1'),
    ]) {
      expect(await refuse()).toEqual({
        permissionError: 'You do not have permission to manage survey forms.',
        messageKey: 'msp/surveys:errors.form.permission',
      });
    }
  });

  it("tells the publish pre-flight, which has no error channel, in the author's language", async () => {
    expect(await validateSurveyFormForPublishAction('template-1')).toEqual({
      errors: ['Sie haben keine Berechtigung, Umfrageformulare zu verwalten.'],
    });
  });
});

describe('the publish pre-flight', () => {
  beforeEach(() => {
    translations.current = GERMAN;
    editorState.current = null;
  });

  it("reports a broken form in the author's language, not in English", async () => {
    editorState.current = {
      draft: { fields: [{ key: 'comment', type: 'long-text', label: 'Kommentar' }] },
      published: null,
    };

    expect(await validateSurveyFormForPublishAction('template-1')).toEqual({
      errors: ['Ein Umfrageformular muss eine Bewertungsfrage enthalten.'],
    });
  });

  it("says so in the author's language when the template is gone", async () => {
    expect(await validateSurveyFormForPublishAction('template-1')).toEqual({
      errors: ['Diese Umfragevorlage existiert nicht mehr.'],
    });
  });

  it('falls back to English rather than refusing without a translator', async () => {
    translations.current = null;
    editorState.current = {
      draft: { fields: [{ key: 'comment', type: 'long-text', label: 'Comment' }] },
      published: null,
    };

    expect(await validateSurveyFormForPublishAction('template-1')).toEqual({
      errors: ['A survey form must contain a rating question.'],
    });
  });
});
