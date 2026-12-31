import { Alert } from '@alga-psa/ui/components/Alert';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { cn } from '@alga-psa/ui/lib/utils';

const tile = cn('rounded-lg', 'p-4');

export function PageSpacingVariants({ open }) {
  return (
    <div className="container mx-auto p-6 space-y-6">
      <Alert className="mb-4" />
      <div className={open ? 'gap-6' : tile}><button className="h-9" /></div>
      {/* Not counted: named steps, zero, icon sizes; a dialog and a settings group have their own rules. */}
      <div className="p-card space-y-block mb-page-head h-control m-0 h-4 w-10" />
      <Dialog><div className="p-6 space-y-4" /></Dialog>
      <SettingsSection title="A" description="B"><p className="mt-1" /></SettingsSection>
    </div>
  );
}
