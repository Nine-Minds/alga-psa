'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal profile screens intentionally compose user feature forms/actions for self-service profile management. */

import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { SettingsField, SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { Input } from '@alga-psa/ui/components/Input';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import TimezonePicker from '@alga-psa/ui/components/TimezonePicker';
import CustomTabs, { TabContent } from '@alga-psa/ui/components/CustomTabs';
import ViewSwitcher, { ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import { EmailNotificationPreferences, InternalNotificationPreferences } from '@alga-psa/notifications/components';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { updateUser } from '@alga-psa/users/actions';
import { useContactAvatar, invalidateContactAvatar } from '@alga-psa/user-composition/hooks';
import type { IUserWithRoles } from '@alga-psa/types';
import { PasswordChangeForm } from '@alga-psa/users/components';
import { SessionManagement } from '@alga-psa/auth/components';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import ContactAvatarUpload from '../contacts/ContactAvatarUpload';
import { LanguagePreference } from '@alga-psa/ui/components/LanguagePreference';
import { SupportedLocale } from '@alga-psa/core/i18n/config';
import { updateUserLocaleAction, getUserLocaleAction } from '@alga-psa/user-composition/actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ClientNotificationsList } from '../notifications/ClientNotificationsList';

type NotificationView = 'email' | 'internal';

const CLIENT_PROFILE_TAB_IDS = ['profile', 'security', 'activity', 'notification-settings'] as const;
const DEFAULT_CLIENT_PROFILE_TAB = 'profile';

export function ClientProfile() {
  const { t: tProfile } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const searchParams = useSearchParams();
  const [user, setUser] = useState<IUserWithRoles | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Use SWR hook for contact avatar - automatically syncs with header
  const { avatarUrl: contactAvatarUrl } = useContactAvatar(user?.contact_id ?? undefined, user?.tenant);

  // Form fields
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [timezone, setTimezone] = useState('');
  const [language, setLanguage] = useState<SupportedLocale | null>(null);
  const [currentEffectiveLocale, setCurrentEffectiveLocale] = useState<SupportedLocale>('en');
  const [inheritedSource, setInheritedSource] = useState<'client' | 'tenant' | 'system'>('system');
  const [notificationView, setNotificationView] = useState<NotificationView>('internal');

  useEffect(() => {
    const init = async () => {
      try {
        setLoading(true);
        // Get user data
        const currentUser = await getCurrentUser();
        if (!currentUser) throw new Error(tProfile('profile.messages.userNotFound', 'User not found'));
        setUser(currentUser);
        
        // Set form fields
        setFirstName(currentUser.first_name || '');
        setLastName(currentUser.last_name || '');
        setEmail(currentUser.email || '');
        setPhone(currentUser.phone || '');
        setTimezone(currentUser.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone);

        // Get user's language preference
        const userLocale = await getUserLocaleAction();
        setLanguage(userLocale); // This will be null if no preference is set

        // Get what locale would be inherited if user has no preference
        const { getInheritedLocaleAction } = await import('@alga-psa/tenancy/actions');
        const inherited = await getInheritedLocaleAction();
        setCurrentEffectiveLocale(inherited.locale);
        setInheritedSource(inherited.source);
      } catch (err) {
        console.error('Error initializing profile:', err);
        setError(tProfile('profile.messages.loadError', 'Failed to load profile'));
      } finally {
        setLoading(false);
      }
    };

    init();
  }, []);

  const handleSave = async () => {
    if (!user) {
      setError(tProfile('profile.messages.userNotFound', 'User not found'));
      return;
    }

    try {
      // Update user profile
      const result = await updateUser(user.user_id, {
        first_name: firstName,
        last_name: lastName,
        email: email,
        phone: phone,
        timezone: timezone
      });

      if (!result.success) {
        const errorKeys: Partial<Record<typeof result.code, string>> = {
          EMAIL_ALREADY_EXISTS: 'profile.messages.emailAlreadyExists',
          REPORTS_TO_SELF: 'profile.messages.reportsToSelf',
          REPORTS_TO_CYCLE: 'profile.messages.reportsToCycle',
          SCIM_MANAGED_INACTIVE: 'profile.messages.scimManagedInactive',
          INVALID_TIMEZONE: 'profile.messages.invalidTimezone',
          PERMISSION_DENIED: 'profile.messages.permissionDenied',
          INVALID_ACTIVE_STATE: 'profile.messages.updateError',
          LICENSE_LIMIT_REACHED: 'profile.messages.updateError',
          SOLO_PLAN_LIMIT: 'profile.messages.updateError',
          USER_UPDATE_FAILED: 'profile.messages.updateError',
        };
        toast.error((errorKeys[result.code] ? tProfile(errorKeys[result.code] as string, { defaultValue: result.error }) : result.error));
        return;
      }

      // Show success toast
      toast.success(tProfile('profile.messages.updateSuccess'));

    } catch (err) {
      toast.error(tProfile('profile.messages.updateError', 'Failed to update profile'));
      handleError(err, tProfile('profile.messages.updateError', 'Failed to update profile'));
    }
  };

  // Define tab labels (must be before early returns to maintain hook order)
  const profileTabLabel = tProfile('nav.profile');

  // Determine the default tab based on URL parameter
  const defaultTab = useMemo(() => {
    const tabParam = searchParams?.get('tab')?.toLowerCase() ?? null;
    if (tabParam && CLIENT_PROFILE_TAB_IDS.includes(tabParam as typeof CLIENT_PROFILE_TAB_IDS[number])) {
      return tabParam;
    }
    return DEFAULT_CLIENT_PROFILE_TAB;
  }, [searchParams]);

  const handleTabChange = (tabId: string) => {
    if (typeof window === 'undefined') return;

    const params = new URLSearchParams(window.location.search);
    if (tabId === DEFAULT_CLIENT_PROFILE_TAB) {
      params.delete('tab');
    } else {
      params.set('tab', tabId);
    }

    const newUrl = params.toString()
      ? `${window.location.pathname}?${params.toString()}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  };

  if (loading) {
    return (
      <p className="text-sm text-muted-foreground">{tCommon('common.loading')}</p>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{tCommon('common.error')}: {error}</AlertDescription>
      </Alert>
    );
  }

  if (!user) {
    return (
      <p className="text-sm text-muted-foreground">{tProfile('profile.messages.userNotFound', 'User not found')}</p>
    );
  }

  const tabContent: TabContent[] = [
    {
      id: 'profile',
      label: profileTabLabel,
      content: (
        <SettingsSection title={tProfile('profile.personalInfo')} description={tProfile('profile.personalInfoDescription')}>
          {/* Contact Avatar Upload - only shown for client users with a linked contact */}
          {user.user_type === 'client' && user.contact_id && (
            <SettingsField
              label={tProfile('profile.fields.avatar')}
              help={tProfile('profile.messages.avatarDescription', 'This avatar is shown to MSP staff when they view your contact information.')}
            >
              <ContactAvatarUpload
                contactId={user.contact_id}
                contactName={`${user.first_name} ${user.last_name}`}
                avatarUrl={contactAvatarUrl}
                onAvatarChange={() => invalidateContactAvatar(user.contact_id!, user.tenant)}
                userType="client"
                userContactId={user.contact_id}
                size="xl"
              />
            </SettingsField>
          )}

          <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
            <SettingsField label={tProfile('profile.fields.firstName')} htmlFor="firstName">
              <Input
                id="firstName"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
              />
            </SettingsField>
            <SettingsField label={tProfile('profile.fields.lastName')} htmlFor="lastName">
              <Input
                id="lastName"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
              />
            </SettingsField>
          </div>
          <SettingsField label={tProfile('profile.fields.email')} htmlFor="email">
            <Input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </SettingsField>
          <SettingsField label={tProfile('profile.fields.phone')} htmlFor="phone">
            <Input
              id="phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </SettingsField>
          <SettingsField label={tProfile('profile.fields.timezone')} htmlFor="timezone">
            <TimezonePicker
              value={timezone}
              onValueChange={setTimezone}
            />
          </SettingsField>
          <FormActions id="profile" saveId="save-profile-button" mode="edit" onSave={handleSave} className="justify-start" />
          <SettingsPart title={tCommon('language.preference.label')} help={tCommon('language.preference.helper')}>
            <LanguagePreference
              label=""
              helperText=""
              value={language}
              currentEffectiveLocale={currentEffectiveLocale}
              inheritedSource={inheritedSource}
              onChange={async (locale) => {
                setLanguage(locale);
                if (locale === null) {
                  // Clear the user's preference
                  await updateUserLocaleAction(null);
                } else {
                  // Set a specific preference
                  await updateUserLocaleAction(locale);
                }
              }}
              showNoneOption={true}
            />
          </SettingsPart>
        </SettingsSection>
      ),
    },
    {
      id: 'security',
      label: tProfile('profile.security'),
      content: (
        <SettingsSections>
          <PasswordChangeForm />
          <SessionManagement />
        </SettingsSections>
      ),
    },
    {
      id: 'activity',
      label: tProfile('profile.activity', 'Activity'),
      content: <ClientNotificationsList />,
    },
    {
      id: 'notification-settings',
      label: tProfile('profile.notificationSettings', 'Notification settings'),
      content: (
        <SettingsSection
          title={tProfile('profile.notifications.title')}
          description={tProfile('profile.notifications.description')}
          actions={(
            <ViewSwitcher
              currentView={notificationView}
              onChange={setNotificationView}
              options={[
                { value: 'email', label: tProfile('profile.notifications.emailPreferences', 'Email') },
                { value: 'internal', label: tProfile('profile.notifications.internalPreferences', 'Internal') },
              ] as ViewSwitcherOption<NotificationView>[]}
            />
          )}
        >
          {notificationView === 'email' ? (
            <EmailNotificationPreferences />
          ) : (
            <InternalNotificationPreferences />
          )}
        </SettingsSection>
      ),
    },
  ];

  return (
    <CustomTabs
      tabs={tabContent}
      defaultTab={defaultTab}
      onTabChange={handleTabChange}
    />
  );
}
