'use client';

import * as React from 'react';
import Link from 'next/link';
import { Filter, MoreHorizontal, XCircle, type LucideIcon } from 'lucide-react';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import { Button, type ButtonProps } from './Button';
import { Checkbox } from './Checkbox';
import { CreateButton } from './CreateButton';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './DropdownMenu';
import { Input } from './Input';
import { PageHeader, type PageHeaderProps } from './PageHeader';

/**
 * Presentational pieces of a list page: the page frame, the heading row with the
 * page actions, the card with its sticky toolbar surface, search field, Filters
 * toggle, Reset, active-filter chips and the collapsible filter panel. They own no
 * data or requests; every label, id and handler comes from the page, except the
 * names "More actions" and "Select all". The rules are in docs/ui/design_guidelines.md
 * ("List pages").
 */

// These MUST be literal strings so Tailwind's scanner generates the utilities; do not build them via
// interpolation. Applied to the first filter row and to a `display:contents` wrapper where a row holds
// non-filter controls. The height is an offset from the app's control height, so the middle steps are
// exactly as tall as every other field.
const FILTER_CONTROL_SHARED =
  '[&_button]:!h-[var(--ui-list-control-height)] [&_input]:!h-[var(--ui-list-control-height)] [&_.dtf-field]:!h-[var(--ui-list-control-height)] [&_button]:!min-h-0 [&_button]:!py-0 [&_button]:!items-center';
const FILTER_TEXT_12 = '[&_button]:!text-[12px] [&_input]:!text-[12px]';
const FILTER_TEXT_13 = '[&_button]:!text-[13px] [&_input]:!text-[13px]';
const FILTER_TEXT_14 = '[&_button]:!text-[14px] [&_input]:!text-[14px]';
const FILTER_CONTROL_MINUS_4 = `[--ui-list-control-height:calc(var(--ui-control-height)-4px)] ${FILTER_TEXT_12} ${FILTER_CONTROL_SHARED}`;
const FILTER_CONTROL_MINUS_2 = `[--ui-list-control-height:calc(var(--ui-control-height)-2px)] ${FILTER_TEXT_12} ${FILTER_CONTROL_SHARED}`;
const FILTER_CONTROL_BASE = `[--ui-list-control-height:var(--ui-control-height)] ${FILTER_TEXT_13} ${FILTER_CONTROL_SHARED}`;
const FILTER_CONTROL_PLUS_2 = `[--ui-list-control-height:calc(var(--ui-control-height)+2px)] ${FILTER_TEXT_13} ${FILTER_CONTROL_SHARED}`;
const FILTER_CONTROL_PLUS_4 = `[--ui-list-control-height:calc(var(--ui-control-height)+4px)] ${FILTER_TEXT_14} ${FILTER_CONTROL_SHARED}`;

// The same for the padding around the toolbar and the list under it: an offset from `list-x` / `list-y`.
const LIST_PADDING_MINUS_8 = 'px-[calc(var(--ui-space-list-x)-8px)] py-[calc(var(--ui-space-list-y)-8px)]';
const LIST_PADDING_MINUS_6 = 'px-[calc(var(--ui-space-list-x)-6px)] py-[calc(var(--ui-space-list-y)-6px)]';
const LIST_PADDING_MINUS_4 = 'px-[calc(var(--ui-space-list-x)-4px)] py-[calc(var(--ui-space-list-y)-4px)]';
const LIST_PADDING_BASE = 'px-list-x py-list-y';
const LIST_PADDING_PLUS_4 = 'px-[calc(var(--ui-space-list-x)+4px)] py-[calc(var(--ui-space-list-y)+4px)]';
const LIST_PADDING_PLUS_8 = 'px-[calc(var(--ui-space-list-x)+8px)] py-[calc(var(--ui-space-list-y)+8px)]';
const LIST_PADDING_PLUS_12 = 'px-[calc(var(--ui-space-list-x)+12px)] py-[calc(var(--ui-space-list-y)+12px)]';

const FILTER_GAP_MINUS_4 = 'gap-[calc(var(--ui-space-toolbar)-4px)]';
const FILTER_GAP_MINUS_2 = 'gap-[calc(var(--ui-space-toolbar)-2px)]';
const FILTER_GAP_BASE = 'gap-toolbar';
const FILTER_GAP_PLUS_4 = 'gap-[calc(var(--ui-space-toolbar)+4px)]';
const FILTER_GAP_PLUS_8 = 'gap-[calc(var(--ui-space-toolbar)+8px)]';

export interface ListFilterDensity {
  filterPadding: string;
  filterGap: string;
  filterControlClass: string;
}

/** Indexed by density level / 10. The toolbar's padding, gap and control size for each density step. */
export const LIST_FILTER_DENSITY_PRESETS: ReadonlyArray<ListFilterDensity> = [
  { filterPadding: LIST_PADDING_MINUS_8, filterGap: FILTER_GAP_MINUS_4, filterControlClass: FILTER_CONTROL_MINUS_4 },
  { filterPadding: LIST_PADDING_MINUS_8, filterGap: FILTER_GAP_MINUS_4, filterControlClass: FILTER_CONTROL_MINUS_4 },
  { filterPadding: LIST_PADDING_MINUS_6, filterGap: FILTER_GAP_MINUS_2, filterControlClass: FILTER_CONTROL_MINUS_2 },
  { filterPadding: LIST_PADDING_MINUS_6, filterGap: FILTER_GAP_MINUS_2, filterControlClass: FILTER_CONTROL_MINUS_2 },
  { filterPadding: LIST_PADDING_MINUS_4, filterGap: FILTER_GAP_BASE, filterControlClass: FILTER_CONTROL_BASE },
  { filterPadding: LIST_PADDING_BASE, filterGap: FILTER_GAP_BASE, filterControlClass: FILTER_CONTROL_BASE },
  { filterPadding: LIST_PADDING_BASE, filterGap: FILTER_GAP_BASE, filterControlClass: FILTER_CONTROL_PLUS_2 },
  { filterPadding: LIST_PADDING_PLUS_4, filterGap: FILTER_GAP_PLUS_4, filterControlClass: FILTER_CONTROL_PLUS_2 },
  { filterPadding: LIST_PADDING_PLUS_4, filterGap: FILTER_GAP_PLUS_4, filterControlClass: FILTER_CONTROL_PLUS_4 },
  { filterPadding: LIST_PADDING_PLUS_8, filterGap: FILTER_GAP_PLUS_8, filterControlClass: FILTER_CONTROL_PLUS_4 },
  { filterPadding: LIST_PADDING_PLUS_12, filterGap: FILTER_GAP_PLUS_8, filterControlClass: FILTER_CONTROL_PLUS_4 },
];

/**
 * The list's rows for each density step, same index. `[&>td_*]:!text-[Xpx]` makes what stands inside a
 * cell follow the row's text size.
 */
export const LIST_ROW_DENSITY_CLASSES: ReadonlyArray<string> = [
  '[&>td]:!py-[max(1px,calc(var(--ui-space-list-row)-10px))] [&>td]:!text-[11px] [&>td_*]:!text-[11px]',
  '[&>td]:!py-[max(2px,calc(var(--ui-space-list-row)-8px))] [&>td]:!text-[12px] [&>td_*]:!text-[12px]',
  '[&>td]:!py-[max(3px,calc(var(--ui-space-list-row)-6px))] [&>td]:!text-[12px] [&>td_*]:!text-[12px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)-4px)] [&>td]:!text-[13px] [&>td_*]:!text-[13px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)-2px)] [&>td]:!text-[13px] [&>td_*]:!text-[13px]',
  '[&>td]:!py-list-row [&>td]:!text-[14px] [&>td_*]:!text-[14px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)+2px)] [&>td]:!text-[14px] [&>td_*]:!text-[14px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)+4px)] [&>td]:!text-[15px] [&>td_*]:!text-[15px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)+8px)] [&>td]:!text-[15px] [&>td_*]:!text-[15px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)+12px)] [&>td]:!text-[16px] [&>td_*]:!text-[16px]',
  '[&>td]:!py-[calc(var(--ui-space-list-row)+16px)] [&>td]:!text-[17px] [&>td_*]:!text-[17px]',
];

/** The preset index for a 0-100 density level on a step-10 slider. */
export function listDensityIndex(level: number, step = 10): number {
  return Math.min(LIST_FILTER_DENSITY_PRESETS.length - 1, Math.max(0, Math.round(level / step)));
}

/** What every list page uses. Only the ticket list, which has a density setting, passes another preset. */
const LIST_BASE: ListFilterDensity = {
  filterPadding: LIST_PADDING_BASE,
  filterGap: FILTER_GAP_BASE,
  filterControlClass: FILTER_CONTROL_BASE,
};

/** Debounces a fast-changing value; the native dashboard search uses 500 ms. With 0 the value passes straight through. */
export function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = React.useState<T>(value);
  React.useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(handle);
  }, [value, delay]);
  return delay > 0 ? debounced : value;
}

/**
 * A search box value that applies itself as you type. `committed` is the applied
 * query; `onCommit` runs once the text has been still for `delay` (or immediately
 * from `flush`, e.g. on Enter). An external change to `committed` (Back, Reset)
 * replaces the text, but never one this field emitted itself, so characters typed
 * after a commit are not overwritten.
 */
export function useDebouncedSearchField(committed: string, onCommit: (value: string) => void, delay = 500) {
  const [draft, setDraft] = React.useState(committed);
  const lastEmitted = React.useRef(committed);
  const onCommitRef = React.useRef(onCommit);
  onCommitRef.current = onCommit;

  React.useEffect(() => {
    if (committed !== lastEmitted.current) {
      lastEmitted.current = committed;
      setDraft(committed);
    }
  }, [committed]);

  const debounced = useDebouncedValue(draft, delay);
  React.useEffect(() => {
    if (debounced === lastEmitted.current) return;
    lastEmitted.current = debounced;
    onCommitRef.current(debounced);
  }, [debounced]);

  const flush = React.useCallback(() => {
    if (draft === lastEmitted.current) return;
    lastEmitted.current = draft;
    onCommitRef.current(draft);
  }, [draft]);

  return { draft, setDraft, flush };
}

/**
 * The frame of a list page: heading row, filter row, list. `edge` says what it adds to the layout
 * around it, as in `SettingsPageFrame`. `bottom` (default): the bottom edge, on a page of the MSP
 * main menu. `shell`: nothing, where the layout gives the whole edge (client portal, billing,
 * inventory, extensions).
 */
export function ListPage({ edge = 'bottom', className, ...rest }: { edge?: 'bottom' | 'shell' } & React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex min-h-full min-w-0 shrink-0 flex-col', edge === 'bottom' && 'pb-page-edge', className)} {...rest} />;
}

/**
 * Page heading row: the title on the left, page actions on the right. `summary` is a live line about
 * the list (a count, a rule in force); it stands beside the title, so it costs no height.
 */
export function ListPageHeading({ summary, badges, ...header }: Omit<PageHeaderProps, 'className'> & { summary?: React.ReactNode }) {
  return (
    <PageHeader
      {...header}
      badges={summary ? <>{badges}<span className="min-w-0 text-sm text-[rgb(var(--color-text-500))]">{summary}</span></> : badges}
      className="mb-page-head @container"
    />
  );
}

export type ListPageAction = {
  id: string;
  /** What it does, or `href`: where it leads. */
  onSelect?: () => void;
  href?: string;
  disabled?: boolean;
  /** One sentence shown on hover, where the label alone does not say what happens. */
  title?: string;
  /** It deletes the record: the first button of the row, and the last line of the menu. */
  destructive?: boolean;
} & (
  | { label: React.ReactNode; icon?: LucideIcon; create?: false }
  /** It starts something new, "New from template": a `CreateButton`, which never goes into the menu. */
  | { label: string; icon?: never; create: true }
);

/**
 * The actions of a list or record page, for its heading row: view controls and the share menu,
 * secondary buttons, the primary button last. Where the heading row is under 768 px wide the
 * secondary buttons go into one menu beside the primary button, more than four of them already
 * under 1280 px, so the name keeps its line; a `create` action stays outside the menu.
 */
export function ListPageActions({ id, controls, secondary: actions = [], primary }: {
  id: string;
  controls?: React.ReactNode;
  secondary?: ListPageAction[];
  primary?: React.ReactNode;
}) {
  const { t } = useTranslation('common');
  const moreLabel = t('actions.moreActions', { defaultValue: 'More actions' });
  const folding = actions.filter((action) => !action.create);
  const destructive = folding.filter((action) => action.destructive);
  const plain = folding.filter((action) => !action.destructive);
  const secondary = [...destructive, ...plain];
  const menu = [...plain, ...destructive];
  const crowded = secondary.length > 4;
  return (
    <>
      {controls}
      {secondary.length > 0 && (
        <>
          <div className={crowded ? 'hidden @7xl:contents' : 'hidden @3xl:contents'}>
            {secondary.map(({ id: actionId, label, icon: Icon, onSelect, href, disabled, destructive: isDestructive, title }) => {
              const content = <>{Icon ? <Icon className="h-4 w-4" /> : null}{label}</>;
              return (
                <Button key={actionId} id={actionId} variant={isDestructive ? 'destructive' : 'outline'} onClick={onSelect} disabled={disabled} title={title} asChild={!!href}>
                  {href ? <Link href={href}>{content}</Link> : content}
                </Button>
              );
            })}
          </div>
          <div className={crowded ? '@7xl:hidden' : '@3xl:hidden'}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button id={`${id}-more`} variant="outline" size="icon" aria-label={moreLabel} title={moreLabel}>
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {menu.map(({ id: actionId, label, icon: Icon, onSelect, href, disabled, destructive: isDestructive, title }) => {
                  const content = <>{Icon ? <Icon className={cn('h-4 w-4', !isDestructive && 'text-[rgb(var(--color-text-500))]')} /> : null}{label}</>;
                  return (
                    <DropdownMenuItem key={actionId} id={`${actionId}-menu-item`} onSelect={onSelect} disabled={disabled} title={title} className={cn('gap-2', isDestructive && 'text-destructive focus:text-destructive')} asChild={!!href}>
                      {href ? <Link href={href}>{content}</Link> : content}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </>
      )}
      {actions.map((action) => (action.create ? (
        <CreateButton key={action.id} id={action.id} variant="outline" label={action.label} onClick={action.onSelect} href={action.href} disabled={action.disabled} />
      ) : null))}
      {primary}
    </>
  );
}

/**
 * The raised card that holds a list's toolbar and results. It ends with its table, toolbar
 * included, but never narrower than the toolbar row needs on one line (styles/data-table.css).
 */
export function ListCard({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('bg-[rgb(var(--color-card))] shadow rounded-lg', className)} data-list-card="" {...rest} />;
}

/**
 * The sticky toolbar band at the top of a ListCard. It owns the distance to the list it heads: the
 * list under it takes the same `filterPadding` with `pt-0`.
 */
export function ListToolbarSurface({ density = LIST_BASE, className, children, ...rest }: { density?: Pick<ListFilterDensity, 'filterPadding'> } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('sticky top-0 z-40 bg-[rgb(var(--color-card))] rounded-t-lg', density.filterPadding, 'pb-head', className)}
      data-list-toolbar=""
      {...rest}
    >
      {children}
    </div>
  );
}

/** The part of a ListCard under the toolbar: messages, the table, or what stands in its place. */
export function ListCardBody({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('space-y-head px-list-x pb-list-y', className)} {...rest} />;
}

/** First toolbar row: search, Filters, Reset on the left and view controls pushed right by ListToolbarEnd. */
export function ListToolbarRow({ className, ...rest }: React.ComponentProps<'div'>) {
  return <div className={cn('flex flex-wrap items-center gap-x-toolbar gap-y-head', className)} data-action-row {...rest} />;
}

export function ListToolbarEnd({ children }: { children: React.ReactNode }) {
  return <div className="ml-auto flex items-center gap-toolbar shrink-0">{children}</div>;
}

/**
 * Select-all of a list of cards: the first child of the filter row, before every filter. It stands on
 * the line of the controls, above the checkboxes of the cards. A table has select-all in its header.
 */
export function ListToolbarSelectAll({ id, checked, onChange, label, summary }: {
  id: string;
  checked: boolean;
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  /** Accessible name; "Select all" when the page has no better one. */
  label?: string;
  /** How many are selected; shown beside the checkbox. */
  summary?: React.ReactNode;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="flex h-control shrink-0 items-center gap-toolbar self-end ps-[calc(var(--ui-space-card-x)+1px)]">
      <Checkbox id={id} checked={checked} onChange={onChange} aria-label={label ?? t('common.selectAll', { defaultValue: 'Select all' })} />
      {summary ? <span className="whitespace-nowrap text-sm font-medium text-[rgb(var(--color-text-500))]">{summary}</span> : null}
    </div>
  );
}

export function ListToolbarSearchInput(props: React.ComponentProps<typeof Input>) {
  return <Input className="w-full text-sm" containerClassName="flex-1 min-w-[260px] max-w-[460px]" {...props} />;
}

export function ListToolbarFiltersToggle({ id, open, activeCount, label, onToggle, ...rest }: {
  id: string;
  open: boolean;
  activeCount: number;
  label: React.ReactNode;
  onToggle: () => void;
} & Omit<ButtonProps, 'id' | 'onClick' | 'variant' | 'children'>) {
  return (
    <Button
      id={id}
      variant={open ? 'soft' : 'outline'}
      onClick={onToggle}
      className="shrink-0 flex items-center"
      {...rest}
    >
      <Filter className="h-4 w-4" />
      {label}
      {activeCount > 0 && (
        <span className="chip-primary inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold">
          {activeCount}
        </span>
      )}
    </Button>
  );
}

/** Reset keeps its place (invisible) while nothing is filtered, so the toolbar does not shift. */
export function ListToolbarResetButton({ id, active, label, onClick }: {
  id: string;
  active: boolean;
  label: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onClick}
      className={`shrink-0 flex items-center ${active ? 'text-gray-500 hover:text-gray-700' : 'invisible'}`}
      id={id}
      disabled={!active}
    >
      <XCircle className="h-4 w-4" />
      {label}
    </Button>
  );
}

export interface ListFilterChip {
  key: string;
  label: string;
  onRemove: () => void;
  /** Automation id for the chip's remove button. */
  removeId?: string;
  /** Translated accessible name for the remove button. The toolbar owns no strings. */
  removeLabel: string;
}

export function ListFilterChips({ chips, clearLabel, onClear }: {
  chips: ListFilterChip[];
  clearLabel?: React.ReactNode;
  onClear?: () => void;
}) {
  if (chips.length === 0) return null;
  return (
    <div className="flex items-center flex-wrap gap-2">
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="chip-primary inline-flex items-center gap-1.5 rounded-full border border-[rgb(var(--color-primary-100))] py-1 pl-2.5 pr-1.5 text-xs font-medium"
        >
          <span className="max-w-[220px] truncate" title={chip.label}>{chip.label}</span>
          <button
            type="button"
            id={chip.removeId}
            onClick={chip.onRemove}
            aria-label={chip.removeLabel}
            className="chip-primary inline-flex h-4 w-4 items-center justify-center rounded-full hover: hover:"
          >
            <XCircle className="h-3.5 w-3.5" />
          </button>
        </span>
      ))}
      {onClear && (
        <button
          type="button"
          onClick={onClear}
          className="ml-1 text-xs font-medium text-[rgb(var(--color-text-500))] underline-offset-2 hover:text-[rgb(var(--color-text-700))] hover:underline"
        >
          {clearLabel}
        </button>
      )}
    </div>
  );
}

/** The collapsible filter panel under the toolbar row; hold one or more ListFilterRow. */
export function ListFilterPanel({ children }: { children: React.ReactNode }) {
  return <div className="space-y-head pt-head border-t border-gray-100 dark:border-[rgb(var(--color-border-200))]">{children}</div>;
}

export function ListFilterRow({ density = LIST_BASE, children }: { density?: Pick<ListFilterDensity, 'filterGap' | 'filterControlClass'>; children: React.ReactNode }) {
  return <div className={`flex items-center flex-wrap ${density.filterGap} ${density.filterControlClass}`}>{children}</div>;
}
