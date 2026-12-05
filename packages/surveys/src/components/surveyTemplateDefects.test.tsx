// @vitest-environment jsdom
/**
 * Two defects found while putting the survey email on the shared layout.
 *
 * Opening a template reseeded its rating labels from the defaults, quietly
 * discarding whatever the MSP had written; and the public response page asked
 * a hardcoded question instead of the template's own comment prompt.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('@alga-psa/surveys/actions/surveyResponseActions', () => ({
  submitSurveyResponse: vi.fn(),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));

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

const labelsBox = (): HTMLTextAreaElement =>
  screen.getByDisplayValue(/Awful|Very Poor/) as HTMLTextAreaElement;

describe('survey template form', () => {
  it('keeps the labels an MSP saved when the template is opened', () => {
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);
    const value = labelsBox().value;
    expect(value).toContain('Awful');
    expect(value).toContain('Outstanding');
    expect(value).not.toContain('Very Poor');
  });

  it('still reseeds the labels when the scale actually changes', () => {
    render(<TemplateForm template={savedTemplate as never} onSuccess={() => {}} onCancel={() => {}} />);
    const scaleSelect = document.querySelector('select[id$="-rating-scale"]') as HTMLSelectElement;
    expect(scaleSelect).toBeTruthy();
    fireEvent.change(scaleSelect, { target: { value: '10' } });
    expect(labelsBox().value).toContain('Terrible');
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
