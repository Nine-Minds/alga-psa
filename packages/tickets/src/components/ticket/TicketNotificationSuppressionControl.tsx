'use client';

import React from 'react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export type TicketNotificationSuppressionValue = {
  suppressContactNotifications: boolean;
  suppressInternalNotifications: boolean;
};

interface TicketNotificationSuppressionControlProps {
  value: TicketNotificationSuppressionValue;
  onChange: (value: TicketNotificationSuppressionValue) => void;
  idPrefix?: string;
  disabled?: boolean;
  className?: string;
}

export default function TicketNotificationSuppressionControl({
  value,
  onChange,
  idPrefix = 'ticket-notification-suppression',
  disabled = false,
  className = '',
}: TicketNotificationSuppressionControlProps): React.ReactElement {
  const { t } = useTranslation('features/tickets');

  const contactChecked = value.suppressContactNotifications;
  const internalChecked = contactChecked && value.suppressInternalNotifications;
  const contactId = `${idPrefix}-suppress-contact-notifications`;
  const internalId = `${idPrefix}-suppress-internal-notifications`;

  const setContactSuppression = (checked: boolean) => {
    onChange({
      suppressContactNotifications: checked,
      suppressInternalNotifications: checked ? value.suppressInternalNotifications : false,
    });
  };

  const setInternalSuppression = (checked: boolean) => {
    onChange({
      suppressContactNotifications: true,
      suppressInternalNotifications: checked,
    });
  };

  return (
    <div className={`space-y-field ${className}`} data-testid={`${idPrefix}-control`}>
      <div>
        <Checkbox
          id={contactId}
          checked={contactChecked}
          disabled={disabled}
          label={t('notifications.suppression.contactLabel', "Don't notify the customer")}
          onChange={(event) => setContactSuppression(event.currentTarget.checked)}
          help={t(
            'notifications.suppression.contactHelper',
            "Skips the customer's email, survey invitation, and client-portal notification"
          )}
        />
      </div>
      <div className="pl-indent">
        <Checkbox
          id={internalId}
          checked={internalChecked}
          disabled={disabled || !contactChecked}
          label={t('notifications.suppression.internalLabel', "Also don't notify agents and watchers")}
          onChange={(event) => setInternalSuppression(event.currentTarget.checked)}
          help={t(
            'notifications.suppression.internalHelper',
            'Skips their emails and in-app notifications too'
          )}
        />
      </div>
    </div>
  );
}
