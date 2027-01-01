import { Button } from '@alga-psa/ui/components/Button';

export function RawButtonVariants() {
  return (
    <>
      <button type="button">One</button>
      <button type="button" />
      <Button id="shared">Shared</Button>
    </>
  );
}
