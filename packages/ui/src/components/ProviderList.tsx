'use client';

import React from 'react';
import { cn } from '../lib/utils';
import BackNav, { type BackToKey } from './BackNav';
import { Button } from './Button';
import { Card } from './Card';

type ProviderTone = 'ok' | 'warning' | 'error' | 'off' | 'loading';
type ProviderLayout = 'list' | 'cards';

const DOT: Record<Exclude<ProviderTone, 'loading'>, string> = {
  ok: 'bg-success',
  warning: 'bg-warning',
  error: 'bg-destructive',
  off: 'border border-muted-foreground/60',
};

/** The state of a provider: a dot and its words. The same in a list row and in the line above an opened provider. */
export function ProviderState({ tone, label }: { tone: ProviderTone; label: React.ReactNode }) {
  if (tone === 'loading') {
    return (
      <span className="inline-block" role="status">
        <span className="block h-2 w-24 animate-pulse rounded bg-muted" aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </span>
    );
  }
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-sm', tone === 'off' ? 'text-muted-foreground' : 'text-foreground')}>
      <span className={cn('h-2 w-2 shrink-0 rounded-full', DOT[tone])} aria-hidden="true" />
      {label}
    </span>
  );
}

/** The round mark of a provider: its colour (`className`) and its letters or icon. A picture only; the name stands beside it. */
export function ProviderMark({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex h-10 w-10 shrink-0 items-center justify-center rounded-full font-bold text-white shadow-sm ring-1 ring-border',
        className,
      )}
    >
      {children}
    </span>
  );
}

const LayoutContext = React.createContext<ProviderLayout>('list');

interface ProviderListProps {
  id?: string;
  'aria-label': string;
  /** A sentence above the providers. */
  lead?: React.ReactNode;
  /** Buttons beside the lead. */
  actions?: React.ReactNode;
  /** `cards` puts two providers side by side. Any longer list keeps its rows. */
  layout?: ProviderLayout;
  /** `ProviderListRow`, one per provider. */
  children: React.ReactNode;
}

/**
 * The place where a provider is chosen: one row per provider, each with a button that opens its
 * settings. It is a list of things to open and not a setting group, so it stands directly on the page.
 */
export function ProviderList({ id, lead, actions, layout = 'list', children, 'aria-label': ariaLabel }: ProviderListProps) {
  return (
    <LayoutContext.Provider value={layout}>
      <div id={id} className="space-y-head">
        {lead || actions ? (
          <div className="flex flex-wrap items-center justify-between gap-toolbar">
            {lead ? <p className="min-w-0 flex-[1_1_16rem] text-sm text-muted-foreground">{lead}</p> : null}
            {actions}
          </div>
        ) : null}
        <div
          role="list"
          aria-label={ariaLabel}
          className={layout === 'cards'
            ? 'grid grid-cols-1 gap-block sm:grid-cols-2'
            : 'divide-y divide-border overflow-hidden rounded-lg border border-border bg-card'}
        >
          {children}
        </div>
      </div>
    </LayoutContext.Provider>
  );
}

interface ProviderListRowProps {
  id: string;
  /** `ProviderMark`, before the name. */
  mark?: React.ReactNode;
  name: string;
  /** One sentence. It wraps and is never cut. */
  description: React.ReactNode;
  /** Beside the name: "Pro", "Beta". */
  badges?: React.ReactNode;
  /** `ProviderState`. Leave out for a provider that has nothing to connect. */
  state?: React.ReactNode;
  /** Something to do first, under the sentence. */
  note?: React.ReactNode;
  /** The only control of the row. A click anywhere on the row reaches it. */
  action: { id: string; label: string; onClick: () => void; disabled?: boolean };
}

export function ProviderListRow({ id, mark, name, description, badges, state, note, action }: ProviderListRowProps) {
  const cards = React.useContext(LayoutContext) === 'cards';

  const title = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="min-w-0 break-words text-sm font-semibold">{name}</span>
      {badges}
    </div>
  );
  const text = (
    <>
      <p className="text-sm text-muted-foreground">{description}</p>
      {note ? <div className="text-xs text-muted-foreground">{note}</div> : null}
    </>
  );
  const button = (
    <Button
      id={action.id}
      variant="outline"
      size="sm"
      disabled={action.disabled}
      onClick={action.onClick}
      aria-label={`${action.label} ${name}`}
      // Not positioned itself, so that its hit area is the whole row.
      className="static shrink-0 after:absolute after:inset-0 after:content-['']"
    >
      {action.label}
    </Button>
  );

  if (cards) {
    return (
      <Card id={id} role="listitem" className={cn('relative flex flex-col gap-card-head p-card', !action.disabled && 'hover:bg-muted/50')}>
        <div className="flex flex-wrap items-center justify-between gap-x-block gap-y-1">
          <div className="flex min-w-0 items-center gap-3">
            {mark}
            {title}
          </div>
          {state}
        </div>
        <div className="space-y-title">{text}</div>
        <div className="mt-auto">{button}</div>
      </Card>
    );
  }

  return (
    <div
      id={id}
      role="listitem"
      className={cn(
        'relative flex min-h-16 flex-col gap-x-block gap-y-2 px-card-x py-list-row sm:flex-row sm:items-center',
        !action.disabled && 'hover:bg-muted/50',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {mark}
        <div className="min-w-0 flex-1 space-y-title">
          {title}
          {text}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-block gap-y-2">
        {state}
        {button}
      </div>
    </div>
  );
}

interface ProviderHeaderProps {
  id?: string;
  /** The way back to the list. Leave out where there is no list. */
  back?: { id: string; onBack: () => void; backTo: Exclude<BackToKey, 'previous'> };
  /** `ProviderMark`, the same as in the list. */
  mark?: React.ReactNode;
  name: string;
  badges?: React.ReactNode;
  /** `ProviderState`. */
  state?: React.ReactNode;
}

/** The line above an opened provider: the way back, its mark, name and state, each once. Its setting groups follow. */
export function ProviderHeader({ id, back, mark, name, badges, state }: ProviderHeaderProps) {
  return (
    <div id={id} className={cn('flex gap-3', mark ? 'items-center' : 'items-start')}>
      {back ? <BackNav {...back} /> : null}
      {mark}
      <div className="flex min-h-control min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="min-w-0 break-words text-lg font-semibold leading-6">{name}</h2>
        {badges}
        {state ? <div className="ml-auto">{state}</div> : null}
      </div>
    </div>
  );
}
