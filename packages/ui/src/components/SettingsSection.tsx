'use client';

import React from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../lib/utils';
import { Card, CardDescription, CardTitle } from './Card';
import { Label } from './Label';
import { Switch } from './Switch';

/** The sections of a settings page, one block apart. */
export function SettingsSections({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('space-y-block', className)}>{children}</div>;
}

interface SettingsSectionProps {
  id?: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** The fields: `SettingsField`, `SettingsSwitchField`, `SettingsPart`, or anything else. */
  children: React.ReactNode;
  /** Makes the heading a button that folds the fields away; `id` goes on that button. */
  collapse?: { id: string; collapsed: boolean; onToggle: () => void };
  className?: string;
}

// The columns follow the card's own width, not the window's, so the sidebar never squeezes them.
const TWO_COLUMNS = '@[900px]:grid-cols-[minmax(0,300px)_minmax(0,1fr)] @[900px]:gap-x-8';

/**
 * One setting group: what it is at the left, its fields at the right. In a card
 * under 900px wide the heading stands above the fields.
 */
export function SettingsSection({ id, title, description, children, collapse, className }: SettingsSectionProps) {
  const heading = (
    <div className="min-w-0 space-y-title">
      <CardTitle>{title}</CardTitle>
      {description ? <CardDescription>{description}</CardDescription> : null}
    </div>
  );
  const open = !collapse?.collapsed;

  return (
    <Card id={id} className={cn('@container p-card', className)}>
      <div className={cn('grid grid-cols-[minmax(0,1fr)] items-start gap-y-card-head', open && TWO_COLUMNS)}>
        {collapse ? (
          <button
            id={collapse.id}
            type="button"
            onClick={collapse.onToggle}
            aria-expanded={open}
            className="flex w-full items-start gap-3 text-left"
          >
            <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} />
            {heading}
          </button>
        ) : heading}
        {open ? <div className="min-w-0 space-y-field">{children}</div> : null}
      </div>
    </Card>
  );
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
}

/** A switch with its label and help text beside it. */
export function SettingsSwitchField({ id, checked, onCheckedChange, label, help, disabled }: SettingsSwitchFieldProps) {
  return (
    <div className="flex items-center gap-2">
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
      <div className="min-w-0">
        <Label htmlFor={id} className="block !leading-5">{label}</Label>
        {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}
      </div>
    </div>
  );
}

/** A second subject inside a section, under a line and a heading of its own. */
export function SettingsPart({ title, help, children }: { title: React.ReactNode; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-field border-t border-border pt-field">
      <div className="space-y-title">
        <h3 className="font-semibold leading-5">{title}</h3>
        {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}
      </div>
      {children}
    </div>
  );
}
