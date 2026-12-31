import * as React from 'react';
import { cn } from '../lib/utils';
import { PageHeaderCrumb } from './RecordCrumb';

export interface PageHeaderProps {
  /** The back control, normally `<BackNav …/>`. First in the title row, before the title. */
  back?: React.ReactNode;
  /** The record's logo or photo, between the back control and the title; as tall as a control. */
  media?: React.ReactNode;
  title: React.ReactNode;
  /**
   * The open record's name in the top bar's breadcrumb. A text title is handed over by itself; pass
   * this when the title is not plain text, is a sentence, or when the record opens on its list's URL.
   * `false` keeps the title out of the breadcrumb, for a page the menu already names in other words.
   */
  crumb?: string | null | false;
  /** The menu link of the list `crumb` belongs to, when the page's own address is not below it. */
  crumbUnder?: string;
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
 * The one page header, in one row: back control, logo, title with its subtitle, then
 * the actions on the right. When the row is too narrow for both, a `CreateButton`
 * gives up its text first, then the actions drop under the title; the back control
 * stays beside the title. It owns no strings and uses no hooks, so server components can render it. Its title also names
 * the page in the top bar's breadcrumb, through the small `PageHeaderCrumb`.
 *
 * A `<div>`, not a `<header>`: globals.css paints every dark-theme `<header>` as
 * the app's top bar.
 */
export function PageHeader({ back, media, title, crumb, crumbUnder, badges, subtitle, actions, id, titleId, className }: PageHeaderProps) {
  return (
    <div id={id} className={cn(className)} data-page-header>
      <PageHeaderCrumb
        record={crumb || null}
        under={crumbUnder}
        title={crumb !== false && typeof title === 'string' ? title : null}
      />
      <div className="flex flex-wrap items-center justify-between gap-x-toolbar gap-y-head" data-action-row>
        {/* The basis keeps a long title or subtitle from pushing the actions to the next line. */}
        <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-block">
          {back}
          {media}
          <div className="min-w-0 flex-1">
            <div className="flex min-h-control flex-wrap items-center gap-x-block gap-y-label">
              <h1 id={titleId} className="min-w-0 break-words text-2xl font-bold text-[rgb(var(--color-text-900))]">
                {title}
              </h1>
              {badges}
            </div>
            {subtitle ? <p className="mt-label break-words text-sm text-[rgb(var(--color-text-500))]">{subtitle}</p> : null}
          </div>
        </div>
        {actions ? <div className="flex flex-wrap items-center justify-end gap-toolbar">{actions}</div> : null}
      </div>
    </div>
  );
}

export default PageHeader;
