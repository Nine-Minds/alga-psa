/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../actions', () => ({ getTenantBrandingAction: vi.fn(async () => null) }));
vi.mock('../../lib/generateBrandingStyles', () => ({ generateBrandingStyles: () => '' }));

import { BrandingProvider, useBranding } from './BrandingProvider';
import type { TenantBranding } from '../../actions/tenant-actions/tenantBrandingActions';

function SupportContactProbe() {
  const { branding } = useBranding();
  return <span data-testid="probe">{branding?.supportContact?.phone ?? 'none'}</span>;
}

const withContact = (phone: string | null): TenantBranding =>
  ({ clientName: 'Oz', supportContact: { phone, email: null, address: null } }) as unknown as TenantBranding;

describe('BrandingProvider server branding adoption', () => {
  afterEach(cleanup);

  it('adopts branding the server rendered after mount', () => {
    const { getByTestId, rerender } = render(
      <BrandingProvider initialBranding={withContact(null)}>
        <SupportContactProbe />
      </BrandingProvider>,
    );

    // The tenant's own company (or its location, or the branding settings) just
    // changed, so the next server render carries a resolved contact. An open
    // portal tab must print it instead of what it was opened with.
    rerender(
      <BrandingProvider initialBranding={withContact('+1 (415) 555-0199')}>
        <SupportContactProbe />
      </BrandingProvider>,
    );

    expect(getByTestId('probe').textContent).toBe('+1 (415) 555-0199');
  });

  it('drops a contact the server no longer resolves', () => {
    const { getByTestId, rerender } = render(
      <BrandingProvider initialBranding={withContact('+1 (415) 555-0199')}>
        <SupportContactProbe />
      </BrandingProvider>,
    );
    expect(getByTestId('probe').textContent).toBe('+1 (415) 555-0199');

    rerender(
      <BrandingProvider initialBranding={withContact(null)}>
        <SupportContactProbe />
      </BrandingProvider>,
    );

    expect(getByTestId('probe').textContent).toBe('none');
  });

  it('keeps the mounted branding while the server payload is unchanged', () => {
    const payload = withContact('+1 (415) 555-0199');
    const { getByTestId, rerender } = render(
      <BrandingProvider initialBranding={payload}>
        <SupportContactProbe />
      </BrandingProvider>,
    );

    rerender(
      <BrandingProvider initialBranding={payload}>
        <SupportContactProbe />
      </BrandingProvider>,
    );

    expect(getByTestId('probe').textContent).toBe('+1 (415) 555-0199');
  });
});
