// @vitest-environment jsdom
/**
 * Two defects found while putting the survey email on the shared layout.
 *
 * Opening a template reseeded its rating labels from the defaults, quietly
 * discarding whatever the MSP had written; and the public response page asked
 * a hardcoded question instead of the template's own comment prompt.
 *
 * The first is now settled by construction: the rating marks, the scale and the
 * per-score wording are the *form's*, edited in the designer, so the settings
 * form has no copy of them to overwrite. What it must do instead is send the
 * author to the designer and leave the form alone — and the migration carries
 * the saved labels into it, which `surveyDefaultFormMigration` pins.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Radix's size hook needs one; jsdom has none.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, string>) => options?.defaultValue ?? _key,
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));
// A plain <select>: this is a test about the reset effect, not about Radix.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/surveys/actions/surveyActions', () => ({
  createSurveyTemplate: vi.fn(),
  updateSurveyTemplate: vi.fn(),
  deleteSurveyTemplate: vi.fn(),
}));
const canDesignSurveyFormAction = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/surveys/actions/surveyFormActions', () => ({ canDesignSurveyFormAction }));
vi.mock('@alga-psa/surveys/actions/surveyResponseActions', () => ({
  submitSurveyResponse: vi.fn(),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

import TemplateForm from './templates/TemplateForm';
import { SurveyResponsePage } from './public/SurveyResponsePage';

afterEach(cleanup);

const savedTemplate = {
  templateId: 'template-1',
  templateName: 'Post-close CSAT',
  ratingType: 'emojis' as const,
  ratingScale: 5,
  ratingLabels: { '1': 'Awful', '2': 'Meh', '3': 'Fine', '4': 'Great', '5': 'Outstanding' },
  promptText: 'How did we do?',
  commentPrompt: 'What could we have done better?',
  thankYouText: 'Thanks!',
  isDefault: true,
  enabled: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('survey template form', () => {
  beforeEach(() => {
    canDesignSurveyFormAction.mockReset().mockResolvedValue(true);
  });

  it('has no rating settings of its own to overwrite', () => {
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);

    expect(document.querySelector('select[id$="-rating-scale"]')).toBeNull();
    expect(document.querySelector('select[id$="-rating-type"]')).toBeNull();
    expect(document.querySelector('textarea[id$="-rating-labels"]')).toBeNull();
    expect(screen.queryByDisplayValue(/Awful/)).toBeNull();
    // Nor a second copy of the question, the comment prompt or the thank-you.
    expect(screen.queryByDisplayValue('How did we do?')).toBeNull();
    expect(screen.queryByDisplayValue('What could we have done better?')).toBeNull();
  });

  it('sends the author to the designer for an existing template', async () => {
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);

    const link = await screen.findByRole('link', { name: 'Design form' });
    expect(link).toHaveAttribute('href', '/msp/surveys/settings/template-1/form');
  });

  /**
   * The designer asks for `settings`, which the rest of this screen does not, so
   * the button has to be withheld rather than offered and then refused: the
   * question now lives only in the designer, and "you have no permission" from a
   * button that was on offer is a dead end.
   */
  it('explains itself instead of offering a designer that would refuse', async () => {
    canDesignSurveyFormAction.mockResolvedValue(false);
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);

    await waitFor(() =>
      expect(
        screen.getByText(
          'Only an administrator can change this form. Ask one to open the form designer.',
        ),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole('link', { name: 'Design form' })).toBeNull();
  });

  it('does not offer the link while the answer is still in flight', () => {
    canDesignSurveyFormAction.mockReturnValue(new Promise(() => {}));
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);

    expect(screen.queryByRole('link', { name: 'Design form' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Design form' })).toBeDisabled();
  });

  it('asks a brand-new template to be saved before its form is designed', () => {
    render(<TemplateForm onSuccess={() => {}} onCancel={() => {}} />);

    expect(screen.queryByRole('link', { name: 'Design form' })).toBeNull();
    expect(screen.getByText('Save the template first, then design its form.')).toBeInTheDocument();
    // No probe for a template that does not exist yet.
    expect(canDesignSurveyFormAction).not.toHaveBeenCalled();
  });
});

describe('public response page', () => {
  const invitation = {
    invitationId: 'invitation-1',
    templateId: 'template-1',
    ticketId: 'ticket-1',
    clientId: null,
    contactId: null,
    tokenExpiresAt: new Date('2030-01-01T00:00:00Z'),
    template: {
      ratingType: 'emojis',
      ratingScale: 5,
      ratingLabels: savedTemplate.ratingLabels,
      promptText: savedTemplate.promptText,
      commentPrompt: savedTemplate.commentPrompt,
      thankYouText: savedTemplate.thankYouText,
    },
  };

  it("asks the template's own comment question", () => {
    render(<SurveyResponsePage token="token" invitation={invitation as never} />);
    expect(screen.getByText('What could we have done better?')).toBeInTheDocument();
    expect(screen.queryByText('Additional comments (optional)')).not.toBeInTheDocument();
  });

  it('falls back to the translated default when the template has no prompt', () => {
    render(
      <SurveyResponsePage
        token="token"
        invitation={{ ...invitation, template: { ...invitation.template, commentPrompt: '  ' } } as never}
      />,
    );
    expect(screen.getByText('Additional comments (optional)')).toBeInTheDocument();
  });
});
