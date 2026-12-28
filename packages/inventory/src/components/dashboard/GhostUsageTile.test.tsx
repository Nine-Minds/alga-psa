// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GhostUsageTile } from './RailTiles';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
  useOptionalI18n: () => undefined,
}));

afterEach(cleanup);

it('opens Ghost Usage with the dashboard count’s date boundary', () => {
  const href = '/msp/inventory/ghost-usage?closedFrom=2026-12-21';
  render(<GhostUsageTile ghost={{ count: 2, est_total: null, techs: [], href }} />);
  expect(screen.getByRole('link', { name: 'Review ghost usage' }).getAttribute('href')).toBe(href);
});
