'use client'

import React, { useEffect, useState } from 'react';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { Share2 } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import ShareCalendarDialog from './ShareCalendarDialog';

/** Profile › Calendar settings card that opens the "Share my calendar" dialog. */
const CalendarSharingSettings: React.FC = () => {
  const { t } = useTranslation('msp/schedule');
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    let active = true;
    getCurrentUser()
      .then((user) => {
        if (active) setCurrentUserId(user?.user_id ?? null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  return (
    <SettingsSection
      title={t('sharing.settings.title', { defaultValue: 'Calendar sharing' })}
      description={t('sharing.settings.description', {
        defaultValue: 'Choose which colleagues and teams can see your schedule, and whether they can book time for you.',
      })}
    >
      <SettingsRow>
        <Button
          id="profile-share-my-calendar"
          variant="outline"
          onClick={() => setIsOpen(true)}
          disabled={!currentUserId}
        >
          <Share2 className="h-4 w-4 mr-2" />
          {t('sidebar.actions.shareMyCalendar', { defaultValue: 'Share my calendar' })}
        </Button>
      </SettingsRow>
      {currentUserId && isOpen && (
        <ShareCalendarDialog
          isOpen={isOpen}
          onClose={() => setIsOpen(false)}
          currentUserId={currentUserId}
        />
      )}
    </SettingsSection>
  );
};

export default CalendarSharingSettings;
