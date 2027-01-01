'use client';

import { ReactNode } from 'react';
import { NotificationBell } from '@alga-psa/notifications/components';
import { ThemeToggle } from '@alga-psa/ui/components/ThemeToggle';
import { StaleActionBanner } from '@alga-psa/ui/components/StaleActionBanner';

interface TopBarProps {
  breadcrumb?: ReactNode;
  title?: string;
  primaryAction?: ReactNode;
  userMenu?: ReactNode;
}

export function ClientPortalTopBar({
  breadcrumb,
  title,
  primaryAction,
  userMenu,
}: TopBarProps) {
  return (
    <header className="w-full border-b border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] shadow-sm">
      <div className="flex min-h-[calc(var(--ui-topbar-height)-1px)] items-center justify-between gap-block px-page-edge py-fact">
        <div className="min-w-0">
          {breadcrumb && (
            <div className="text-[11px] leading-4 uppercase tracking-wider text-[rgb(var(--color-text-500))] truncate">
              {breadcrumb}
            </div>
          )}
          {title && (
            <h1 className="text-xl leading-6 font-semibold text-[rgb(var(--color-text-900))] truncate">
              {title}
            </h1>
          )}
        </div>

        <div className="flex items-center gap-toolbar flex-shrink-0">
          <NotificationBell />
          <ThemeToggle />
          {primaryAction && <div className="ml-toolbar">{primaryAction}</div>}
          {userMenu && <div className="ml-toolbar flex">{userMenu}</div>}
        </div>
      </div>
      <StaleActionBanner />
    </header>
  );
}

export default ClientPortalTopBar;
