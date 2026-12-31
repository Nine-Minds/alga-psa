import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getAllCountries: vi.fn(),
  getTenantDefaultCountry: vi.fn(),
  listContactPhoneTypeSuggestions: vi.fn(),
  getAllTags: vi.fn(),
  getContactFormContext: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 't1' }, ...args),
}));

vi.mock('./countryActions', () => ({
  getAllCountries: hoisted.getAllCountries,
  getTenantDefaultCountry: hoisted.getTenantDefaultCountry,
}));

vi.mock('./contact-actions/contactActions', () => ({
  listContactPhoneTypeSuggestions: hoisted.listContactPhoneTypeSuggestions,
}));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  getAllTags: hoisted.getAllTags,
}));

vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({
  isTagActionError: (value: unknown) => Boolean(value && typeof value === 'object' && ('permissionError' in value || 'message' in value)),
}));

vi.mock('./contactFormContextActions', () => ({
  getContactFormContext: hoisted.getContactFormContext,
}));

import { getQuickAddContactBootstrap } from './contactBootstrapActions';

describe('getQuickAddContactBootstrap (W4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getAllCountries.mockResolvedValue([{ country_code: 'US', country_name: 'United States' }]);
    hoisted.getTenantDefaultCountry.mockResolvedValue({ country_code: 'US', country_name: 'United States' });
    hoisted.listContactPhoneTypeSuggestions.mockResolvedValue(['Mobile', 'Direct']);
    hoisted.getAllTags.mockResolvedValue([{ tag_id: 't1', tag_text: 'VIP', tagged_type: 'contact' }]);
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
  });

  it('returns all 5 slices in one round trip with empty failed list when all succeed', async () => {
    const result = await getQuickAddContactBootstrap();
    expect(result).toEqual({
      countries: [{ country_code: 'US', country_name: 'United States' }],
      phoneTypeSuggestions: ['Mobile', 'Direct'],
      tenantDefaultCountry: { country_code: 'US', country_name: 'United States' },
      tags: [{ tag_id: 't1', tag_text: 'VIP', tagged_type: 'contact' }],
      formContext: { canCreateClient: true, fixedClient: null },
      failed: [],
    });
  });

  it('marks tags as failed on permission error and formContext as failed on throw without failing other parts', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    hoisted.getAllTags.mockResolvedValue({ permissionError: 'No tag:read' });
    hoisted.getContactFormContext.mockRejectedValue(new Error('db unavailable'));

    const result = await getQuickAddContactBootstrap();
    expect(result.countries).toHaveLength(1);
    expect(result.phoneTypeSuggestions).toEqual(['Mobile', 'Direct']);
    expect(result.tags).toEqual([]);
    expect(result.formContext).toBeNull();
    expect(result.failed.sort()).toEqual(['formContext', 'tags']);

    errorSpy.mockRestore();
  });
});
