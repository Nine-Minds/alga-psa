// @vitest-environment jsdom
import React from 'react';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CalendarIntegrationsSettings } from '@alga-psa/ee-calendar/components/calendar/CalendarIntegrationsSettings';
import { getCalendarProviders } from '@alga-psa/ee-calendar/actions';
import {
  MicrosoftCalendarRefreshError,
  MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING,
  normalizeMicrosoftOAuthFailure,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { renderWithProviders } from '../../utils/testWrapper';

vi.mock('@alga-psa/ee-calendar/actions', () => ({
  getCalendarProviders: vi.fn(),
  deleteCalendarProvider: vi.fn(),
  syncCalendarProvider: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/components/calendar/GoogleCalendarProviderForm', () => ({
  GoogleCalendarProviderForm: () => null,
}));
vi.mock('@alga-psa/ee-calendar/components/calendar/MicrosoftCalendarProviderForm', () => ({
  MicrosoftCalendarProviderForm: () => null,
}));

describe('calendar integration refresh status', () => {
  afterEach(cleanup);

  it.each([true, false])('shows only the applicable guidance after recovery (category warning: %s)', async hasWarning => {
    const warning = MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING;
    const failure = new MicrosoftCalendarRefreshError(normalizeMicrosoftOAuthFailure('refresh', {
      error_codes: [7000222], error_description: 'a-private-provider-description',
    }), hasWarning);
    const provider = {
      id: 'outlook', user_id: 'test-user', tenant: 'test-tenant',
      name: 'Outlook', provider_type: 'microsoft' as const, calendar_id: 'test-calendar',
      active: true, sync_direction: 'bidirectional' as const, connection_status: 'error' as const,
      created_at: '', updated_at: '', error_message: failure.message,
    };
    vi.mocked(getCalendarProviders).mockResolvedValueOnce({ success: true, providers: [provider] });
    renderWithProviders(<CalendarIntegrationsSettings />);
    const status = await screen.findByText(/Create a new secret in Azure/);
    expect(status.textContent).toBe(failure.message);
    expect(status.classList.contains('whitespace-pre-line')).toBe(true);
    if (hasWarning) {
      expect(status.textContent).toContain(warning);
    } else {
      expect(status.textContent).not.toContain(warning);
    }
    expect(status.textContent).not.toContain('a-private-provider-description');

    cleanup();
    vi.mocked(getCalendarProviders).mockResolvedValueOnce({
      success: true, providers: [{ ...provider, connection_status: 'connected', error_message: hasWarning ? warning : undefined }],
    });
    renderWithProviders(<CalendarIntegrationsSettings />);
    await screen.findByText('Outlook');
    if (hasWarning) {
      expect(screen.getByText(warning).textContent).toBe(warning);
    } else {
      expect(screen.queryByText(warning)).toBeNull();
    }
    expect(screen.queryByText(/Create a new secret in Azure/)).toBeNull();
  });
});
