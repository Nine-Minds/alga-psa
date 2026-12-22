'use client';

import * as React from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { cn } from '../lib/utils';
import { useTranslation } from '../lib/i18n/client';

export interface BreadcrumbItem {
  label: React.ReactNode;
  /** Where the crumb leads. Omit it, and `onClick`, on the current page, which comes last. */
  href?: string;
  onClick?: () => void;
  icon?: React.ReactNode;
  /** Shows only the icon; the label stays as the crumb's accessible name. */
  iconOnly?: boolean;
}

export interface BreadcrumbsProps {
  items: BreadcrumbItem[];
  separator?: React.ReactNode;
  className?: string;
  maxItems?: number;
}

const CRUMB_CLASS = 'inline-flex shrink-0 items-center text-base text-muted-foreground';
const CRUMB_HOVER_CLASS = 'transition-colors hover:text-[rgb(var(--color-text-800))]';
const LAST_CRUMB_CLASS = 'truncate text-xl font-semibold text-[rgb(var(--color-text-800))]';
const LAST_CRUMB_HOVER_CLASS = 'underline-offset-4 hover:underline';

function DefaultSeparator() {
  return <ChevronRight aria-hidden="true" className="mx-2 h-4 w-4 shrink-0 text-[rgb(var(--color-text-400))]" />;
}

function Crumb({ item, isLast }: { item: BreadcrumbItem; isLast: boolean }) {
  const content = (
    <>
      {item.icon && (
        <span aria-hidden="true" className={cn('inline-flex items-center', !item.iconOnly && 'mr-1')}>{item.icon}</span>
      )}
      {item.iconOnly ? <span className="sr-only">{item.label}</span> : item.label}
    </>
  );
  const interactive = Boolean(item.onClick || item.href);
  const shared = {
    className: cn(
      isLast ? LAST_CRUMB_CLASS : CRUMB_CLASS,
      interactive && (isLast ? LAST_CRUMB_HOVER_CLASS : CRUMB_HOVER_CLASS),
    ),
    // The last crumb is the one that truncates, so its full text stays available on hover.
    title: isLast && typeof item.label === 'string' ? item.label : undefined,
  };

  if (item.onClick) {
    return <button type="button" onClick={item.onClick} {...shared}>{content}</button>;
  }
  if (item.href) {
    return <Link prefetch={false} href={item.href} {...shared}>{content}</Link>;
  }
  return <span aria-current={isLast ? 'page' : undefined} {...shared}>{content}</span>;
}

/**
 * The one breadcrumb trail. It stays on one line and truncates the last crumb, which is the current
 * page unless it has an `href` or `onClick` (a record page whose trail ends at its list).
 */
function Breadcrumbs({ items, separator, className, maxItems }: BreadcrumbsProps) {
  const { t } = useTranslation('common');
  const resolvedSeparator = separator ?? <DefaultSeparator />;

  let displayItems = items;

  if (maxItems != null && maxItems > 1 && items.length > maxItems) {
    const firstItem = items[0];
    const lastItems = items.slice(-(maxItems - 1));
    const ellipsisItem: BreadcrumbItem = { label: '\u2026' };
    displayItems = [firstItem, ellipsisItem, ...lastItems];
  }

  return (
    <nav aria-label={t('breadcrumbs.ariaLabel')} className={cn('flex min-w-0 items-center', className)}>
      <ol className="flex min-w-0 items-center space-x-2">
        {displayItems.map((item, index) => {
          const isLast = index === displayItems.length - 1;
          return (
            <li
              key={`${item.href ?? ''}-${index}`}
              className={cn('flex items-center whitespace-nowrap', isLast ? 'min-w-0' : 'shrink-0')}
            >
              {index > 0 && resolvedSeparator}
              <Crumb item={item} isLast={isLast} />
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export { Breadcrumbs };
