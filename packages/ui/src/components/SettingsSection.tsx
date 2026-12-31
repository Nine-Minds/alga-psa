'use client';

import React from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../lib/utils';
import { Card, CardDescription, CardTitle } from './Card';
import { Label } from './Label';
import { Switch } from './Switch';
import '../styles/settings-section.css';

/** The sections of a settings page, one block apart. */
export function SettingsSections({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('space-y-block', className)} data-settings-sections>{children}</div>;
}

interface SettingsSectionProps {
  id?: string;
  title: React.ReactNode;
  /** The state of what the group is about, beside its title: `Badge`. */
  badges?: React.ReactNode;
  description?: React.ReactNode;
  /** The fields: `SettingsField`, `SettingsSwitchField`, `SettingsPart`, or anything else. */
  children: React.ReactNode;
  /** Makes the heading a button that folds the fields away; `id` goes on that button. */
  collapse?: { id: string; collapsed: boolean; onToggle: () => void };
  /**
   * The heading stands above the content at every width. Only for content that does not fit
   * at the right: a table that hides a column in a 1440 px window, two panes side by side.
   */
  wide?: boolean;
  /** Controls for the group as a whole, beside its title. An "Add" button stands under the table instead. */
  actions?: React.ReactNode;
  /** `danger` marks a group that deletes or disconnects something. */
  tone?: 'default' | 'danger';
  className?: string;
}

// The columns follow the card's own width, not the window's, so the sidebar never squeezes them.
const TWO_COLUMNS = '@[900px]:grid-cols-[minmax(0,300px)_minmax(0,1fr)] @[900px]:gap-x-8';

// A word wider than the heading, such as a German compound, breaks instead of running under the
// controls beside it: with a hyphen where the browser knows the language. Shorter words stay whole.
const LONG_WORDS = '[overflow-wrap:anywhere] supports-[hyphenate-limit-chars:20]:hyphens-auto [hyphenate-limit-chars:20_8_8]';

/**
 * One setting group: what it is at the left, its fields at the right. In a card
 * under 900px wide the heading stands above the fields.
 */
export function SettingsSection({
  id,
  title,
  badges,
  description,
  children,
  collapse,
  wide = false,
  actions,
  tone = 'default',
  className,
}: SettingsSectionProps) {
  const cardTitle = <CardTitle className={tone === 'danger' ? 'text-destructive' : undefined}>{title}</CardTitle>;
  const badgeRow = badges ? <div className="flex flex-wrap items-center gap-2">{badges}</div> : null;
  const text = (
    <div className={cn('min-w-0 space-y-title', LONG_WORDS)}>
      {badgeRow && !collapse ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {cardTitle}
          {badgeRow}
        </div>
      ) : cardTitle}
      {description ? <CardDescription>{description}</CardDescription> : null}
    </div>
  );
  const open = !collapse?.collapsed;
  const foldButton = collapse ? (
    <button
      id={collapse.id}
      type="button"
      onClick={collapse.onToggle}
      aria-expanded={open}
      className="flex w-full items-start gap-3 text-left"
    >
      <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} />
      {text}
    </button>
  ) : null;
  // A badge is not part of the button's name, so it stands beside the button that folds the group.
  const heading = foldButton && badgeRow ? (
    <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
      <div className="min-w-0 flex-[1_1_12rem]">{foldButton}</div>
      {badgeRow}
    </div>
  ) : foldButton ?? text;

  return (
    // `data-card`: a group keeps the width of the groups around it. A table in it ends its own frame.
    <Card data-card={undefined} id={id} className={cn('@container p-card', tone === 'danger' && 'border-destructive/50', className)}>
      <div className={cn('grid grid-cols-[minmax(0,1fr)] items-start gap-y-card-head', open && !wide && TWO_COLUMNS)}>
        {actions ? (
          <div className="flex flex-wrap items-start justify-between gap-toolbar" data-action-row>
            {/* The basis keeps a long description from pushing the actions to the next line. */}
            <div className="min-w-0 flex-[1_1_12rem]">{heading}</div>
            <div className="flex flex-wrap items-center gap-toolbar">{actions}</div>
          </div>
        ) : heading}
        {/* `data-settings-group` gives the dropdowns, dates and number fields their one width. */}
        {open ? <div className="min-w-0 space-y-field" data-settings-group>{children}</div> : null}
      </div>
    </Card>
  );
}

/**
 * A table of a group with the filter row above it. A group is as wide as the groups around it and its
 * table often is not; in this holder the filter row ends where the table does (useTableCard), so what
 * stands at the end of the row stands above the last column.
 */
export function SettingsList({ children }: { children: React.ReactNode }) {
  return <div className="space-y-field" data-list-card="">{children}</div>;
}

interface SettingsFieldProps {
  /** Leave out when the control draws its own label; give that control `containerClassName="mb-0"`. */
  label?: React.ReactNode;
  htmlFor?: string;
  help?: React.ReactNode;
  helpId?: string;
  children: React.ReactNode;
  className?: string;
}

/** A control with its label above it and its help text under it, both close to it. */
export function SettingsField({ label, htmlFor, help, helpId, children, className }: SettingsFieldProps) {
  return (
    <div className={className}>
      {label ? <Label htmlFor={htmlFor} className="mb-label block !leading-5">{label}</Label> : null}
      {children}
      {help ? <p id={helpId} className="mt-help max-w-prose text-sm text-muted-foreground">{help}</p> : null}
    </div>
  );
}

interface SettingsSwitchFieldProps {
  id: string;
  checked: boolean | undefined;
  onCheckedChange: (checked: boolean) => void;
  label: React.ReactNode;
  help?: React.ReactNode;
  disabled?: boolean;
  'data-automation-id'?: string;
}

/** A switch with its label and help text beside it. */
export function SettingsSwitchField({ label, help, ...control }: SettingsSwitchFieldProps) {
  return (
    <div className="flex items-center gap-2">
      <Switch {...control} />
      <div className="min-w-0">
        <Label htmlFor={control.id} className="block !leading-5">{label}</Label>
        {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}
      </div>
    </div>
  );
}

/** A second subject inside a section, under a line and a heading of its own. As the first thing in a section it has no line. */
export function SettingsPart({ title, help, children }: { title: React.ReactNode; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-field border-t border-border pt-field" data-settings-part>
      <div className="space-y-title">
        <h3 className="font-semibold leading-5">{title}</h3>
        {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}
      </div>
      {children}
    </div>
  );
}

/**
 * Controls in one row: a field and its button, filters, the buttons of a group. A labelled
 * control and a bare button end on the same line, and a narrow row wraps. Two controls that
 * stand beside each other always stand in this row, so nothing else sets their distance.
 * In a group a dropdown in this row is as wide as its text, so its neighbours stay beside it.
 */
export function SettingsRow({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    // A labelled select brings a bottom margin for a stack of fields, which would lift it out of the line.
    <div className={cn('flex flex-wrap items-end gap-toolbar [&>*]:mb-0', className)} data-settings-row>
      {children}
    </div>
  );
}

/** Read-only facts, one per line. */
export function SettingsFacts({ children }: { children: React.ReactNode }) {
  return <dl className="space-y-fact text-sm">{children}</dl>;
}

/** Something the group knows but nobody edits here: a status, a DNS value. */
export function SettingsFact({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}
