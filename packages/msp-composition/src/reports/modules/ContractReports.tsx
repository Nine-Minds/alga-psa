'use client';

import BillingContractReports from '@alga-psa/billing/components/billing-dashboard/reports/ContractReports';
import { HOSTED_SNAPSHOT } from './hostedModule';

/**
 * The contract book in the hub's detail pane.
 *
 * The same component the billing Reports tab mounts. It has no window of its own — the book is live and
 * revenue is year to date — so it is handed the open-ended hosted window purely to say that the hub's
 * header owns the title and the Print button here.
 */
export default function ContractReports() {
  return <BillingContractReports hostedRange={HOSTED_SNAPSHOT} />;
}
