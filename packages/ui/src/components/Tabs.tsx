'use client';

import * as React from 'react';
import { cn } from '../lib/utils';
import { useCardOfTab } from './useTableCard';

// LEVERAGE: pattern duplicate-tabs-components — hand-rolled twin of CustomTabs.tsx (Radix-based) with the same default underline look but a compositional API; ~21 vs ~32 consumers split along package-extraction lines. Consolidate to a single tabs layer.
interface TabsContextValue {
  value: string;
  onValueChange: (value: string) => void;
}

const TabsContext = React.createContext<TabsContextValue | undefined>(undefined);

function useTabsContext() {
  const context = React.useContext(TabsContext);
  if (!context) {
    throw new Error('Tabs components must be used within a Tabs provider');
  }
  return context;
}

interface TabsProps {
  value: string;
  onValueChange: (value: string) => void;
  children: React.ReactNode;
  className?: string;
}

export function Tabs({
  value,
  onValueChange,
  children,
  className,
  ...props
}: TabsProps) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  useCardOfTab(rootRef, value);

  return (
    <TabsContext value={{ value, onValueChange }}>
      <div ref={rootRef} className={cn('w-full', className)} {...props}>
        {children}
      </div>
    </TabsContext>
  );
}

interface TabsListProps {
  children: React.ReactNode;
  className?: string;
}

export function TabsList({ children, className, ...props }: TabsListProps) {
  return (
    <div
      className={cn(
        'flex flex-wrap border-b border-[rgb(var(--color-border-200))]',
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}

interface TabsTriggerProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  value: string;
  children: React.ReactNode;
  className?: string;
  disabled?: boolean;
}

export function TabsTrigger({
  value,
  children,
  className,
  disabled = false,
  ...props
}: TabsTriggerProps) {
  const { value: selectedValue, onValueChange } = useTabsContext();
  const isSelected = selectedValue === value;

  return (
    <button
      type="button"
      role="tab"
      aria-selected={isSelected}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-toolbar px-4 py-tab-y focus:outline-none transition-colors relative',
        isSelected
          ? 'text-[rgb(var(--color-text-900))] font-medium border-b-2 border-primary'
          : 'text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]',
        disabled && 'opacity-50 cursor-not-allowed',
        className
      )}
      onClick={() => onValueChange(value)}
      {...props}
    >
      {children}
    </button>
  );
}

interface TabsContentProps {
  value: string;
  children: React.ReactNode;
  className?: string;
  forceMount?: boolean;
}

export function TabsContent({
  value,
  children,
  className,
  forceMount = false,
  ...props
}: TabsContentProps) {
  const { value: selectedValue } = useTabsContext();
  const isSelected = selectedValue === value;

  if (!isSelected && !forceMount) {
    return null;
  }

  return (
    <div
      role="tabpanel"
      aria-hidden={!isSelected}
      hidden={!isSelected}
      className={cn(className)}
      {...props}
    >
      {children}
    </div>
  );
}
