import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { cn } from '@alga-psa/ui/lib/utils';

export function Overrides({ compact, height, view }) {
  return (
    <>
      <ViewSwitcher className="w-fit bg-white" />
      <ViewSwitcher className="text-[rgb(var(--color-text-700))]" />
      <ViewSwitcher className="border-[rgb(var(--color-border-200))]" />
      <ViewSwitcher<string> currentView={view} className="ml-auto rounded" />
      <ViewSwitcher className="h-control" />
      <ViewSwitcher className={`shrink-0 min-h-${height}`} />
      <ViewSwitcher className="text-xs" />
      <ViewSwitcher className="dark:hover:bg-black" />
      <ViewSwitcher className="[&>button:first-child]:!h-7" />
      <ViewSwitcher className={cn('ml-auto border-0', compact && 'h-7 text-xs')} />
    </>
  );
}
