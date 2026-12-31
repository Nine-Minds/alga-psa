import { Button } from '@alga-psa/ui/components/Button';
import { DropdownMenu, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { Popover, PopoverTrigger } from '@alga-psa/ui/components/Popover';
import ViewDensityControl from '@alga-psa/ui/components/ViewDensityControl';

// Six hand-made parts of a view control, one per line.
export function ListViewControlVariants({ t, level, setLevel }) {
  const title = t('columnChooser.title', 'Columns');
  return (
    <>
      <DropdownMenu><DropdownMenuTrigger asChild><Button>{t('list.menu', { defaultValue: 'Columns' })}</Button></DropdownMenuTrigger></DropdownMenu>
      <DropdownMenu><DropdownMenuTrigger asChild><Button>{t('list.menu', 'View')}</Button></DropdownMenuTrigger></DropdownMenu>
      <Popover><PopoverTrigger asChild><Button id="a">{title}</Button></PopoverTrigger></Popover>
      <Popover><PopoverTrigger asChild><Button id="column-visibility-toggle" /></PopoverTrigger></Popover>
      <Popover><PopoverTrigger><button aria-label="Show/hide columns" /></PopoverTrigger></Popover>
      <ViewDensityControl value={level} onChange={setLevel} />
    </>
  );
}
