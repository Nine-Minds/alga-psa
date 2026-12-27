export function SettingsGroupVariants() {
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
      <h4>Not a group title</h4>
      <SettingsSection title="Payments">
        <SettingsPart title="Reminders" />
      </SettingsSection>
    </>
  );
}
