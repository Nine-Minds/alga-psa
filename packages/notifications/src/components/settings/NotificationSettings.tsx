'use client';


import { useState, useEffect } from "react";
import { SettingsSection, SettingsSwitchField } from "@alga-psa/ui/components/SettingsSection";
import { FormActions } from "@alga-psa/ui/components/FormActions";
import { useSession } from "next-auth/react";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { handleError } from "@alga-psa/ui/lib/errorHandling";
import { getNotificationSettingsAction, updateNotificationSettingsAction } from "../../actions";
import { NotificationSettings as NotificationSettingsType } from "../../types/notification";
import LoadingIndicator from "@alga-psa/ui/components/LoadingIndicator";

export function NotificationSettings() {
  const { t } = useTranslation('msp/settings');

  return (
    <SettingsSection
      title={t('notifications.sections.globalSettings.title', 'Global settings')}
      description={t('notifications.sections.globalSettings.description', 'Configure global notification settings')}
    >
      <NotificationSettingsLoader />
    </SettingsSection>
  );
}

function NotificationSettingsLoader() {
  const { t } = useTranslation('msp/settings');
  const [settings, setSettings] = useState<NotificationSettingsType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { data: session } = useSession();
  const tenant = (session?.user as any)?.tenant as string | undefined;

  useEffect(() => {
    if (!tenant) {
      return;
    }
    let active = true;
    getNotificationSettingsAction()
      .then((currentSettings) => {
        if (active) setSettings(currentSettings);
      })
      .catch((err) => {
        console.error('Failed to load notification settings:', err);
        if (active) setError(t('notifications.settingsForm.loadError', 'Failed to load settings'));
      });
    return () => {
      active = false;
    };
  }, [tenant]);

  if (error) {
    return <div className="text-red-500">{error}</div>;
  }

  if (!settings || !tenant) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator
          layout="stacked"
          text={t('notifications.settingsForm.loading', 'Loading notification settings...')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  return <NotificationSettingsForm initialSettings={settings} />;
}

function NotificationSettingsForm({
  initialSettings,
}: {
  initialSettings: NotificationSettingsType;
}) {
  const { t } = useTranslation('msp/settings');
  const [settings, setSettings] = useState(initialSettings);
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    try {
      const updated = await updateNotificationSettingsAction({
        is_enabled: settings.is_enabled,
        default_dont_notify_customer: settings.default_dont_notify_customer === true,
      });
      setSettings(updated);
    } catch (error) {
      handleError(error, t('notifications.settingsForm.saveError', 'Failed to save notification settings'));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-field">
      <SettingsSwitchField
        id="notifications-enabled"
        checked={settings.is_enabled}
        onCheckedChange={(checked) => setSettings(prev => ({ ...prev, is_enabled: checked }))}
        label={t('notifications.settingsForm.enable.label', 'Enable notifications')}
        help={t('notifications.settingsForm.enable.description', 'Toggle all notifications on or off for this tenant')}
      />
      <SettingsSwitchField
        id="notifications-default-dont-notify-customer"
        checked={settings.default_dont_notify_customer === true}
        onCheckedChange={(checked) => setSettings(prev => ({ ...prev, default_dont_notify_customer: checked }))}
        label={t('notifications.settingsForm.defaultDontNotifyCustomer.label', "Start tickets with \"Don't notify the customer\" ticked")}
        help={t(
          'notifications.settingsForm.defaultDontNotifyCustomer.description',
          'Ticket comments, status and contact changes, and closures start with customer notifications off. Agents can untick the box to notify the customer for a single action.'
        )}
      />
      <FormActions
        id="notification-settings"
        saveId="save-notification-settings-btn"
        mode="edit"
        isSaving={isSaving}
        className="justify-start"
      />
    </form>
  );
}