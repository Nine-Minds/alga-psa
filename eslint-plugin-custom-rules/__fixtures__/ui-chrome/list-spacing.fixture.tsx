import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import { cn } from '@alga-psa/ui/lib/utils';

const filters = cn('flex', 'gap-x-3 sm:py-1.5');

export function ListSpacingVariants({ open }) {
  return (
    <ListPage className="p-6">
      <div className="space-y-4 min-h-[36px]" />
      <div className={`flex ${open ? '-mt-2' : 'mt-0'} mb-[10px]`} />
      <div className={open ? '!p-4' : filters} />
      <input className="h-9" />
      <Select triggerClassName="[&>button]:h-10" />
      {/* Not counted: zero, auto, named steps, icon sizes, widths, large heights. */}
      <div className="m-0 p-[0px] mx-auto p-px gap-toolbar mb-page-head p-card h-control h-4 w-10 h-32 h-full" />
      <p title="p-6 gap-4">p-6 gap-4</p>
    </ListPage>
  );
}
