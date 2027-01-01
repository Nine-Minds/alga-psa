'use client';

import * as React from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import { Button, type ButtonProps } from './Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './DropdownMenu';
import { Tooltip } from './Tooltip';
import { useTranslation } from '../lib/i18n/client';

export type ShareAction = {
  id: string;
  label: React.ReactNode;
  icon?: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
  /** Render a separator above this item. */
  separator?: boolean;
  /** Close the menu after selecting this action. Defaults to false. */
  closeOnSelect?: boolean;
};

type ShareActionsMenuProps = {
  id: string;
  actions: ShareAction[];
  /** Tooltip text and default accessible name for the icon-only trigger. */
  tooltip?: string;
  'aria-label'?: string;
  triggerVariant?: ButtonProps['variant'];
  triggerSize?: ButtonProps['size'];
  triggerClassName?: string;
  /** Disable the trigger entirely (e.g. when no rows loaded). */
  disabled?: boolean;
  align?: 'start' | 'center' | 'end';
};

const SIZE_SQUARE_CLASSES: Record<NonNullable<ButtonProps['size']>, string> = {
  default: 'w-control px-0',
  sm: 'w-control-sm px-0',
  xs: 'w-control-xs px-0',
  lg: 'w-control-lg px-0',
  icon: '',
};

export function ShareActionsMenu({
  id,
  actions,
  tooltip,
  'aria-label': ariaLabel,
  triggerVariant = 'outline',
  triggerSize = 'default',
  triggerClassName,
  disabled = false,
  align = 'end',
}: ShareActionsMenuProps) {
  const { t } = useTranslation('common');
  const tooltipText = tooltip ?? t('actions.moreActions', { defaultValue: 'More actions' });
  const accessibleName = ariaLabel ?? tooltipText;
  const sizeClass = SIZE_SQUARE_CLASSES[triggerSize ?? 'default'] ?? '';

  const trigger = (
    <DropdownMenuTrigger asChild disabled={disabled}>
      <Button
        id={id}
        variant={triggerVariant}
        size={triggerSize}
        className={[sizeClass, triggerClassName].filter(Boolean).join(' ')}
        label={accessibleName}
        aria-label={accessibleName}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
  );

  return (
    <DropdownMenu>
      <Tooltip content={tooltipText}>{trigger}</Tooltip>
      <DropdownMenuContent align={align} className="w-56">
        {actions.map((action, index) => {
          const Icon = action.icon;
          return (
            <React.Fragment key={action.id}>
              {action.separator && index > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                id={action.id}
                disabled={action.disabled}
                onSelect={(event) => {
                  if (!action.closeOnSelect) event.preventDefault();
                  if (action.disabled) return;
                  action.onSelect();
                }}
                className="gap-2"
              >
                {Icon ? <Icon className="h-4 w-4 text-[rgb(var(--color-text-500))]" /> : null}
                <span className="flex-1">{action.label}</span>
              </DropdownMenuItem>
            </React.Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
