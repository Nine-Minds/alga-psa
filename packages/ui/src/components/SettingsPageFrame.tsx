import * as React from 'react';
import { cn } from '../lib/utils';
import { PageHeader, type PageHeaderProps } from './PageHeader';

interface SettingsPageFrameProps extends Omit<PageHeaderProps, 'className'> {
  /** The tabs, then `SettingsSections`. */
  children: React.ReactNode;
  /**
   * Who gives the page edge and the scroll area. `own` (default) under Settings, whose menu
   * replaces the main one. `shell` on a page of the main menu and in the client portal, where the
   * layout already gives both.
   */
  edge?: 'own' | 'shell';
}

/**
 * The frame of a settings screen: the scroll area with the page edge (see `edge`), and the page
 * title with its description under it. The setting groups stand directly on the page, never in a card of
 * their own around them.
 */
export function SettingsPageFrame({ children, edge = 'own', ...header }: SettingsPageFrameProps) {
  return (
    <div className={cn(edge === 'own' && 'h-full overflow-y-auto px-page-edge pt-page-top pb-page-edge')}>
      <PageHeader className="mb-page-head" {...header} />
      {children}
    </div>
  );
}

export default SettingsPageFrame;
