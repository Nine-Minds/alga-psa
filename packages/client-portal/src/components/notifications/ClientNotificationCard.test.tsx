// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationActivity } from '@alga-psa/types';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const { deCommon } = vi.hoisted(() => ({ deCommon: {} as Record<string, unknown> }));
Object.assign(deCommon, JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de/common.json'), 'utf8'),
));

vi.mock('@alga-psa/notifications/actions', () => ({ markAsReadAction: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) =>
    key.split('.').reduce<any>((node, part) => node?.[part], deCommon) ?? options?.defaultValue ?? key;
  return { useTranslation: () => ({ t, i18n: { language: 'de' } }) };
});

import { ClientNotificationCard } from './ClientNotificationCard';

const activity = (category: string) => ({
  id: 'n1',
  notificationId: 'n1',
  title: 'Title',
  status: 'info',
  priority: 'medium',
  isRead: true,
  category,
  createdAt: '2026-12-24T09:00:00.000Z',
}) as unknown as NotificationActivity;

describe('ClientNotificationCard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-24T12:00:00.000Z') });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows the time and the category in German', () => {
    render(<ClientNotificationCard activity={activity('appointments')} onOpen={() => {}} />);
    expect(screen.getByText('vor etwa 3 Stunden')).toBeTruthy();
    expect(screen.getByText('Termine')).toBeTruthy();
  });

  it('shows a category without a label as it is stored', () => {
    render(<ClientNotificationCard activity={activity('custom-category')} onOpen={() => {}} />);
    expect(screen.getByText('custom-category')).toBeTruthy();
  });
});
