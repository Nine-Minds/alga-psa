'use client';

import { useTranslation } from 'react-i18next';
import type { ProjectBillingScheduleStatus } from '@alga-psa/types';
import { statusVisual } from './billingViewHelpers';
import { Badge } from '@alga-psa/ui/components/Badge';

const STATUS_LABEL_FALLBACK: Record<ProjectBillingScheduleStatus, string> = {
  pending: 'Pending',
  ready: 'Ready',
  held: 'Held',
  approved: 'Approved',
  invoiced: 'Invoiced',
  canceled: 'Canceled',
};

interface StatusChipProps {
  status: ProjectBillingScheduleStatus;
  id?: string;
}

/** Status pill used across the schedule table and phase context. */
export default function StatusChip({ status, id }: StatusChipProps) {
  const { t } = useTranslation('features/projects');
  const visual = statusVisual(status);
  return (
    <Badge
      id={id}
      className={`border-transparent ${visual.chip}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${visual.dot}`} />
      {t(`billing.status.${status}`, STATUS_LABEL_FALLBACK[status])}
    </Badge>
  );
}
