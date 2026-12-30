'use client';

import * as React from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { cn } from '../lib/utils';
import { useTranslation } from '../lib/i18n/client';
import { Tooltip } from './Tooltip';

export interface BreadcrumbItem {
  label: React.ReactNode;
  /** The number of a record, before its name. It stays whole when the name is cut. */
  number?: string;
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

const CRUMB_CLASS = 'min-w-0 text-base text-muted-foreground';
const CRUMB_HOVER_CLASS = 'transition-colors hover:text-[rgb(var(--color-text-800))]';
const LAST_CRUMB_CLASS = 'min-w-0 text-base @[14rem]:text-xl font-semibold text-[rgb(var(--color-text-800))]';
const LAST_CRUMB_HOVER_CLASS = 'underline-offset-4 hover:underline';

function DefaultSeparator() {
  return <ChevronRight className="mx-1 h-4 w-4 shrink-0 @sm:mx-2 text-[rgb(var(--color-text-400))]" />;
}

function Crumb({ item, isLast }: { item: BreadcrumbItem; isLast: boolean }) {
  const labelRef = React.useRef<HTMLSpanElement>(null);
  const [open, setOpen] = React.useState(false);
  // The tooltip repeats the crumb, so it opens only where the crumb is cut.
  const handleOpenChange = (next: boolean) => {
    const label = labelRef.current;
    setOpen(next && !!label && label.scrollWidth > label.clientWidth);
  };

  const content = (
    <span className="flex min-w-0 items-center">
      {item.icon && (
        <span aria-hidden="true" className={cn('inline-flex shrink-0 items-center', !item.iconOnly && 'mr-1')}>{item.icon}</span>
      )}
      {item.number && <span className="shrink-0 whitespace-pre">{`${item.number} `}</span>}
      {item.iconOnly
        ? <span className="sr-only">{item.label}</span>
        : <span ref={labelRef} className="min-w-0 truncate">{item.label}</span>}
    </span>
  );
  const interactive = Boolean(item.onClick || item.href);
  const shared = {
    className: cn(
      isLast ? LAST_CRUMB_CLASS : CRUMB_CLASS,
      interactive && (isLast ? LAST_CRUMB_HOVER_CLASS : CRUMB_HOVER_CLASS),
    ),
  };

  const crumb = item.onClick ? (
    <button type="button" onClick={item.onClick} {...shared}>{content}</button>
  ) : item.href ? (
    <Link prefetch={false} href={item.href} {...shared}>{content}</Link>
  ) : (
    <span aria-current={isLast ? 'page' : undefined} {...shared}>{content}</span>
  );

  return (
    <Tooltip
      content={item.number ? <>{item.number} {item.label}</> : item.label}
      className="max-w-md break-words"
      open={open}
      onOpenChange={handleOpenChange}
    >
      {crumb}
    </Tooltip>
  );
}

/**
 * The one breadcrumb trail. The last crumb is the current page unless it has an `href` or `onClick`
 * (a record page that does not name its record). The trail stays on one line and fits the width its
 * parent gives it, not the screen, because an open sidebar can take most of a phone. In a wide trail
 * only the last crumb, a record's name, is cut. In a narrower one the crumbs before the last give way
 * first: a narrow trail keeps only the first, the last and the one before it, and a very narrow one
 * only the last.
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
    <nav aria-label={t('breadcrumbs.ariaLabel')} className={cn('@container w-full min-w-0', className)}>
      <ol className="flex min-w-0 items-center @sm:space-x-2">
        {displayItems.map((item, index) => {
          const isLast = index === displayItems.length - 1;
          const isEarlyMiddle = index > 0 && index < displayItems.length - 2;
          return (
            <li
              key={`${item.href ?? ''}-${index}`}
              className={cn(
                'flex items-center whitespace-nowrap',
                isLast && 'min-w-0',
                !isLast && (isEarlyMiddle ? 'hidden @sm:flex' : 'hidden @[14rem]:flex'),
                !isLast && (index === 0 ? 'shrink-0' : 'min-w-16 shrink-[50] @2xl:shrink-0'),
              )}
            >
              {index > 0 && (
                <span aria-hidden="true" className="hidden shrink-0 items-center @[14rem]:flex">{resolvedSeparator}</span>
              )}
              <Crumb item={item} isLast={isLast} />
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export { Breadcrumbs };
