/**
 * An attachment a provider refuses costs the whole message (Microsoft Graph
 * throws ATTACHMENT_TOO_LARGE, non-retryable, over its 3 MB simple-attachment
 * limit), so the inline-image rewriter weighs its images against this budget.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const getAttachmentCapabilities = vi.fn();
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ getAttachmentCapabilities }) },
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
  providerAttachmentBudget,
  resolveProviderAttachmentBudget,
} from '../../../lib/notifications/providerAttachmentBudget';

describe('providerAttachmentBudget', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('reserves room for MIME expansion and the rendered body', () => {
    expect(providerAttachmentBudget(3 * 1024 * 1024)).toBe(Math.floor(3 * 1024 * 1024 * 0.7) - 64 * 1024);
    expect(providerAttachmentBudget(64 * 1024)).toBe(0);
  });

  it('derives the budget from the tenant provider', async () => {
    getAttachmentCapabilities.mockResolvedValue({ supportsAttachments: true, maxAttachmentSize: 3 * 1024 * 1024 });

    expect(await resolveProviderAttachmentBudget('tenant-1')).toBe(providerAttachmentBudget(3 * 1024 * 1024));
  });

  it('leaves the decision to the caller when the provider is unknown', async () => {
    // getAttachmentCapabilities answers this both for "no attachments" and for a
    // provider state it could not read, so it cannot mean "attach nothing".
    getAttachmentCapabilities.mockResolvedValue({ supportsAttachments: false, maxAttachmentSize: 0 });

    expect(await resolveProviderAttachmentBudget('tenant-1')).toBeUndefined();
  });

  it('allows nothing for a provider that takes no attachments', async () => {
    getAttachmentCapabilities.mockResolvedValue({ supportsAttachments: false, maxAttachmentSize: 1024 * 1024 });

    expect(await resolveProviderAttachmentBudget('tenant-1')).toBe(0);
  });

  it('never costs the email when the provider state cannot be read', async () => {
    getAttachmentCapabilities.mockRejectedValue(new Error('settings unavailable'));

    expect(await resolveProviderAttachmentBudget('tenant-1')).toBeUndefined();
  });
});
