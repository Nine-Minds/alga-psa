'use client';

import * as React from 'react';
import { CalendarRange, Check, ChevronDown } from 'lucide-react';
import type { IContact, ITag, ITeam, IUser } from '@alga-psa/types';
import { choiceParam, dateParam, flagParam, sameListValue, textListParam, textParam, type ListParam } from '../lib/listAddress';
import { dateFromString, dateToString } from '../lib/dateInput';
import { numberToText, textToNumber } from '../lib/numberText';
import { useFormatters, useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import type { ClientPickerStatusFilter } from './AsyncClientPicker';
import { Button } from './Button';
import { ClientPicker } from './ClientPicker';
import { ContactPicker } from './ContactPicker';
import CustomSelect from './CustomSelect';
import { DatePicker } from './DatePicker';
import { DateTimePicker } from './DateTimePicker';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './DropdownMenu';
import { Input } from './Input';
import { Label } from './Label';
import { useDebouncedSearchField } from './ListToolbar';
import MultiUserAndTeamPicker, { type GetTeamAvatarUrlsBatch, type MultiUserAndTeamPickerPinnedOption, type MultiUserAndTeamPickerUser } from './MultiUserAndTeamPicker';
import { NumericInput } from './NumericInput';
import { Popover, PopoverContent, PopoverTrigger } from './Popover';
import { Switch } from './Switch';
import { TagFilter } from './tags/TagFilter';
import UserPicker, { type GetUserAvatarUrlsBatch } from './UserPicker';

/**
 * The filters of a list. A screen describes each one once, with a builder below, and gives them to
 * `useListController`; the toolbar, the count, the chips and the page address follow from that.
 *
 * The name of a filter stands inside its control, as the placeholder, and gives way to the chosen
 * value. Only a switch has its name beside it. Do not put a label above a filter. The rules are in
 * docs/ui/design_guidelines.md ("List filters").
 */

export interface ListFilterControlProps<V> {
  /** Inside a column popover, show choices directly instead of nesting a second menu. */
  inline?: boolean;
  id: string;
  /** Shown in the control while nothing is chosen. */
  name: string;
  value: V;
  onChange: (value: V) => void;
  /** Changes when the whole list is reset. A control that holds input back drops it then. */
  resetCount?: number;
  /** The values of every filter of the list, for a control that offers less by another filter. */
  values?: Readonly<Record<string, unknown>>;
}

export interface ListFilterText {
  formatDate: (value: Date, options?: Intl.DateTimeFormatOptions) => string;
  /** Empty until the name is loaded. The filter names the clients it needs in `clientIds`. */
  clientName: (clientId: string) => string;
}

export interface ListFilterValueChip<V> {
  key: string;
  /** The whole text of the chip. */
  label: string;
  /** The value of the filter once this chip is removed. */
  without: V;
}

export interface ListFilter<K extends string = string, V = any> extends ListParam<V> {
  key: K;
  name: string;
  defaultValue: V;
  /** The chosen value in words, for the chip. */
  valueText: (value: V, text: ListFilterText) => string;
  /** The whole text of the chip, where "name: value" would say it badly. */
  chipText?: (value: V, text: ListFilterText) => string;
  /** One chip for each chosen value instead of one for the filter. It still counts as one filter. */
  chips?: (value: V, text: ListFilterText) => ReadonlyArray<ListFilterValueChip<V>>;
  /** The clients whose names `valueText` asks for. */
  clientIds?: (value: V) => string[];
  /** Only a link sets this filter. It has no control, so its chip shows whenever it is active. */
  linkOnly?: boolean;
  /**
   * What the control can show. It is as wide as the widest of these, up to a limit, so choosing a
   * value moves no other control and never sends the filters behind the button.
   */
  texts: readonly string[];
  /** The control shows its text whole, whatever the limit. For a switch: nothing else repeats its name. */
  wholeText?: boolean;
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
  values?: Readonly<Record<string, unknown>>;
}

export function isListFilterActive<V>(filter: ListFilter<string, V>, value: V): boolean {
  return !sameListValue(filter, value, filter.defaultValue);
}

/**
 * One value from a few. Say how the list starts: `all` is the option that filters nothing, and the
 * control shows the filter's name while it is chosen; with `defaultValue` the list starts filtered,
 * and the control always shows a value. With `optionsLoadLater` the list opens before its options
 * are known, so a value from the address is taken as it is and shows once its option arrives. With
 * `missing` it also shows if its option never does, e.g. because the record was retired.
 */
export function selectFilter<const K extends string, const V extends string>({ key, name, options, optionsLoadLater, missing, ...start }: {
  key: K;
  name: string;
  /** `color` puts a dot before the label, e.g. for a priority; `icon` stands in its place. */
  options: ReadonlyArray<{ value: V; label: string; color?: string; icon?: React.ReactNode }>;
  optionsLoadLater?: boolean;
  /** What to call a value without an option; undefined while the options are still to come. */
  missing?: (value: V) => string | undefined;
} & ({ all: NoInfer<V>; defaultValue?: never } | { defaultValue: NoInfer<V>; all?: never })): ListFilter<K, V> {
  const unset = start.all;
  const chosen = (value: V) => {
    const label = missing?.(value);
    return options.find((option) => option.value === value) ?? (label === undefined ? undefined : { value, label, color: undefined, icon: undefined });
  };
  return {
    ...(optionsLoadLater ? textParam as unknown as ListParam<V> : choiceParam(options.map((option) => option.value))),
    key,
    name,
    defaultValue: (unset ?? start.defaultValue) as V,
    valueText: (value) => chosen(value)?.label ?? (optionsLoadLater ? '…' : value),
    texts: [name, ...options.filter((option) => option.value !== unset).map((option) => option.label)],
    render: ({ id, value, onChange, inline }) => {
      if (inline) return (
        <div className="max-h-64 overflow-y-auto">
          {options.map(item => (
            <button type="button" key={item.value} aria-pressed={value === item.value}
              className="flex w-full items-center justify-between rounded p-2 text-left text-sm hover:bg-[rgb(var(--color-table-row-alt))]"
              onClick={() => onChange(item.value)}>
              {item.label}{value === item.value && <Check className="h-4 w-4" />}
            </button>
          ))}
        </div>
      );
      const option = chosen(value);
      return (
        <CustomSelect
          id={id}
          options={(option && !options.includes(option) ? [...options, option] : options).map(({ color, icon, ...shown }) => (color || icon ? {
            ...shown,
            textValue: shown.label,
            label: (
              <span className="flex items-center gap-2">
                {icon ?? <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
                {shown.label}
              </span>
            ),
          } : shown))}
          value={value === unset || !option ? null : value}
          onValueChange={(next) => onChange(next as V)}
          placeholder={name}
          showPlaceholderInDropdown={false}
        />
      );
    },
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

export interface ListDateRange {
  /** `yyyy-MM-dd`, or an ISO time in a range with times; empty for an open end. */
  from: string;
  to: string;
}

/** A usual period, offered as a button above the two days, e.g. "Last 7 days". */
export interface ListDatePreset {
  key: string;
  label: string;
  range: () => ListDateRange;
}

const NO_DATES: ListDateRange = { from: '', to: '' };

/** The ends of a range: days, or points in time. */
const DAYS = {
  param: dateParam,
  toDate: dateFromString,
  toText: dateToString,
  format: { dateStyle: 'medium' },
} as const;
const TIMES: Omit<typeof DAYS, 'format'> & { format: Intl.DateTimeFormatOptions } = {
  param: {
    parse: ([raw]) => (raw === '' || !Number.isNaN(Date.parse(raw)) ? raw : undefined),
    serialize: (value) => [value],
  },
  toDate: (value) => (value ? new Date(value) : undefined),
  toText: (date) => date?.toISOString() ?? '',
  format: { dateStyle: 'medium', timeStyle: 'short' },
};

function DateRangeFilterControl({ id, name, value, onChange, time, presets }: ListFilterControlProps<ListDateRange> & {
  time: boolean;
  presets?: readonly ListDatePreset[];
}) {
  const [open, setOpen] = React.useState(false);
  const { t } = useTranslation('common');
  const { formatDate } = useFormatters();
  const { toDate, toText } = time ? TIMES : DAYS;
  const Picker = time ? DateTimePicker : DatePicker;
  const text = rangeText(value, formatDate, time);
  const fromLabel = t('form.fromDate', { defaultValue: 'From date' });
  const toLabel = t('form.toDate', { defaultValue: 'To date' });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id={id} variant="outline" className="w-full justify-between gap-2 px-3" title={text ? `${name}: ${text}` : undefined}>
          <span className="min-w-0 truncate">{text || name}</span>
          <CalendarRange className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className={cn('space-y-toolbar', time ? 'w-80' : 'w-64')} aria-label={name}>
        {presets && (
          <div className="flex flex-wrap gap-toolbar">
            {presets.map((preset) => (
              <Button
                key={preset.key}
                id={`${id}-${preset.key}`}
                variant="outline"
                size="sm"
                onClick={() => {
                  onChange(preset.range());
                  setOpen(false);
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        )}
        {/* The placeholder of a field with a time is the shape of a date, so its name stands above it. */}
        {time && <Label htmlFor={`${id}-from`}>{fromLabel}</Label>}
        <Picker
          id={`${id}-from`}
          label={fromLabel}
          placeholder={fromLabel}
          clearable
          value={toDate(value.from)}
          maxDate={toDate(value.to)}
          onChange={(date) => onChange({ ...value, from: toText(date) })}
        />
        {time && <Label htmlFor={`${id}-to`}>{toLabel}</Label>}
        <Picker
          id={`${id}-to`}
          label={toLabel}
          placeholder={toLabel}
          clearable
          value={toDate(value.to)}
          minDate={toDate(value.from)}
          onChange={(date) => onChange({ ...value, to: toText(date) })}
        />
      </PopoverContent>
    </Popover>
  );
}

function rangeText({ from, to }: ListDateRange, formatDate: ListFilterText['formatDate'], time: boolean): string {
  if (!from && !to) return '';
  const { toDate, format } = time ? TIMES : DAYS;
  const end = (value: string) => (value ? formatDate(toDate(value)!, format) : '');
  return from === to ? end(from) : `${end(from)} – ${end(to)}`.trim();
}

/**
 * A period: two days, either of which may stay open. One control and one name for both. With `time`
 * the ends are points in time. `presets` are periods to choose with one click.
 */
export function dateRangeFilter<const K extends string>({ key, name, defaultValue = NO_DATES, time = false, presets }: {
  key: K;
  name: string;
  defaultValue?: ListDateRange;
  time?: boolean;
  presets?: readonly ListDatePreset[];
}): ListFilter<K, ListDateRange> {
  const { param } = time ? TIMES : DAYS;
  return {
    parse: ([from, to = '']) => {
      const range = { from: param.parse([from]), to: param.parse([to]) };
      return range.from === undefined || range.to === undefined ? undefined : range as ListDateRange;
    },
    serialize: ({ from, to }) => [from, to],
    key,
    name,
    defaultValue,
    valueText: (value, { formatDate }) => rangeText(value, formatDate, time),
    texts: [name, '00 000 0000 – 00 000 0000'],
    render: (control) => <DateRangeFilterControl {...control} time={time} presets={presets} />,
  };
}

function TextFilterControl({ id, name, value, onChange, resetCount, number, min, placeholder = name }: ListFilterControlProps<string> & {
  number?: boolean;
  min?: number;
  placeholder?: string;
}) {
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

  const field = {
    id,
    placeholder,
    'aria-label': name,
    onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter') flush(); },
    onBlur: flush,
    className: 'w-full min-w-0',
  };
  return number ? (
    <NumericInput
      {...field}
      maxDecimals={0}
      min={min}
      value={textToNumber(draft)}
      onChange={(next) => setDraft(numberToText(next))}
    />
  ) : (
    <Input {...field} type="text" value={draft} onChange={(event) => setDraft(event.target.value)} />
  );
}

/**
 * A second text to look for, beside the search field. It applies as you type, like the search.
 * `placeholder` may say what an empty field means, where that is not "anything".
 */
export function textFilter<const K extends string>({ key, name, number, min, placeholder }: {
  key: K;
  name: string;
  /** A whole number, with `min` as its lowest. */
  number?: boolean;
  min?: number;
  placeholder?: string;
}): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name,
    defaultValue: '',
    valueText: (value) => value,
    texts: [placeholder ?? name],
    render: (control) => <TextFilterControl {...control} number={number} min={min} placeholder={placeholder} />,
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

/**
 * Several values from a few. With some chosen the control shows its name and their number. A list
 * that starts with some gives them as `defaultValue`, and in `none` what the chip says without any.
 */
export function multiSelectFilter<const K extends string>({ key, name, options, defaultValue = [], none = '' }: {
  key: K;
  name: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  defaultValue?: string[];
  none?: string;
}): ListFilter<K, string[]> {
  // In the order of the options, so that the same choice is always the same value.
  const place = (value: string) => {
    const index = options.findIndex((option) => option.value === value);
    return index < 0 ? options.length : index;
  };
  return {
    ...textListParam,
    key,
    name,
    defaultValue,
    valueText: (value) => value.map((chosen) => options.find((option) => option.value === chosen)?.label ?? chosen).join(', ') || none,
    texts: [`${name} (00)`],
    render: ({ id, value, onChange, inline }) => inline ? (
      <div className="max-h-64 overflow-y-auto">
        {options.map(option => (
          <label key={option.value} className="flex cursor-pointer items-center gap-2 rounded p-2 text-sm hover:bg-[rgb(var(--color-table-row-alt))]">
            <input type="checkbox" checked={value.includes(option.value)} onChange={event =>
              onChange(event.target.checked ? [...value, option.value].sort((a, b) => place(a) - place(b)) : value.filter(other => other !== option.value))} />
            {option.label}
          </label>
        ))}
      </div>
    ) : (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button id={id} variant="outline" className="w-full justify-between gap-2 px-3">
            <span className="min-w-0 truncate">{value.length > 0 ? `${name} (${value.length})` : name}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
          {options.map((option) => {
            const checked = value.includes(option.value);
            return (
              <DropdownMenuItem
                key={option.value}
                id={`${id}-${option.value}`}
                role="menuitemcheckbox"
                aria-checked={checked}
                className="justify-between gap-4"
                // The menu stays open, so that several can be chosen in one go.
                onSelect={(event) => {
                  event.preventDefault();
                  onChange(checked
                    ? value.filter((other) => other !== option.value)
                    : [...value, option.value].sort((a, b) => place(a) - place(b)));
                }}
              >
                {option.label}
                <Check className={cn('h-4 w-4 shrink-0', !checked && 'invisible')} />
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    ),
  };
}

/**
 * On or off, as a switch. The one filter whose name stands beside its control. A switch that starts
 * on gives `offText`, what its chip says once it is off. `usable` says when the other filters give
 * it a meaning; clear it with `adjust` when they no longer do.
 */
export function toggleFilter<const K extends string>({ key, name, offText, usable }: {
  key: K;
  name: string;
  offText?: string;
  usable?: (values: Readonly<Record<string, unknown>>) => boolean;
}): ListFilter<K, boolean> {
  return {
    ...flagParam,
    key,
    name,
    defaultValue: offText !== undefined,
    valueText: () => offText ?? name,
    chipText: () => offText ?? name,
    texts: [name],
    wholeText: true,
    render: ({ id, value, onChange, values = {} }) => (
      // A filter row gives each button in it the height of a field. The track of a switch keeps its own.
      <div className="flex h-control items-center gap-2 [--ui-list-control-height:25px]">
        <Switch id={id} checked={value} onCheckedChange={onChange} disabled={!value && usable?.(values) === false} className="shrink-0" />
        <Label htmlFor={id} className="cursor-pointer whitespace-nowrap text-[13px]">{name}</Label>
      </div>
    ),
  };
}

function ClientFilterControl({ id, name, value, onChange, offers }: ListFilterControlProps<string> & { offers: ClientPickerStatusFilter }) {
  const [status, setStatus] = React.useState(offers);
  return (
    <ClientPicker
      id={id}
      selectedClientId={value || null}
      onSelect={(clientId) => onChange(clientId ?? '')}
      filterState={status}
      onFilterStateChange={setStatus}
      placeholder={name}
    />
  );
}

/**
 * One client. The screen stands inside a `ClientPickerSearchProvider`, as every screen of the MSP app does.
 * `offers` says which clients the picker lists when it opens: 'all' for records that outlive a client.
 */
export function clientFilter<const K extends string>({ key, name, offers = 'active' }: {
  key: K;
  name: string;
  offers?: ClientPickerStatusFilter;
}): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name,
    defaultValue: '',
    valueText: (value, { clientName }) => clientName(value) || '…',
    clientIds: (value) => (value ? [value] : []),
    // The name of a client can have any length: room for a usual one.
    texts: [name, '0000000000000000'],
    render: (control) => <ClientFilterControl {...control} offers={offers} />,
  };
}

/** One user. `anyone` is the option that filters nothing; internal users only, unless `userType` says otherwise. */
export function userFilter<const K extends string>({ key, name, anyone, users, userType = 'internal', getUserAvatarUrlsBatch }: {
  key: K;
  name: string;
  anyone: string;
  users: IUser[];
  /** Null for users of every type. */
  userType?: string | string[] | null;
  getUserAvatarUrlsBatch?: GetUserAvatarUrlsBatch;
}): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name,
    defaultValue: '',
    valueText: (value) => {
      const user = users.find((candidate) => candidate.user_id === value);
      return user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.email : '…';
    },
    // The name of a user can have any length: room for a usual one, with the avatar.
    texts: [name, '00000000000000000000'],
    render: ({ id, value, onChange }) => (
      <UserPicker
        id={id}
        value={value}
        onValueChange={onChange}
        users={users}
        getUserAvatarUrlsBatch={getUserAvatarUrlsBatch}
        userTypeFilter={userType}
        labelStyle="none"
        buttonWidth="full"
        placeholder={name}
        unassignedLabel={anyone}
      />
    ),
  };
}

const UNASSIGNED = 'unassigned';
const TEAM = 'team:';

interface Assignees {
  userIds: readonly string[];
  teamIds: readonly string[];
  unassigned: boolean;
}

/** The value of an `assigneeFilter` for these users and teams; the reverse of `splitAssignees`. */
export function joinAssignees({ userIds, teamIds, unassigned }: Assignees): string[] {
  return [...userIds, ...teamIds.map((teamId) => `${TEAM}${teamId}`), ...(unassigned ? [UNASSIGNED] : [])];
}

/** What the value of an `assigneeFilter` holds. */
export function splitAssignees(value: readonly string[]): { userIds: string[]; teamIds: string[]; unassigned: boolean } {
  return {
    userIds: value.filter((one) => one !== UNASSIGNED && !one.startsWith(TEAM)),
    teamIds: value.filter((one) => one.startsWith(TEAM)).map((one) => one.slice(TEAM.length)),
    unassigned: value.includes(UNASSIGNED),
  };
}

interface AssigneeFilterSource {
  users: MultiUserAndTeamPickerUser[];
  /** Without teams the filter offers users only. */
  teams?: ITeam[];
  /** The picker shows its search by itself once the list is long. */
  showSearch?: boolean;
  /** Choices above the users, such as "Me". Their values count as users. */
  pinnedOptions?: MultiUserAndTeamPickerPinnedOption[];
  getUserAvatarUrlsBatch?: GetUserAvatarUrlsBatch;
  getTeamAvatarUrlsBatch?: GetTeamAvatarUrlsBatch;
}

function AssigneeFilterControl({ id, name, value, onChange, ...source }: ListFilterControlProps<string[]> & AssigneeFilterSource) {
  // The picker reports users, teams and "unassigned" one after the other, also when it clears all.
  const latest = React.useRef(value);
  latest.current = value;
  const change = (part: Partial<ReturnType<typeof splitAssignees>>) => {
    latest.current = joinAssignees({ ...splitAssignees(latest.current), ...part });
    onChange(latest.current);
  };
  const { userIds, teamIds, unassigned } = splitAssignees(value);
  return (
    <MultiUserAndTeamPicker
      id={id}
      {...source}
      values={userIds}
      onValuesChange={(next) => change({ userIds: next })}
      teamValues={teamIds}
      onTeamValuesChange={(next) => change({ teamIds: next })}
      filterMode
      includeUnassigned={unassigned}
      onUnassignedChange={(next) => change({ unassigned: next })}
      compactDisplay
      placeholder={name}
    />
  );
}

/** Any of several users and teams, and what nobody has. `splitAssignees` takes the value apart. */
export function assigneeFilter<const K extends string>({ key, name, unassigned, ...source }: {
  key: K;
  name: string;
  /** What the chip calls the choice of "nobody". */
  unassigned: string;
} & AssigneeFilterSource): ListFilter<K, string[]> {
  return {
    ...textListParam,
    key,
    name,
    defaultValue: [],
    valueText: (value) => {
      const chosen = splitAssignees(value);
      return [
        ...chosen.userIds.map((userId) => {
          const user = source.users.find((candidate) => candidate.user_id === userId);
          return user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '…';
        }),
        ...chosen.teamIds.map((teamId) => source.teams?.find((team) => team.team_id === teamId)?.team_name ?? '…'),
        ...(chosen.unassigned ? [unassigned] : []),
      ].join(', ');
    },
    texts: [name, '00000000000000000000'],
    render: (control) => <AssigneeFilterControl {...control} {...source} />,
  };
}

/** One contact. `clientKey` is the key of the client filter: with a client chosen, only its contacts are offered. */
export function contactFilter<const K extends string>({ key, name, contacts, clientKey, onAddNew }: {
  key: K;
  name: string;
  contacts: IContact[];
  clientKey?: string;
  onAddNew?: () => void;
}): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name,
    defaultValue: '',
    valueText: (value) => contacts.find((contact) => contact.contact_name_id === value)?.full_name ?? '…',
    texts: [name, '00000000000000000000'],
    render: ({ id, value, onChange, values }) => (
      <ContactPicker
        id={id}
        contacts={contacts}
        value={value}
        onValueChange={onChange}
        clientId={(clientKey && values?.[clientKey] as string) || undefined}
        placeholder={name}
        labelStyle="none"
        buttonWidth="full"
        onAddNew={onAddNew}
      />
    ),
  };
}

/**
 * A filter that only a link sets, such as "the emails of this ticket". Its chip is the one place
 * that says so, and the way to take it off; `text` is what the chip says.
 */
export function linkFilter<const K extends string>({ key, text }: { key: K; text: string }): ListFilter<K, string> {
  return {
    ...textParam,
    key,
    name: text,
    defaultValue: '',
    valueText: () => text,
    chipText: () => text,
    linkOnly: true,
    texts: [],
    render: () => null,
  };
}

/** Any other picker. It fills the width it is given and shows `name` while nothing is chosen. */
export function customFilter<const K extends string, V>(filter: ListFilter<K, V>): ListFilter<K, V> {
  return filter;
}

const cellClass = (filter: ListFilter) =>
  cn('grid shrink-0 grid-cols-[minmax(0,auto)]', !filter.wholeText && 'min-w-[7rem] max-w-[15rem]');

/**
 * Drawn by the stylesheet, so neither a screen reader nor a page search finds these texts. In the
 * type of `ListFilterRow`, with room for the padding, the border and the icon of a control.
 */
function ListFilterTexts({ texts }: { texts: readonly string[] }) {
  return Array.from(new Set(texts), (text) => (
    <span
      key={text}
      aria-hidden="true"
      data-text={text}
      className="invisible h-0 overflow-hidden whitespace-nowrap pe-[52px] text-[13px] font-medium before:content-[attr(data-text)]"
    />
  ));
}

/** One filter control. Only its texts set the width, so the control can change without moving a neighbour. */
export function ListFilterCell({ filter, id, value, onChange, resetCount, values }: BoundListFilter) {
  return (
    <div role="group" aria-label={filter.name} title={filter.name} data-list-filter={filter.key} className={cellClass(filter)}>
      <div className="w-0 min-w-full">{filter.render({ id, name: filter.name, value, onChange, resetCount, values })}</div>
      <ListFilterTexts texts={filter.texts} />
    </div>
  );
}

/** As wide as the filter's cell, without the control: a toolbar measures filters that do not stand in its row. */
export function ListFilterWidth({ filter }: { filter: ListFilter }) {
  return <div className={cellClass(filter)}><ListFilterTexts texts={filter.texts} /></div>;
}
