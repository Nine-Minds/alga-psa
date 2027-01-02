import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';

// Outside the settings folders; the layout component brings it in. Three counted.
export function UsesSettingsSection() {
  return (
    <>
      <CardTitle>Business hours</CardTitle>
      <SettingsSection title="Holidays">
        <h4>Recurring</h4>
      </SettingsSection>
    </>
  );
}
