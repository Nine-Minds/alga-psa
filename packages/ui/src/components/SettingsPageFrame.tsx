import * as React from 'react';
import { PageHeader, type PageHeaderProps } from './PageHeader';

interface SettingsPageFrameProps extends Omit<PageHeaderProps, 'className'> {
  /** The tabs, then `SettingsSections`. */
  children: React.ReactNode;
}

/**
 * The frame of a settings screen: the scroll area with the page edge, and the page title with
 * its description under it. The setting groups stand directly on the page, never in a card of
 * their own around them.
 */
export function SettingsPageFrame({ children, ...header }: SettingsPageFrameProps) {
  return (
    <div className="h-full overflow-y-auto px-page-edge pt-page-top pb-page-edge">
      <PageHeader className="mb-page-head" {...header} />
      {children}
    </div>
  );
}

export default SettingsPageFrame;
