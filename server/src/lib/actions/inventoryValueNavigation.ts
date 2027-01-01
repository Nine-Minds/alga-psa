'use server';

import { canOpenReportOutsideHub } from '@/lib/reportsHubAccess';

export async function canShowInventoryValue(): Promise<boolean> {
  return canOpenReportOutsideHub('inventory-value');
}
