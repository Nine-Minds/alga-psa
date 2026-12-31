'use client';

import { Card, CardContent } from '@alga-psa/ui/components/Card';

/**
 * What an inventory report shows a viewer the report catalog refused.
 *
 * The three inventory reports answered a refusal with a red toast over an empty screen, which reads as
 * a fault rather than a boundary. `message` is the catalogued, already-localised sentence the action
 * returned — why the report is not available, not just that it is not — the same treatment the SLA and
 * CSAT reports give it.
 */
export default function InventoryReportNoAccess({ message, id }: { message: string; id: string }) {
  return (
    <Card>
      <CardContent className="p-empty">
        <p id={id} className="text-center text-sm text-[rgb(var(--color-text-600))]">
          {message}
        </p>
      </CardContent>
    </Card>
  );
}
