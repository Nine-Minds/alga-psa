// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import de from '../../../../../server/public/locales/de/msp/assets.json';

const { getAssetAlerts } = vi.hoisted(() => ({ getAssetAlerts: vi.fn() }));

vi.mock('../../lib/actions/integrations/ninjaoneActions', () => ({
  getAssetAlerts,
  acknowledgeRmmAlert: vi.fn(),
  createTicketFromRmmAlert: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) =>
    key.split('.').reduce<any>((node, part) => node?.[part], de) ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: String }) };
});
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, onClick }: any) => <button id={id} onClick={onClick}>{children}</button>,
}));

import { AssetAlertsSection } from '../../components/assets/AssetAlertsSection';

const alert = (alert_id: string, severity: string) => ({
  alert_id,
  severity,
  activity_type: 'CONDITION_TRIGGERED',
  status: 'active',
  triggered_at: '2026-12-01T00:00:00.000Z',
});

describe('AssetAlertsSection severity labels', () => {
  afterEach(cleanup);

  it('translates the stored severities and shows an unknown one as received', async () => {
    getAssetAlerts.mockResolvedValue({
      success: true,
      alerts: [alert('1', 'critical'), alert('2', 'MAJOR'), alert('3', 'vendor-level')],
    });
    render(<AssetAlertsSection asset={{ asset_id: 'a', rmm_provider: 'ninjaone', rmm_device_id: 'd' } as any} />);

    expect(await screen.findByText('Kritisch')).toBeTruthy();
    expect(screen.getByText('Schwerwiegend')).toBeTruthy();
    expect(screen.getByText('vendor-level')).toBeTruthy();
  });
});
