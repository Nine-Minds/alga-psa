import * as React from 'react';
import { cn } from '../lib/utils';

export interface PageHeaderProps {
  /** The back control, normally `<BackNav …/>`. First in the title row, before the title. */
  back?: React.ReactNode;
  title: React.ReactNode;
  /** Status badge or record number beside the title, outside the `<h1>`. */
  badges?: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Right-aligned in the title row; primary action last. */
  actions?: React.ReactNode;
  id?: string;
  titleId?: string;
  /** Spacing and placement only; the look belongs to the control. */
  className?: string;
}

/**
 * The one page header, in one row: back control, title with its subtitle, then
 * the actions on the right. The actions drop under the title when the row is too
 * narrow for both; the back control stays beside the title. It owns no strings
 * and uses no hooks, so server components can render it.
 *
 * A `<div>`, not a `<header>`: globals.css paints every dark-theme `<header>` as
 * the app's top bar.
 */
export function PageHeader({ back, title, badges, subtitle, actions, id, titleId, className }: PageHeaderProps) {
  return (
    <div id={id} className={cn(className)} data-page-header>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        {/* The basis keeps a long title or subtitle from pushing the actions to the next line. */}
        <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-3">
          {back}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 id={titleId} className="min-w-0 break-words text-2xl font-bold text-[rgb(var(--color-text-900))]">
                {title}
              </h1>
              {badges}
            </div>
            {subtitle ? <p className="mt-1 break-words text-sm text-[rgb(var(--color-text-500))]">{subtitle}</p> : null}
          </div>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-3">{actions}</div> : null}
      </div>
    </div>
  );
}

export default PageHeader;
