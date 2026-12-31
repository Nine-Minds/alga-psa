import { SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { cn } from '@alga-psa/ui/lib/utils';

export function SettingsSpacingVariants({ open }) {
  return (
    // Not counted: what stands around the groups.
    <SettingsSections className="mt-6">
      <SettingsSection
        className="p-8"
        title="Reminders"
        description="When a reminder goes out."
        actions={<Refresh className="mr-2" />}
      >
        <div className={cn('flex gap-2', open && 'mt-1')} />
        <ul className={`space-y-2 ${open ? 'pt-4' : 'pt-0'}`} />
        {/* Not counted: a dialog has its own rules; named steps, zero and icon sizes are no numbers. */}
        <Dialog>
          <DialogContent className="p-6"><div className="space-y-4" /></DialogContent>
        </Dialog>
        <Alert className="mb-4" />
        <div className="gap-toolbar space-y-field p-tile m-0 h-4 h-control" />
        <input className="h-9" />
      </SettingsSection>
    </SettingsSections>
  );
}
