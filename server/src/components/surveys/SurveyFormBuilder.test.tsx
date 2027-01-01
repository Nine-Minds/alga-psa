// @vitest-environment jsdom
/**
 * The rating block's invariants, on the side the author actually touches.
 *
 * `validateSurveyFormSchema` refuses a form with two scores, but a refusal the
 * designer still offers to produce is a dead end: adding a second rating made
 * every autosave fail, and the obligatory-block rule hid the delete button on
 * the one just added, so only undo got the author out. The rules therefore hold
 * twice — the schema refuses it, and the UI never offers it.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { SurveyFormBuilder } from './SurveyFormBuilder';

const actions = vi.hoisted(() => ({
  replaceSchema: vi.fn().mockResolvedValue({ saved: true }),
  validateForPublish: vi.fn().mockResolvedValue({ errors: [] }),
  publish: vi.fn().mockResolvedValue({}),
}));

// S41: the builder and the mapping editor read `asset-checkout`; these specs run with it off (the default).
const mockAssetCheckoutFlag = vi.hoisted(() => ({ enabled: false }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mockAssetCheckoutFlag.enabled, loading: false, error: null, resolved: true }),
}));

vi.mock('@alga-psa/surveys/actions/surveyFormActions', () => ({
  replaceSurveyFormSchemaAction: actions.replaceSchema,
  validateSurveyFormForPublishAction: actions.validateForPublish,
  publishSurveyFormAction: actions.publish,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

// The real locale packs, so the assertions read the copy an author sees.
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const packs: Record<string, Record<string, unknown>> = {
    'msp/service-requests': (
      await import('../../../public/locales/en/msp/service-requests.json')
    ).default as Record<string, unknown>,
    'msp/surveys': (await import('../../../public/locales/en/msp/surveys.json'))
      .default as Record<string, unknown>,
  };

  const resolve = (namespace: string, key: string): string | undefined => {
    let node: unknown = packs[namespace];
    for (const part of key.split('.')) {
      if (!node || typeof node !== 'object') return undefined;
      node = (node as Record<string, unknown>)[part];
    }
    return typeof node === 'string' ? node : undefined;
  };

  return {
    detectClientLocale: () => 'en',
    useOptionalI18n: () => null,
    useTranslation: (namespace: string) => ({
      t: (key: string, options?: { defaultValue?: string; [key: string]: unknown }) => {
        const template = resolve(namespace, key) ?? options?.defaultValue ?? key;
        return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
          options && options[name] !== undefined ? String(options[name]) : match
        );
      },
    }),
  };
});

const schema = {
  fields: [
    {
      key: 'rating',
      type: 'rating',
      label: 'How did we do?',
      required: true,
      rating: { type: 'emojis', scale: 5, labels: {} },
    },
    {
      key: 'comment',
      type: 'long-text',
      label: 'Anything else?',
      binding: { surveyResponseColumn: 'comment' },
    },
  ],
};

function renderBuilder(initialSchema: Record<string, unknown> = schema) {
  return render(
    <SurveyFormBuilder
      templateId="template-1"
      templateName="Post-close CSAT"
      initialSchema={initialSchema}
      backHref="/msp/surveys/settings"
    />
  );
}

const canvasElement = (key: string) =>
  document.getElementById(`service-request-form-canvas-element-${key}`)!;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('the survey form designer', () => {
  it('offers no second score once the form has one, and no upload at all', () => {
    renderBuilder();

    expect(document.getElementById('service-request-form-builder-add-rating')).toBeNull();
    expect(document.getElementById('service-request-form-builder-add-file-upload')).toBeNull();
    // Everything else the public page can serve is still on offer.
    expect(document.getElementById('service-request-form-builder-add-long-text')).not.toBeNull();
  });

  it('offers the score again when the form has none to answer with', () => {
    renderBuilder({ fields: [schema.fields[1]] });

    expect(document.getElementById('service-request-form-builder-add-rating')).not.toBeNull();
  });

  it('will neither copy nor remove the obligatory score, but leaves other questions free', async () => {
    const user = userEvent.setup();
    renderBuilder();

    await user.click(canvasElement('rating'));
    expect(document.getElementById('service-request-form-builder-duplicate')).toBeNull();
    expect(document.getElementById('service-request-form-builder-delete')).toBeNull();

    await user.click(canvasElement('comment'));
    expect(document.getElementById('service-request-form-builder-duplicate')).not.toBeNull();
    expect(document.getElementById('service-request-form-builder-delete')).not.toBeNull();
  });

  it('names the rule a refused save broke instead of only "Failed to save"', async () => {
    const user = userEvent.setup();
    actions.replaceSchema.mockResolvedValue({
      actionError: 'A survey form can only contain one rating question.',
    });
    renderBuilder();

    await user.click(canvasElement('comment'));
    const label = document.getElementById('service-request-form-builder-label')!;
    await user.clear(label);
    await user.type(label, 'What could be better?');

    await waitFor(() => expect(actions.replaceSchema).toHaveBeenCalled(), { timeout: 3000 });
    await waitFor(() =>
      expect(
        screen.getByText('A survey form can only contain one rating question.')
      ).toBeInTheDocument()
    );
  });

  it('tells the author to fix the questions, not a definition page a survey has none of', async () => {
    const user = userEvent.setup();
    actions.validateForPublish.mockResolvedValue({
      errors: ['A survey form must contain a rating question.'],
    });
    renderBuilder();

    await user.click(document.getElementById('service-request-form-builder-publish')!);

    await waitFor(() =>
      expect(screen.getByText('Fix the questions below, then publish.')).toBeInTheDocument()
    );
    expect(
      screen.getByText('A survey form must contain a rating question.')
    ).toBeInTheDocument();
    expect(actions.publish).not.toHaveBeenCalled();
  });
});
