/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientPortalSupportContact } from './ClientPortalSupportContact';

const state = vi.hoisted(() => ({
  supportContact: null as { phone: string | null; email: string | null; address: string | null } | null,
}));

vi.mock('@alga-psa/tenancy/components', () => ({
  useBranding: () => ({ branding: { supportContact: state.supportContact } }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => (typeof f === 'string' ? f : k) }),
}));

describe('ClientPortalSupportContact', () => {
  beforeEach(() => {
    state.supportContact = {
      phone: '+1 (206) 555-0100',
      email: 'help@managednerds.test',
      address: '1 Main Street, Seattle, WA 98101, United States',
    };
  });
  afterEach(cleanup);

  it('links the phone and the email the way a browser dials and composes', () => {
    const { container } = render(<ClientPortalSupportContact sidebarOpen />);

    expect(container.querySelector('#client-portal-support-phone-link')?.getAttribute('href'))
      .toBe('tel:+12065550100');
    expect(container.querySelector('#client-portal-support-email-link')?.getAttribute('href'))
      .toBe('mailto:help@managednerds.test');
    expect(container.textContent).toContain('Need help?');
    expect(container.textContent).toContain('1 Main Street, Seattle, WA 98101, United States');
  });

  it('prints only the lines that have a value', () => {
    state.supportContact = { phone: null, email: 'help@managednerds.test', address: null };
    const { container } = render(<ClientPortalSupportContact sidebarOpen />);

    expect(container.querySelector('#client-portal-support-email-link')).not.toBeNull();
    expect(container.querySelector('#client-portal-support-phone-link')).toBeNull();
  });

  it('renders nothing at all when no contact resolved', () => {
    state.supportContact = null;
    const { container } = render(<ClientPortalSupportContact sidebarOpen />);
    expect(container.innerHTML).toBe('');

    cleanup();
    state.supportContact = { phone: '  ', email: '', address: null };
    const blank = render(<ClientPortalSupportContact sidebarOpen />);
    expect(blank.container.innerHTML).toBe('');
  });

  it('collapses to a single help trigger on the rail', () => {
    const { container } = render(<ClientPortalSupportContact sidebarOpen={false} />);

    const trigger = container.querySelector('#client-portal-support-help-button');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Show support contact');
    // The lines live in the popover, not on the rail itself.
    expect(container.querySelector('#client-portal-support-phone-link')).toBeNull();
  });
});
