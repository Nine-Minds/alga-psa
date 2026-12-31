'use client';

import React, { createContext, useContext } from 'react';
import { cn } from '../lib/utils';
import { Button } from './Button';
import { CreateButton } from './CreateButton';

/**
 * Where an action trigger is being rendered. The host that places an injected
 * feature's trigger decides its presentation; the feature only declares
 * id/icon/label/onClick. This keeps self-contained "trigger + dialog" features
 * placeable anywhere (a hero action bar, a tile footer) without each one
 * growing styling props.
 */
export type ActionSurfaceKind = 'bar' | 'tile';

const ActionSurfaceContext = createContext<ActionSurfaceKind>('bar');

export function ActionSurface({ kind, children }: { kind: ActionSurfaceKind; children: React.ReactNode }) {
  return <ActionSurfaceContext.Provider value={kind}>{children}</ActionSurfaceContext.Provider>;
}

export function useActionSurface(): ActionSurfaceKind {
  return useContext(ActionSurfaceContext);
}

export type ActionTriggerProps = {
  id: string;
  onClick: () => void;
  disabled?: boolean;
} & (
  | { label: React.ReactNode; icon?: React.ReactNode; title?: string; create?: false }
  /** It starts something new, "Add task": a `CreateButton`, which draws the plus itself. */
  | { label: string; icon?: never; title?: never; create: true }
);

/** A feature's entry-point trigger, styled by the surrounding ActionSurface. */
export const ActionTrigger = React.forwardRef<HTMLButtonElement, ActionTriggerProps>(function ActionTrigger(
  { id, onClick, disabled, ...action },
  ref,
) {
  const kind = useActionSurface();
  if (action.create) {
    return (
      <CreateButton
        ref={ref}
        id={id}
        label={action.label}
        variant={kind === 'tile' ? 'link' : 'soft'}
        size="sm"
        onClick={onClick}
        disabled={disabled}
        className={cn('[&_svg]:h-3.5 [&_svg]:w-3.5', kind === 'tile' ? 'text-xs font-medium text-[rgb(var(--color-primary-600))]' : 'gap-1.5')}
      />
    );
  }
  const { icon, label, title } = action;
  if (kind === 'tile') {
    return (
      <button
        ref={ref}
        id={id}
        type="button"
        onClick={onClick}
        disabled={disabled}
        title={title}
        className="inline-flex items-center gap-1 text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline disabled:opacity-50 disabled:no-underline [&_svg]:h-3.5 [&_svg]:w-3.5"
      >
        {icon}
        {label}
      </button>
    );
  }
  return (
    <Button
      ref={ref}
      id={id}
      type="button"
      variant="soft"
      size="sm"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="flex items-center gap-1.5 [&_svg]:h-3.5 [&_svg]:w-3.5"
    >
      {icon}
      {label}
    </Button>
  );
});
