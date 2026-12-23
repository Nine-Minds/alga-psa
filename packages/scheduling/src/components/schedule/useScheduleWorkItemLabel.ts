import { useCallback } from 'react';
import type { WorkItemType } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function useScheduleWorkItemLabel() {
  const { t } = useTranslation('msp/schedule');
  return useCallback((type: WorkItemType) => {
    switch (type) {
      case 'ticket':
        return t('calendar.legend.types.ticket', { defaultValue: 'Ticket' });
      case 'project_task':
        return t('calendar.legend.types.projectTask', { defaultValue: 'Project task' });
      case 'non_billable_category':
        return t('calendar.legend.types.nonBillableCategory', { defaultValue: 'Non-billable category' });
      case 'ad_hoc':
        return t('calendar.legend.types.adHoc', { defaultValue: 'Ad-hoc entry' });
      case 'interaction':
        return t('calendar.legend.types.interaction', { defaultValue: 'Interaction' });
      case 'appointment_request':
        return t('calendar.legend.types.appointmentRequest', { defaultValue: 'Appointment request' });
      case 'opportunity_step':
        return t('calendar.legend.types.opportunityStep', { defaultValue: 'Deal step' });
      default:
        return type;
    }
  }, [t]);
}
