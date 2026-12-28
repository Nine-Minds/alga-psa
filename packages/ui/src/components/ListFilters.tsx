'use client';

import * as React from 'react';
import type { ITag } from '@alga-psa/types';
import { choiceParam, dateParam, sameListValue, textListParam, textParam, type ListParam } from '../lib/listAddress';
import { dateFromString, dateToString } from '../lib/dateInput';
import CustomSelect from './CustomSelect';
import { DatePicker } from './DatePicker';
import { Input } from './Input';
import { useDebouncedSearchField } from './ListToolbar';
import { TagFilter } from './tags/TagFilter';

/**
 * The filters of a list. A screen describes each one once, with a builder below, and gives them to
 * `useListController`; the toolbar, the count, the chips and the page address follow from that.
 *
 * The name of a filter stands inside its control, as the placeholder, and gives way to the chosen
 * value. There is no other form: do not put a label above a filter. The rules are in
 * docs/ui/design_guidelines.md ("List filters").
 */

export interface ListFilterControlProps<V> {
  id: string;
  /** Shown in the control while nothing is chosen. */
  name: string;
  value: V;
  onChange: (value: V) => void;
  /** Changes when the whole list is reset. A control that holds input back drops it then. */
  resetCount?: number;
}

export interface ListFilterText {
  formatDate: (value: Date, options?: Intl.DateTimeFormatOptions) => string;
}

export interface ListFilter<K extends string = string, V = any> extends ListParam<V> {
  key: K;
  name: string;
  defaultValue: V;
  /** The chosen value in words, for the chip. */
  valueText: (value: V, text: ListFilterText) => string;
  /**
   * What the control can show. It is as wide as the widest of these, up to a limit, so choosing a
   * value moves no other control and never sends the filters behind the button.
   */
  texts: readonly string[];
  render: (control: ListFilterControlProps<V>) => React.ReactNode;
}

/** The values of a list of filters, by filter key. */
export type ListFilterValues<F extends readonly ListFilter[]> = {
  [Filter in F[number] as Filter['key']]: Filter extends ListFilter<string, infer V> ? V : never;
};

/** A filter with its current value, as the toolbar shows it. */
export interface BoundListFilter {
  filter: ListFilter;
  id: string;
  value: any;
  /** Differs from the value the list starts with. */
  active: boolean;
  onChange: (value: any) => void;
  clear: () => void;
  resetCount?: number;
}

export function isListFilterActive<V>(filter: ListFilter<string, V>, value: V): boolean {
  return !sameListValue(filter, value, filter.defaultValue);
}

/**
 * One value from a few. Say how the list starts: `all` is the option that filters nothing, and the
 * control shows the filter's name while it is chosen; with `defaultValue` the list starts filtered,
 * and the control always shows a value.
 */
export function selectFilter<const K extends string, const V extends string>({ key, name, options, ...start }: {
  key: K;
  name: string;
  options: ReadonlyArray<{ value: V; label: string }>;
} & ({ all: NoInfer<V>; defaultValue?: never } | { defaultValue: NoInfer<V>; all?: never })): ListFilter<K, V> {
  const unset = start.all;
  return {
    ...choiceParam(options.map((option) => option.value)),
    key,
    name,
    defaultValue: (unset ?? start.defaultValue) as V,
    valueText: (value) => options.find((option) => option.value === value)?.label ?? value,
    texts: [name, ...options.filter((option) => option.value !== unset).map((option) => option.label)],
    render: ({ id, value, onChange }) => (
      <CustomSelect
        id={id}
        options={[...options]}
        value={value === unset ? null : value}
        onValueChange={(next) => onChange(next as V)}
        placeholder={name}
        showPlaceholderInDropdown={false}
      />
    ),
  };
}

/** A day, as `yyyy-MM-dd`; empty while none is chosen. */
export function dateFilter<const K extends string>({ key, name }: { key: K; name: string }): ListFilter<K, string> {
  return {
    ...dateParam,
    key,
    name,
    defaultValue: '',
    valueText: (value, { formatDate }) => formatDate(dateFromString(value)!, { dateStyle: 'medium' }),
    // A date in digits, and room for the clear button beside it.
    texts: [name, '00/00/0000 000'],
    render: ({ id, value, onChange }) => (
      <DatePicker
        id={id}
        label={name}
        placeholder={name}
        clearable
        value={dateFromString(value)}
        onChange={(date) => onChange(dateToString(date))}
      />
    ),
  };
}

function TextFilterControl({ id, name, value, onChange, resetCount }: ListFilterControlProps<string>) {
  const { draft, setDraft, flush } = useDebouncedSearchField(value, onChange);

  // Reset clears text that is still waiting. `value` does not change then, so it cannot tell.
  React.useEffect(() => {
    setDraft(value);
    // Only a reset counts: a new `value` must not replace what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetCount]);

  // The control goes away when the panel closes and when the filters move between row and panel.
  const latestFlush = React.useRef(flush);
  latestFlush.current = flush;
  React.useEffect(() => () => latestFlush.current(), []);

  return (
    <Input
      id={id}
      placeholder={name}
      aria-label={name}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter') flush(); }}
      onBlur={flush}
      className="w-full min-w-0"
    />
  );
}

/** A second text to look for, beside the search field. It applies as you type, like the search. */
export function textFilter<const K extends string>({ key, name }: { key: K; name: string }): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name,
    defaultValue: '',
    valueText: (value) => value,
    texts: [name],
    render: (control) => <TextFilterControl {...control} />,
  };
}

/** Tags. With some chosen the control shows its name and their number. `onOpen` may load the tags. */
export function tagsFilter<const K extends string>({ key, name, tags, onOpen }: {
  key: K;
  name: string;
  tags: ITag[];
  onOpen?: () => void;
}): ListFilter<K, string[]> {
  return {
    ...textListParam,
    key,
    name,
    defaultValue: [],
    valueText: (value) => value.join(', '),
    texts: [`${name} (00)`],
    render: ({ id, value, onChange }) => (
      <TagFilter
        id={id}
        tags={tags}
        selectedTags={value}
        onToggleTag={(tag) => onChange(value.includes(tag) ? value.filter((other) => other !== tag) : [...value, tag])}
        onClearTags={() => onChange([])}
        onOpen={onOpen}
        triggerLabel={name}
        selectedLabel={`${name} (${value.length})`}
        triggerClassName="w-full justify-start"
      />
    ),
  };
}

/** Any other picker. It fills the width it is given and shows `name` while nothing is chosen. */
export function customFilter<const K extends string, V>(filter: ListFilter<K, V>): ListFilter<K, V> {
  return filter;
}

const CELL = 'grid min-w-[7rem] max-w-[15rem] shrink-0 grid-cols-[minmax(0,auto)]';

/**
 * Drawn by the stylesheet, so neither a screen reader nor a page search finds these texts. In the
 * type of `ListFilterRow`, with room for the padding, the border and the icon of a control.
 */
function ListFilterTexts({ texts }: { texts: readonly string[] }) {
  return texts.map((text) => (
    <span
      key={text}
      aria-hidden="true"
      data-text={text}
      className="invisible h-0 overflow-hidden whitespace-nowrap pe-[52px] text-[13px] font-medium before:content-[attr(data-text)]"
    />
  ));
}

/** One filter control. Only its texts set the width, so the control can change without moving a neighbour. */
export function ListFilterCell({ filter, id, value, onChange, resetCount }: BoundListFilter) {
  return (
    <div role="group" aria-label={filter.name} title={filter.name} data-list-filter={filter.key} className={CELL}>
      <div className="w-0 min-w-full">{filter.render({ id, name: filter.name, value, onChange, resetCount })}</div>
      <ListFilterTexts texts={filter.texts} />
    </div>
  );
}

/** As wide as the filter's cell, without the control: a toolbar measures filters that do not stand in its row. */
export function ListFilterWidth({ filter }: { filter: ListFilter }) {
  return <div className={CELL}><ListFilterTexts texts={filter.texts} /></div>;
}
