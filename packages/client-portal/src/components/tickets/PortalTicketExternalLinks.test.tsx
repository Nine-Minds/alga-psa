// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PortalTicketExternalLinks } from './PortalTicketExternalLinks';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback: string) => key === 'externalLinks.previousPsa' ? 'Früheres PSA' : fallback }),
}));

describe('portal external links', () => {
  it('omits the entire section when empty', () => {
    const { container } = render(<PortalTicketExternalLinks links={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('shows readable read-only links and explains the destination access boundary', () => {
    render(<PortalTicketExternalLinks links={[{ label: 'Vendor · Case 1042', url: 'https://example.com/login' }]} />);
    const link = screen.getByRole('link', { name: 'Open external record: Vendor · Case 1042' });
    expect(link.getAttribute('href')).toBe('https://example.com/login');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByText(/Sharing the link does not grant access/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

it('renders a retained number as text without inventing a destination', () => {
  const { container } = render(<PortalTicketExternalLinks links={[{ label: 'Previous PSA · 10421', url: null }]} />);
  expect(container.textContent).toContain('Previous PSA · 10421');
  expect(container.querySelector('a')).toBeNull();
});

it('localizes the retained system label without changing the source number', () => {
  const { container } = render(<PortalTicketExternalLinks links={[{ label: 'Previous PSA · 10421', url: null, labelKey: 'externalLinks.previousPsa', externalId: '10421' }]} />);
  expect(container.textContent).toContain('Früheres PSA · 10421');
  expect(container.textContent).not.toContain('Previous PSA');
});
