/**
 * One rule for "what language is this invitation in", used by the email that
 * sends the link and by the page the link opens.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ tenantId: string; recipient: Record<string, unknown> }> = [];
const answer = { locale: 'fr' as string, fail: false };

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: async (tenantId: string, recipient: Record<string, unknown>) => {
    calls.push({ tenantId, recipient });
    if (answer.fail) throw new Error('tenant_settings unreachable');
    return answer.locale;
  },
}));

import { resolveSurveyRecipientLocale } from './surveyRecipientLocale';

describe('the language an invitation speaks', () => {
  beforeEach(() => {
    calls.length = 0;
    answer.locale = 'fr';
    answer.fail = false;
  });

  it('asks the client-portal chain for the invitation’s own client', async () => {
    expect(
      await resolveSurveyRecipientLocale('tenant-1', {
        clientId: 'client-9',
        email: 'contact@example.test',
      })
    ).toBe('fr');

    expect(calls).toEqual([
      {
        tenantId: 'tenant-1',
        recipient: { email: 'contact@example.test', userType: 'client', clientId: 'client-9' },
      },
    ]);
  });

  it('falls through to the tenant default when the invitation has no client', async () => {
    answer.locale = 'de';
    expect(await resolveSurveyRecipientLocale('tenant-1', { clientId: null })).toBe('de');
    // No clientId key at all: an empty one would look like a client that has no
    // default rather than no client.
    expect(calls[0]?.recipient).toEqual({ email: '', userType: 'client' });
  });

  it('degrades to the default language rather than failing the send or the page', async () => {
    answer.fail = true;
    expect(await resolveSurveyRecipientLocale('tenant-1', { clientId: 'client-9' })).toBe('en');
  });
});
