// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts: Record<string, string> & { defaultValue: string }) =>
      opts.defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) => opts[k] ?? ''),
  }),
}));

import { formatSourceName, QuoteExternalSourceLine } from './QuoteExternalSourceLine';

afterEach(cleanup);

const source = { system: 'salesbuildr', external_quote_id: 'x1', external_number: 'SB-1001', url: 'https://example.test/q/1' };

describe('QuoteExternalSourceLine', () => {
  it('shows the source, its number and a link that opens apart from the app', () => {
    render(<QuoteExternalSourceLine source={source} />);
    expect(screen.getByTestId('quote-external-source').textContent).toContain('Ordered in Salesbuildr, #SB-1001');
    const link = screen.getByRole('link', { name: 'Open in Salesbuildr' });
    expect(link.getAttribute('href')).toBe('https://example.test/q/1');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('leaves out the number and the link when the source sent none', () => {
    render(<QuoteExternalSourceLine source={{ ...source, external_number: null, url: null }} />);
    expect(screen.getByTestId('quote-external-source').textContent).toBe('Ordered in Salesbuildr');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('turns a system key into a name', () => {
    expect(formatSourceName('acme_quotes')).toBe('Acme Quotes');
  });
});
