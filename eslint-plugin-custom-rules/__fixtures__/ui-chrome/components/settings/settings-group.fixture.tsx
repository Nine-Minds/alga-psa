import { SettingsPart, SettingsSection } from '@alga-psa/ui/components/SettingsSection';

// Ten counted: five hand-made group parts, three sub-headings, two groups without a description.
export function SettingsGroupVariants({ groupProps }) {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Default currency</CardTitle>
          <CardDescription>Used on new invoices.</CardDescription>
        </CardHeader>
        <CardContent>
          <h3>Rounding</h3>
        </CardContent>
      </Card>
      <h2>Numbering</h2>
      <SettingsSection title="Payments" description="How clients pay.">
        <h4>Methods</h4>
        <h5>Cards</h5>
        <h6>Limits</h6>
        <SettingsPart title="Reminders" />
      </SettingsSection>
      <SettingsSection title="No description" />
      <SettingsSection title="Empty description" description="" />
      <SettingsSection {...groupProps} />
      <Dialog title="Categories">
        <DialogContent><h4>Hardware</h4></DialogContent>
      </Dialog>
      <Drawer><h4>Assigned users</h4></Drawer>
      <Alert><h4>Before you start</h4></Alert>
    </>
  );
}
