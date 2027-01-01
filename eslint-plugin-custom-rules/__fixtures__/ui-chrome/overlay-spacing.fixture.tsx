import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import Drawer from '@alga-psa/ui/components/Drawer';
import { DrawerProvider } from '@alga-psa/ui/context/DrawerContext';
import { cn } from '@alga-psa/ui/lib/utils';

export function OverlaySpacingVariants({ open }) {
  return (
    // Not counted: a provider is not a drawer, and what stands around the dialogs.
    <DrawerProvider>
      <div className="p-6" />
      <Dialog className="p-6" footer={<Button className="mr-2">Save</Button>}>
        <DialogContent className={cn('space-y-4', open && 'pt-2')}>
          <input className="h-9" />
          {/* Not counted: named steps, zero and icon sizes. */}
          <div className="space-y-field mt-label gap-toolbar m-0 h-4 w-10" />
        </DialogContent>
      </Dialog>
      <Drawer><form className={`px-4 ${open ? 'mt-6' : 'mt-0'}`} /></Drawer>
      <DialogFooter className="mt-6" />
    </DrawerProvider>
  );
}
