import * as React from 'react';
import { cn } from '../lib/utils';
import { PageHeader, type PageHeaderProps } from './PageHeader';

interface SettingsPageFrameProps extends Omit<PageHeaderProps, 'className'> {
  /** The tabs, then `SettingsSections`. */
  children: React.ReactNode;
  /**
   * What the frame adds to the layout around it. `own` (default): the whole page edge and the
   * scroll area, under Settings, whose menu replaces the main one. `bottom`: the bottom edge only,
   * on a page of the MSP main menu, where the shell gives the rest. `shell`: nothing, in the
   * client portal.
   */
  edge?: 'own' | 'bottom' | 'shell';
}

/**
 * The frame of a settings screen: the scroll area with the page edge (see `edge`), and the page
 * title with its description under it. The setting groups stand directly on the page, never in a card of
 * their own around them.
 */
export function SettingsPageFrame({ children, edge = 'own', ...header }: SettingsPageFrameProps) {
  return (
    <div
      className={cn(
        edge === 'own' && 'h-full overflow-y-auto px-page-edge pt-page-top pb-page-edge',
        edge === 'bottom' && 'pb-page-edge',
      )}
    >
      <PageHeader className="mb-page-head" {...header} />
      {children}
    </div>
  );
}

export default SettingsPageFrame;
