'use client';

/* global process */

import React, { useCallback, useState, useEffect, useMemo } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@alga-psa/ui/components/Card";
import { Calendar, Globe, Palette } from 'lucide-react';
import { LanguageHierarchyTable } from '@alga-psa/ui/components/LanguageHierarchyTable';
import { LOCALE_CONFIG, filterPseudoLocales, type SupportedLocale } from '@alga-psa/core/i18n/config';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import type { EntityLogoVariant } from '@alga-psa/types';
import { isLightSurface, pickLogoForSurface } from '@alga-psa/ui/lib/surfaceColor';
import {
  getTenantBrandingAction,
  updateTenantBrandingAction,
  type PortalHeroGradient,
  type PortalSidebarStyle,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantBrandingActions';
import {
  parseSupportContactDisplay,
  SUPPORT_CONTACT_DISPLAY_NONE,
  type TenantSupportContactDisplay,
} from '@alga-psa/tenancy/lib/supportContactDisplay';
import {
  getTenantLocaleSettingsAction,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantLocaleActions';
import {
  getTenantClientPortalLocaleAction,
  updateTenantClientPortalLocaleAction,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantClientPortalLocaleActions';
import { toast } from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import EntityImageUpload from '@alga-psa/ui/components/EntityImageUpload';
import ColorPicker from '@alga-psa/ui/components/ColorPicker';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import {
  deleteTenantLogo,
  getTenantLogoInfoAction,
  linkDocumentAsTenantLogo,
  recropTenantLogo,
  uploadTenantLogo,
  type TenantLogoInfo,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantLogoActions';
import DocumentSelector from '@alga-psa/documents/components/DocumentSelector';
import type { IDocument, LogoCropRect } from '@alga-psa/types';
import { getCurrentUser } from '@alga-psa/user-composition/actions/userQueryActions';
import { getTenantThemeAction } from '@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions';
import { customThemePresetFor, type CustomThemeTokens } from '@alga-psa/tenancy/lib/customTheme';
import { useBranding } from '@alga-psa/tenancy/components/providers/BrandingProvider';
import ClientPortalDomainSettings from './ClientPortalDomainSettings';
import { CopyClientPortalLinkButton } from './CopyClientPortalLinkButton';
import SignInPagePreview from './SignInPagePreview';
import { getPortalDomainStatusAction } from '@alga-psa/tenancy/actions/tenant-actions/portalDomainActions';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useActionPolling } from '@alga-psa/ui/hooks';
import {
  getClientPortalFeatureSettings,
  updateClientPortalFeatureSettings,
} from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions';
import {
  DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS,
  type ClientPortalFeatureSettings,
} from '@alga-psa/client-portal/lib/clientPortalFeatureSettings';
import { DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS } from '@alga-psa/portal-shared/lib/portalInvitationValidity';
import { FEATURE_MINIMUM_TIER, TIER_FEATURES, TIER_LABELS } from '@alga-psa/types';
import { useTier } from '@/context/TierContext';

type PortalReportSettings = Omit<ClientPortalFeatureSettings, 'appointmentsEnabled' | 'invitationValidityDays'>;

/** The Reports section switch and the per-report switches under it. */
const pickPortalReportSettings = (settings: ClientPortalFeatureSettings): PortalReportSettings => ({
  reportsEnabled: settings.reportsEnabled,
  warrantyReportEnabled: settings.warrantyReportEnabled,
  auditReportEnabled: settings.auditReportEnabled,
  serviceSummaryEnabled: settings.serviceSummaryEnabled,
  serviceSummarySlaEnabled: settings.serviceSummarySlaEnabled,
  serviceSummaryHoursEnabled: settings.serviceSummaryHoursEnabled,
});

const UNSET_LOCALE_VALUE = '__inherit__';
const DEFAULT_PORTAL_HERO_GRADIENT: PortalHeroGradient = 'primary-shades';
const DEFAULT_PORTAL_SIDEBAR_STYLE: PortalSidebarStyle = 'default';

// The Need help? panel is opt-in, so every line starts unticked and no existing
// portal begins publishing contact details on its own.
const SUPPORT_CONTACT_DISPLAY_LINES: ReadonlyArray<{
  key: keyof TenantSupportContactDisplay;
  id: string;
  label: string;
  defaultValue: string;
}> = [
  {
    key: 'phone',
    id: 'support-display-phone',
    label: 'clientPortal.branding.supportContactDisplay.phone',
    defaultValue: 'Phone',
  },
  {
    key: 'email',
    id: 'support-display-email',
    label: 'clientPortal.branding.supportContactDisplay.email',
    defaultValue: 'Email',
  },
  {
    key: 'address',
    id: 'support-display-address',
    label: 'clientPortal.branding.supportContactDisplay.address',
    defaultValue: 'Address',
  },
];

const hexToRgb = (hex: string): [number, number, number] | null => {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return match
    ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)]
    : null;
};

const rgbToCss = (rgb: [number, number, number]): string => `rgb(${rgb.join(', ')})`;

/** Mirror the live portal's generated primary-700 shade in the dashboard preview. */
const getPrimaryShadeEnd = (primary: string, isDark: boolean): string => {
  const rgb = hexToRgb(primary);
  if (!rgb) return primary;

  return rgbToCss(rgb.map((channel) => (
    isDark
      ? Math.min(255, Math.round(channel + (255 - channel) * 0.75))
      : Math.max(0, Math.round(channel * 0.7))
  )) as [number, number, number]);
};

/** Mirror the sidebar tint generateBrandingStyles emits (800 light / 900 dark). */
const getSidebarShade = (hex: string, isDark: boolean): string | null => {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;

  const factor = isDark ? 0.3 : 0.5;
  return rgbToCss(rgb.map((channel) => Math.max(0, Math.round(channel * factor))) as [number, number, number]);
};

/** Sample appointment day shown in the dashboard preview. */
const PREVIEW_APPOINTMENT_DATE = '2026-05-19';

const ClientPortalSettings = () => {
  const { t } = useTranslation('msp/settings');
  const { formatCalendarDate } = useFormatters();
  const { hasFeature } = useTier();
  // The service summary is a Pro feature. Below that tier the portal hides the
  // report whatever its checkbox says, so the checkbox says so too
  // instead of letting an MSP turn on something no client would ever see.
  const serviceSummaryTierAllowed = hasFeature(TIER_FEATURES.CLIENT_SERVICE_SUMMARY);
  const serviceSummaryTierLabel = TIER_LABELS[FEATURE_MINIMUM_TIER[TIER_FEATURES.CLIENT_SERVICE_SUMMARY]];
  // Only Enterprise puts the tenant mark on MSP surfaces, so only there does the
  // portal logo deserve the extra sentence.
  const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';
  const advancedAppearanceEnabled = isEEAvailable;
  const [brandingLoading, setBrandingLoading] = useState(true);
  const [brandingSaving, setBrandingSaving] = useState(false);
  const [logoUrl, setLogoUrl] = useState<string>('');
  const [logoDarkUrl, setLogoDarkUrl] = useState<string>('');
  const [logoWideUrl, setLogoWideUrl] = useState<string>('');
  const [logoWideDarkUrl, setLogoWideDarkUrl] = useState<string>('');
  const [primaryColor, setPrimaryColor] = useState<string>('');
  const [secondaryColor, setSecondaryColor] = useState<string>('');
  const [portalHeroGradient, setPortalHeroGradient] = useState<PortalHeroGradient>(
    DEFAULT_PORTAL_HERO_GRADIENT,
  );
  const [portalSidebarStyle, setPortalSidebarStyle] = useState<PortalSidebarStyle>(
    DEFAULT_PORTAL_SIDEBAR_STYLE,
  );
  const [portalSidebarColor, setPortalSidebarColor] = useState<string>('');
  const [portalFollowsTheme, setPortalFollowsTheme] = useState<boolean>(false);
  // Core colors of the tenant theme, so the preview can show what the portal
  // looks like once it stops using the brand colors below.
  const [themeTokens, setThemeTokens] = useState<{ light: CustomThemeTokens; dark: CustomThemeTokens } | null>(null);
  const [clientName, setClientName] = useState<string>('');
  const [supportEmail, setSupportEmail] = useState<string>('');
  const [supportPhone, setSupportPhone] = useState<string>('');
  const [supportContactDisplay, setSupportContactDisplay] = useState<TenantSupportContactDisplay>(
    SUPPORT_CONTACT_DISPLAY_NONE,
  );
  // The tenant's own company location, as resolved server-side: what a blank
  // support field falls back to, so the dashboard preview below prints the same
  // lines the portal will.
  const [supportContactFallback, setSupportContactFallback] = useState<{
    phone: string | null;
    email: string | null;
    address: string | null;
  } | null>(null);
  const [tenantId, setTenantId] = useState<string>('');
  const [previewMode, setPreviewMode] = useState<'dashboard' | 'signin' | null>(null);
  const [previewTheme, setPreviewTheme] = useState<'light' | 'dark'>('light');
  const [hasCustomDomain, setHasCustomDomain] = useState<boolean>(false);
  const [clientPortalLocale, setClientPortalLocale] = useState<SupportedLocale | null>(null);
  const [orgDefaultLocale, setOrgDefaultLocale] = useState<SupportedLocale>(
    LOCALE_CONFIG.defaultLocale as SupportedLocale,
  );
  const [localeLoading, setLocaleLoading] = useState<boolean>(true);
  const [localeSaving, setLocaleSaving] = useState<boolean>(false);
  const [appointmentsEnabled, setAppointmentsEnabled] = useState(true);
  const [portalReports, setPortalReports] = useState<PortalReportSettings>(
    () => pickPortalReportSettings(DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS),
  );
  const [invitationValidityDays, setInvitationValidityDays] = useState(
    DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
  );
  const [portalFeaturesLoading, setPortalFeaturesLoading] = useState(true);
  const [portalFeaturesSaving, setPortalFeaturesSaving] = useState(false);
  const reportChoicesDisabled = portalFeaturesLoading || portalFeaturesSaving || !portalReports.reportsEnabled;
  const serviceSummarySectionsDisabled =
    reportChoicesDisabled || !portalReports.serviceSummaryEnabled || !serviceSummaryTierAllowed;
  // File names and crop sources behind each slot; branding only holds the URLs.
  const [logoInfo, setLogoInfo] = useState<TenantLogoInfo | null>(null);
  const { refreshBranding } = useBranding();

  // The company location a blank support field falls back to is read on mount,
  // so a save has to read it again: the first save by a tenant that never had a
  // branding record is also the first payload carrying it, and an edit to that
  // company's location then lands without a full reload. A failure here only
  // costs the preview its fallback lines.
  const refreshSupportContactFallback = useCallback(async () => {
    try {
      const branding = await getTenantBrandingAction();
      setSupportContactFallback(branding?.supportContactFallback ?? null);
    } catch (error) {
      console.error('Failed to refresh support contact fallback', error);
    }
  }, []);

  // The names are a convenience next to the previews, so a failure here is
  // logged and the slots simply stay nameless.
  const refreshLogoInfo = useCallback(async () => {
    try {
      setLogoInfo(await getTenantLogoInfoAction());
    } catch (error) {
      console.error('Failed to load tenant logo details', error);
    }
  }, []);

  const visibleLocales = useMemo(
    () => filterPseudoLocales(LOCALE_CONFIG.supportedLocales),
    [],
  );

  const languageOptions = useMemo<SelectOption[]>(() => {
    const inheritLabel = t('clientPortalLanguage.inheritOption', {
      defaultValue: 'Use organization default ({{language}})',
      language: LOCALE_CONFIG.localeNames[orgDefaultLocale],
    });
    return [
      { value: UNSET_LOCALE_VALUE, label: inheritLabel },
      ...visibleLocales.map((locale) => ({
        value: locale,
        label: `${LOCALE_CONFIG.localeNames[locale]} (${locale.toUpperCase()})`,
      })),
    ];
  }, [visibleLocales, orgDefaultLocale, t]);

  // A curated set inside the allowed 1–30 days; a validity stored outside it
  // (an older or hand-edited setting) is offered too rather than silently
  // reading as something else.
  const invitationValidityOptions = useMemo<SelectOption[]>(() => {
    const days = [...new Set([1, 2, 3, 5, 7, 14, 21, 30, invitationValidityDays])]
      .sort((left, right) => left - right);
    return days.map((count) => ({
      value: String(count),
      label: t('clientPortal.features.invitationValidityOption', {
        count,
        defaultValue_one: '{{count}} day',
        defaultValue_other: '{{count}} days',
      }),
    }));
  }, [invitationValidityDays, t]);

  // What the portal's "Need help?" panel prints, resolved the same way the
  // server does: the ticked lines only, what is typed here winning over the
  // tenant's own company location. Unsaved edits show up right away, so the
  // preview answers "how much room does the address take?" before a save.
  const supportContactPreviewLines = useMemo(() => {
    const resolved: Record<keyof TenantSupportContactDisplay, string> = {
      phone: supportPhone.trim() || supportContactFallback?.phone?.trim() || '',
      email: supportEmail.trim() || supportContactFallback?.email?.trim() || '',
      address: supportContactFallback?.address?.trim() || '',
    };

    return SUPPORT_CONTACT_DISPLAY_LINES
      .filter(({ key }) => supportContactDisplay[key] && resolved[key].length > 0)
      .map(({ key }) => ({ key, value: resolved[key] }));
  }, [supportContactDisplay, supportContactFallback, supportEmail, supportPhone]);

  const checkCustomDomain = useCallback(async () => {
    const status = await getPortalDomainStatusAction();
    // Enable preview if there's a domain value (regardless of status)
    setHasCustomDomain(!!status?.domain);
  }, []);

  useActionPolling(checkCustomDomain, { intervalMs: 5000 });

  useEffect(() => {
    const loadTenantSettings = async () => {
      try {
        const [
          user,
          brandingSettings,
          orgLocaleSettings,
          clientPortalLocaleSettings,
          portalFeatureSettings,
        ] = await Promise.all([
          getCurrentUser(),
          getTenantBrandingAction(),
          getTenantLocaleSettingsAction(),
          getTenantClientPortalLocaleAction(),
          getClientPortalFeatureSettings(),
          refreshLogoInfo(),
        ]);

        if (user) {
          setTenantId(user.tenant);
        }

        if (brandingSettings) {
          setLogoUrl(brandingSettings.logoUrl || '');
          setLogoDarkUrl(brandingSettings.logoDarkUrl || '');
          setLogoWideUrl(brandingSettings.logoWideUrl || '');
          setLogoWideDarkUrl(brandingSettings.logoWideDarkUrl || '');
          setPrimaryColor(brandingSettings.primaryColor || '');
          setSecondaryColor(brandingSettings.secondaryColor || '');
          setPortalHeroGradient(brandingSettings.portalHeroGradient ?? DEFAULT_PORTAL_HERO_GRADIENT);
          setPortalSidebarStyle(brandingSettings.portalSidebarStyle ?? DEFAULT_PORTAL_SIDEBAR_STYLE);
          setPortalSidebarColor(brandingSettings.portalSidebarColor ?? '');
          setPortalFollowsTheme(brandingSettings.portalFollowsTheme ?? false);
          setClientName(brandingSettings.clientName || '');
          setSupportEmail(brandingSettings.supportEmail || '');
          setSupportPhone(brandingSettings.supportPhone || '');
          setSupportContactDisplay(parseSupportContactDisplay(brandingSettings.supportContactDisplay));
          setSupportContactFallback(brandingSettings.supportContactFallback ?? null);
        }

        if (orgLocaleSettings?.defaultLocale) {
          setOrgDefaultLocale(orgLocaleSettings.defaultLocale);
        }

        setClientPortalLocale(clientPortalLocaleSettings?.defaultLocale ?? null);
        setAppointmentsEnabled(portalFeatureSettings.appointmentsEnabled);
        setPortalReports(pickPortalReportSettings(portalFeatureSettings));
        setInvitationValidityDays(portalFeatureSettings.invitationValidityDays);
      } catch (error) {
        console.error('Failed to load tenant settings:', error);
      } finally {
        setBrandingLoading(false);
        setLocaleLoading(false);
        setPortalFeaturesLoading(false);
      }
    };

    loadTenantSettings();
  }, []);

  useEffect(() => {
    if (!advancedAppearanceEnabled) {
      setThemeTokens(null);
      return;
    }

    let cancelled = false;
    void getTenantThemeAction()
      .then((theme) => {
        if (cancelled) return;
        setThemeTokens(
          theme.pairId === 'custom' && theme.customTheme
            ? { light: theme.customTheme.light, dark: theme.customTheme.dark }
            : customThemePresetFor(theme.pairId),
        );
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('Failed to load tenant theme for the client portal preview:', error);
          setThemeTokens(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [advancedAppearanceEnabled]);

  const handleClientPortalLocaleChange = async (next: string) => {
    if (next === UNSET_LOCALE_VALUE) {
      // Clearing the override is a future enhancement — for now disallow
      // "unset" once something has been chosen and guide the admin to set
      // the org default instead.
      toast(
        t('clientPortalLanguage.unsetHint', {
          defaultValue:
            'To remove the client portal override, change the organization default under Settings → Language.',
        }),
      );
      return;
    }
    if (next === clientPortalLocale) return;
    const locale = next as SupportedLocale;
    setLocaleSaving(true);
    try {
      await updateTenantClientPortalLocaleAction(locale);
      setClientPortalLocale(locale);
      toast.success(
        t('clientPortalLanguage.updated', {
          defaultValue: 'Client portal default language updated to {{language}}',
          language: LOCALE_CONFIG.localeNames[locale],
        }),
      );
    } catch (error) {
      handleError(error, t('clientPortalLanguageConfig.updateFailed', { defaultValue: 'Failed to update client portal default language' }));
    } finally {
      setLocaleSaving(false);
    }
  };

  const handleAppointmentsEnabledChange = async (enabled: boolean) => {
    const previous = appointmentsEnabled;
    setAppointmentsEnabled(enabled);
    setPortalFeaturesSaving(true);

    try {
      const result = await updateClientPortalFeatureSettings({
        appointmentsEnabled: enabled,
      });
      if (isActionPermissionError(result)) {
        setAppointmentsEnabled(previous);
        handleError(result);
        return;
      }

      setAppointmentsEnabled(result.appointmentsEnabled);
      toast.success(
        result.appointmentsEnabled
          ? t('clientPortal.features.appointmentsEnabled', {
              defaultValue: 'Appointments are now available in the client portal',
            })
          : t('clientPortal.features.appointmentsDisabled', {
              defaultValue: 'Appointments are now hidden from the client portal',
            }),
      );
    } catch (error) {
      setAppointmentsEnabled(previous);
      handleError(
        error,
        t('clientPortal.features.updateFailed', {
          defaultValue: 'Failed to update client portal features',
        }),
      );
    } finally {
      setPortalFeaturesSaving(false);
    }
  };

  /** Each switch is its own key in tenant_settings.clientPortal, so flipping one never moves another. */
  const handlePortalReportChange = async (key: keyof PortalReportSettings, enabled: boolean) => {
    const previous = portalReports;
    setPortalReports({ ...previous, [key]: enabled });
    setPortalFeaturesSaving(true);

    try {
      const result = await updateClientPortalFeatureSettings({ [key]: enabled });
      if (isActionPermissionError(result)) {
        setPortalReports(previous);
        handleError(result);
        return;
      }

      setPortalReports(pickPortalReportSettings(result));
      toast.success(
        t('clientPortal.features.reportsUpdated', {
          defaultValue: 'Client portal report settings updated',
        }),
      );
    } catch (error) {
      setPortalReports(previous);
      handleError(
        error,
        t('clientPortal.features.updateFailed', {
          defaultValue: 'Failed to update client portal features',
        }),
      );
    } finally {
      setPortalFeaturesSaving(false);
    }
  };

  const handleInvitationValidityDaysChange = async (next: string) => {
    const days = Number(next);
    if (!Number.isFinite(days) || days === invitationValidityDays) return;

    const previous = invitationValidityDays;
    setInvitationValidityDays(days);
    setPortalFeaturesSaving(true);

    try {
      const result = await updateClientPortalFeatureSettings({ invitationValidityDays: days });
      if (isActionPermissionError(result)) {
        setInvitationValidityDays(previous);
        handleError(result);
        return;
      }

      setInvitationValidityDays(result.invitationValidityDays);
      toast.success(
        t('clientPortal.features.invitationValidityUpdated', {
          count: result.invitationValidityDays,
          defaultValue_one: 'New invitations will stay valid for {{count}} day',
          defaultValue_other: 'New invitations will stay valid for {{count}} days',
        }),
      );
    } catch (error) {
      setInvitationValidityDays(previous);
      handleError(
        error,
        t('clientPortal.features.updateFailed', {
          defaultValue: 'Failed to update client portal features',
        }),
      );
    } finally {
      setPortalFeaturesSaving(false);
    }
  };

  const saveBrandingSettings = async (updates: Partial<{
    primaryColor: string;
    secondaryColor: string;
    portalHeroGradient: PortalHeroGradient;
    portalSidebarStyle: PortalSidebarStyle;
    portalSidebarColor: string;
    portalFollowsTheme: boolean;
    clientName: string;
    supportEmail: string;
    supportPhone: string;
    supportContactDisplay: TenantSupportContactDisplay;
  }>) => {
    const brandingData = {
      logoUrl: logoUrl, // Keep existing logo URL
      logoDarkUrl: logoDarkUrl, // Keep existing dark logo URL
      primaryColor: updates.primaryColor || primaryColor,
      secondaryColor: updates.secondaryColor || secondaryColor,
      portalHeroGradient: updates.portalHeroGradient ?? portalHeroGradient,
      portalSidebarStyle: updates.portalSidebarStyle ?? portalSidebarStyle,
      portalSidebarColor: updates.portalSidebarColor ?? portalSidebarColor,
      ...(advancedAppearanceEnabled
        ? { portalFollowsTheme: updates.portalFollowsTheme ?? portalFollowsTheme }
        : {}),
      clientName: updates.clientName !== undefined ? updates.clientName : clientName,
      supportEmail: updates.supportEmail !== undefined ? updates.supportEmail : supportEmail,
      supportPhone: updates.supportPhone !== undefined ? updates.supportPhone : supportPhone,
      supportContactDisplay: updates.supportContactDisplay ?? supportContactDisplay,
    };

    await updateTenantBrandingAction(brandingData);
    toast.success(t('clientPortal.brandingUpdated'));
  };

  const handleSaveBranding = async () => {
    setBrandingSaving(true);
    try {
      await saveBrandingSettings({
        primaryColor,
        secondaryColor,
        portalHeroGradient,
        portalSidebarStyle,
        portalSidebarColor,
        portalFollowsTheme,
        clientName,
        supportEmail,
        supportPhone,
        supportContactDisplay,
      });
      // Refresh branding context after saving
      await refreshBranding();
      await refreshSupportContactFallback();

      // Re-check custom domain status
      try {
        const status = await getPortalDomainStatusAction();
        setHasCustomDomain(!!status?.domain);
      } catch (error) {
        console.error('Failed to re-check custom domain:', error);
      }
    } catch (error) {
      handleError(error, t('clientPortal.branding.saveFailed', { defaultValue: 'Failed to save branding settings' }));
    } finally {
      setBrandingSaving(false);
    }
  };

  // Upload/delete wrappers per logo variant; each refreshes the branding
  // context so the preview and the live portal pick the new artwork up.
  const handleLogoUpload = (variant: EntityLogoVariant) =>
    async (entityId: string, formData: FormData) => {
      const result = await uploadTenantLogo(entityId, formData, variant);
      if (result.success) {
        await refreshLogoInfo();
        await refreshBranding();
      }
      return result;
    };

  const handleLogoDelete = (variant: EntityLogoVariant) =>
    async (entityId: string) => {
      const result = await deleteTenantLogo(entityId, variant);
      if (result.success) {
        await refreshLogoInfo();
        await refreshBranding();
      }
      return result;
    };

  // Re-cuts a square mark from the image it came from: the square upload when
  // there was one, otherwise the matching wide logo.
  const handleLogoRecrop = (variant: EntityLogoVariant) =>
    async (entityId: string, crop: LogoCropRect) => {
      const result = await recropTenantLogo(entityId, variant, crop);
      if (result.success) {
        await refreshLogoInfo();
        await refreshBranding();
      }
      return result;
    };

  const handleLogoLink = (variant: EntityLogoVariant) =>
    async ({ entityId, documentId }: { entityId: string; documentId: string }) => {
      const result = await linkDocumentAsTenantLogo(entityId, documentId, variant);
      if (result.success) {
        await refreshLogoInfo();
        await refreshBranding();
      }
      return result;
    };

  const renderLogoDocumentSelector = (variant: EntityLogoVariant) =>
    ({ isOpen, onClose, onSelectDocumentId }: {
      isOpen: boolean;
      onClose: () => void;
      onSelectDocumentId: (documentId: string) => void;
    }) => (
      <DocumentSelector
        id={`client-portal-logo-${variant}-document-selector`}
        isOpen={isOpen}
        onClose={onClose}
        singleSelect
        typeFilter="image"
        title={t('appearance.whiteLabel.linkDocument.title', { defaultValue: 'Use an uploaded image' })}
        description={t('appearance.whiteLabel.linkDocument.description', {
          defaultValue:
            'Pick an image you have already uploaded to Documents. The document itself is left as it is.',
        })}
        onDocumentSelected={async (document: IDocument) => {
          onSelectDocumentId(document.document_id);
        }}
      />
    );

  /** A mark cut from the wide logo leaves that logo alone — say so only then. */
  const marksWideSource = (variant: 'default' | 'dark') => {
    const mark = logoInfo?.[variant];
    const wide = logoInfo?.[variant === 'dark' ? 'wide-dark' : 'wide'];
    return !mark?.cropSourceUrl || (!!wide?.url && mark.cropSourceUrl === wide.url);
  };
  const markCropHelp = (variant: 'default' | 'dark') => (marksWideSource(variant)
    ? t('clientPortal.branding.cropHelp', {
        defaultValue:
          'Drag and zoom to choose the part shown in the portal side panel and every circular frame. Your wide logo is not changed.',
      })
    : t('clientPortal.branding.cropHelpFromSquare', {
        defaultValue:
          'Drag and zoom to choose the part shown in the portal side panel and every circular frame. Only the mark is changed, so you can adjust it again later.',
      }));

  const squareWarning = t('clientPortal.branding.warnings.expectSquare', {
    defaultValue:
      'That image is much wider than it is tall. This slot fills square spaces — the wide logo slot is probably the one you want.',
  });
  const wideWarning = t('clientPortal.branding.warnings.expectWide', {
    defaultValue:
      'That image is close to square. The wide logo slot is for a landscape wordmark — a square mark belongs in the slot above.',
  });

  return (
    <div className="space-y-6">
      <ClientPortalDomainSettings
        headerAction={advancedAppearanceEnabled ? (
          <CopyClientPortalLinkButton id="copy-client-portal-link-branding-button" />
        ) : undefined}
      />

      <Card>
        <CardHeader>
          <CardTitle>
            <div className="flex items-center gap-2">
              <Calendar className="h-5 w-5" />
              {t('clientPortal.features.title', { defaultValue: 'Portal features' })}
            </div>
          </CardTitle>
          <CardDescription>
            {t('clientPortal.features.description', {
              defaultValue: 'Choose which self-service features clients can access.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-start justify-between gap-6">
            <div>
              <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                {t('clientPortal.features.appointmentsLabel', {
                  defaultValue: 'Appointments',
                })}
              </div>
              <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
                {t('clientPortal.features.appointmentsHelp', {
                  defaultValue: 'Allow clients to view and request appointments from the client portal.',
                })}
              </p>
            </div>
            <Switch
              id="client-portal-appointments-enabled"
              checked={appointmentsEnabled}
              onCheckedChange={handleAppointmentsEnabledChange}
              disabled={portalFeaturesLoading || portalFeaturesSaving}
              aria-label={t('clientPortal.features.appointmentsLabel', {
                defaultValue: 'Appointments',
              })}
            />
          </div>
          <div className="mt-6 border-t border-[rgb(var(--color-border-100))] pt-6">
            <div className="flex items-start justify-between gap-6">
              <div>
                <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                  {t('clientPortal.features.reportsLabel', { defaultValue: 'Reports' })}
                </div>
                <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
                  {t('clientPortal.features.reportsHelp', {
                    defaultValue: 'Show clients a Reports section with the reports you select.',
                  })}
                </p>
              </div>
              <Switch
                id="client-portal-reports-enabled"
                checked={portalReports.reportsEnabled}
                onCheckedChange={(enabled) => handlePortalReportChange('reportsEnabled', enabled)}
                disabled={portalFeaturesLoading || portalFeaturesSaving}
                aria-label={t('clientPortal.features.reportsLabel', { defaultValue: 'Reports' })}
              />
            </div>
            <div
              role="group"
              aria-label={t('clientPortal.features.reportsLabel', { defaultValue: 'Reports' })}
              className="mt-3 space-y-2"
            >
              <Checkbox
                id="client-portal-warranty-report-enabled"
                label={t('clientPortal.features.warrantyReportLabel', { defaultValue: 'Warranty expiry' })}
                checked={portalReports.warrantyReportEnabled}
                onChange={(event) => handlePortalReportChange('warrantyReportEnabled', event.target.checked)}
                disabled={reportChoicesDisabled}
              />
              <Checkbox
                id="client-portal-audit-report-enabled"
                label={t('clientPortal.features.auditReportLabel', { defaultValue: 'Site audits' })}
                checked={portalReports.auditReportEnabled}
                onChange={(event) => handlePortalReportChange('auditReportEnabled', event.target.checked)}
                disabled={reportChoicesDisabled}
              />
              <Checkbox
                id="client-portal-service-summary-enabled"
                label={t('clientPortal.features.serviceSummaryLabel', { defaultValue: 'Service summary' })}
                checked={portalReports.serviceSummaryEnabled}
                onChange={(event) => handlePortalReportChange('serviceSummaryEnabled', event.target.checked)}
                disabled={reportChoicesDisabled || !serviceSummaryTierAllowed}
              />
              {serviceSummaryTierAllowed ? null : (
                <p className="pl-6 text-xs text-[rgb(var(--color-text-500))]">
                  {t('clientPortal.features.serviceSummaryTierHint', {
                    tierLabel: serviceSummaryTierLabel,
                    defaultValue:
                      'The service summary report is part of the {{tierLabel}} plan. Upgrade to offer it in the client portal.',
                  })}
                </p>
              )}
              <div className="space-y-2 pl-6">
                <Checkbox
                  id="client-portal-service-summary-sla-enabled"
                  label={t('clientPortal.features.serviceSummarySlaLabel', {
                    defaultValue: 'Include service levels',
                  })}
                  checked={portalReports.serviceSummarySlaEnabled}
                  onChange={(event) => handlePortalReportChange('serviceSummarySlaEnabled', event.target.checked)}
                  disabled={serviceSummarySectionsDisabled}
                />
                <Checkbox
                  id="client-portal-service-summary-hours-enabled"
                  label={t('clientPortal.features.serviceSummaryHoursLabel', {
                    defaultValue: 'Include hours and prepaid balance',
                  })}
                  checked={portalReports.serviceSummaryHoursEnabled}
                  onChange={(event) => handlePortalReportChange('serviceSummaryHoursEnabled', event.target.checked)}
                  disabled={serviceSummarySectionsDisabled}
                />
              </div>
            </div>
            <p className="mt-3 text-xs text-[rgb(var(--color-text-500))]">
              {t('clientPortal.features.reportsPermissionHint', {
                defaultValue:
                  'A portal role also needs the permission for each report (Security → Permissions, Client portal view). Hours and prepaid balance also need billing access.',
              })}
            </p>
          </div>
          <div className="mt-6 flex items-start justify-between gap-6 border-t border-[rgb(var(--color-border-100))] pt-6">
            <div>
              <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                {t('clientPortal.features.invitationValidityLabel', {
                  defaultValue: 'Invitation validity',
                })}
              </div>
              <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
                {t('clientPortal.features.invitationValidityHelp', {
                  defaultValue:
                    'How long a client portal invitation link stays usable. Applies to invitations sent from now on; invitations already sent keep the period they were sent with. Resending an invitation gives it the full period again.',
                })}
              </p>
            </div>
            <div className="w-48 shrink-0">
              <CustomSelect
                id="client-portal-invitation-validity-days"
                value={String(invitationValidityDays)}
                options={invitationValidityOptions}
                onValueChange={handleInvitationValidityDaysChange}
                disabled={portalFeaturesLoading || portalFeaturesSaving}
                data-automation-id="client-portal-invitation-validity-days-select"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Client Portal Language Card */}
      <Card>
        <CardHeader>
          <CardTitle>
            <span className="flex items-center gap-2">
              <Globe className="h-5 w-5" />
              {t('clientPortalLanguage.title', { defaultValue: 'Client portal language' })}
            </span>
          </CardTitle>
          <CardDescription>
            {t('clientPortalLanguage.description', {
              defaultValue:
                'Override the default language for client portal users only. MSP staff keep the organization default.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-6">
            <div className="space-y-2">
              <CustomSelect
                id="client-portal-default-language"
                label={t('clientPortalLanguage.fields.defaultLanguage', { defaultValue: 'Default language' })}
                options={languageOptions}
                value={clientPortalLocale ?? UNSET_LOCALE_VALUE}
                onValueChange={handleClientPortalLocaleChange}
                disabled={localeLoading || localeSaving}
                placeholder={t('clientPortalLanguage.placeholder', { defaultValue: 'Select a language' })}
                data-automation-id="client-portal-default-language-select"
              />
              <p className="text-sm text-gray-500">
                {t('clientPortalLanguage.help.defaultLanguage', {
                  defaultValue:
                    'When set, client portal users see this language unless their individual preference or their client\'s default overrides it.',
                })}
              </p>
            </div>
            <LanguageHierarchyTable />
          </div>
        </CardContent>
      </Card>

      {/* Branding Settings Card */}
      <Card>
        <CardHeader>
          <CardTitle>
            <span className="flex items-center gap-2">
              <Palette className="h-5 w-5" />
              {t('clientPortal.branding.title')}
            </span>
          </CardTitle>
          <CardDescription>
            {t('clientPortal.branding.description')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-6">
            {/* Company Name */}
            <div>
              <Input
                id="company-name"
                label={t('clientPortal.branding.fields.companyName')}
                type="text"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                placeholder={t('clientPortal.yourCompanyName')}
                disabled={brandingLoading || brandingSaving}
                containerClassName="mb-1"
              />
              <p className="text-sm text-gray-500">
                {t('clientPortal.branding.help.companyName')}
              </p>
            </div>

            {/* Support contact: the two values on the left, and beside them the
                choice of which lines the portal's Need help? panel prints. */}
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
              <div className="space-y-6">
                {/* Support Email */}
                <div>
                  <Input
                    id="support-email"
                    label={t('clientPortal.branding.fields.supportEmail', { defaultValue: 'Support email' })}
                    type="email"
                    value={supportEmail}
                    onChange={(e) => setSupportEmail(e.target.value)}
                    placeholder="support@yourcompany.com"
                    disabled={brandingLoading || brandingSaving}
                    containerClassName="mb-1"
                  />
                  <p className="text-sm text-gray-500">
                    {t('clientPortal.branding.help.supportEmail', {
                      defaultValue: 'Used in outbound emails such as appointment confirmations, and shown in the client portal’s Need help? panel once you select it alongside. Left empty, the portal falls back to the email on your own company’s location.'
                    })}
                  </p>
                </div>

                {/* Support Phone */}
                <div>
                  <Input
                    id="support-phone"
                    label={t('clientPortal.branding.fields.supportPhone', { defaultValue: 'Support phone' })}
                    type="tel"
                    value={supportPhone}
                    onChange={(e) => setSupportPhone(e.target.value)}
                    placeholder="+1 (555) 123-4567"
                    disabled={brandingLoading || brandingSaving}
                    containerClassName="mb-1"
                  />
                  <p className="text-sm text-gray-500">
                    {t('clientPortal.branding.help.supportPhone', {
                      defaultValue: 'Optional. Used in client-facing emails, and shown in the client portal’s Need help? panel once you select it alongside. Left empty, the portal falls back to the phone on your own company’s location.'
                    })}
                  </p>
                </div>
              </div>

              <div>
                {/* Themed tokens rather than gray utilities, matching Input's own label. */}
                <label className="block text-sm font-medium mb-2 text-[rgb(var(--color-text-700))]">
                  {t('clientPortal.branding.fields.supportContactDisplay', {
                    defaultValue: 'Show in the client portal',
                  })}
                </label>
                <div className="space-y-2">
                  {SUPPORT_CONTACT_DISPLAY_LINES.map(({ key, id, label, defaultValue }) => (
                    <Checkbox
                      key={key}
                      id={id}
                      label={t(label, { defaultValue })}
                      checked={supportContactDisplay[key]}
                      onChange={(e) => setSupportContactDisplay((current) => ({
                        ...current,
                        [key]: e.target.checked,
                      }))}
                      disabled={brandingLoading || brandingSaving}
                    />
                  ))}
                </div>
                <p className="text-sm mt-2 text-[rgb(var(--color-text-500))]">
                  {t('clientPortal.branding.help.supportContactDisplay', {
                    defaultValue: 'Pick what the client portal’s Need help? panel shows your clients. Nothing is shown until you select a line. The address always comes from your own company’s location.',
                  })}
                </p>
              </div>
            </div>

            {/* Logo uploads — the light and dark marks side by side, since they
                are two versions of the same thing. */}
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  {t('clientPortal.branding.fields.companyLogo')}
                </label>
                {tenantId && (
                  <EntityImageUpload
                    entityType="tenant"
                    entityId={tenantId}
                    entityName={clientName || t('tabs.clientPortal', { defaultValue: 'Client portal' })}
                    imageUrl={logoUrl}
                    wideImageUrl={logoWideUrl || null}
                    cropSourceUrl={logoInfo?.default.cropSourceUrl ?? null}
                    imageFileName={logoInfo?.default.fileName ?? null}
                    uploadAction={handleLogoUpload('default')}
                    deleteAction={handleLogoDelete('default')}
                    recropAction={handleLogoRecrop('default')}
                    linkDocumentAsAvatar={handleLogoLink('default')}
                    renderDocumentSelector={renderLogoDocumentSelector('default')}
                    cropWideToSquare
                    cropHelpText={markCropHelp('default')}
                    onImageChange={(newLogoUrl) => {
                      setLogoUrl(newLogoUrl || '');
                    }}
                    previewShape="square"
                    aspectHint={{ expects: 'square', warning: squareWarning }}
                    size="lg"
                  />
                )}
                <p className="text-sm text-gray-500 mt-2">
                  {t('clientPortal.branding.help.companyLogo')}
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  {t('clientPortal.branding.fields.companyLogoDark', {
                    defaultValue: 'Logo for dark backgrounds',
                  })}
                </label>
                {tenantId && (
                  <EntityImageUpload
                    entityType="tenant"
                    entityId={tenantId}
                    entityName={clientName || t('tabs.clientPortal', { defaultValue: 'Client portal' })}
                    imageUrl={logoDarkUrl}
                    wideImageUrl={logoWideDarkUrl || null}
                    cropSourceUrl={logoInfo?.dark.cropSourceUrl ?? null}
                    imageFileName={logoInfo?.dark.fileName ?? null}
                    uploadAction={handleLogoUpload('dark')}
                    deleteAction={handleLogoDelete('dark')}
                    recropAction={handleLogoRecrop('dark')}
                    linkDocumentAsAvatar={handleLogoLink('dark')}
                    renderDocumentSelector={renderLogoDocumentSelector('dark')}
                    cropWideToSquare
                    cropHelpText={markCropHelp('dark')}
                    onImageChange={(newLogoUrl) => {
                      setLogoDarkUrl(newLogoUrl || '');
                    }}
                    previewShape="square"
                    aspectHint={{ expects: 'square', warning: squareWarning }}
                    size="lg"
                  />
                )}
                <p className="text-sm text-gray-500 mt-2">
                  {t('clientPortal.branding.help.companyLogoDark', {
                    defaultValue: 'Optional. Used on the portal side panel and dark mode screens. Falls back to the company logo when empty.',
                  })}
                </p>
              </div>

              {/* The wordmark slots are the same storage the MSP side menu reads,
                  so they only appear where white-labeling exists at all. */}
              {advancedAppearanceEnabled && (
                <>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {t('clientPortal.branding.fields.companyLogoWide', {
                        defaultValue: 'Wide logo (optional)',
                      })}
                    </label>
                    {tenantId && (
                      <EntityImageUpload
                        entityType="tenant"
                        entityId={tenantId}
                        entityName={clientName || t('tabs.clientPortal', { defaultValue: 'Client portal' })}
                        imageUrl={logoWideUrl}
                        imageFileName={logoInfo?.wide.fileName ?? null}
                        uploadAction={handleLogoUpload('wide')}
                        deleteAction={handleLogoDelete('wide')}
                        linkDocumentAsAvatar={handleLogoLink('wide')}
                        renderDocumentSelector={renderLogoDocumentSelector('wide')}
                        onImageChange={(newLogoUrl) => {
                          setLogoWideUrl(newLogoUrl || '');
                        }}
                        previewShape="rect"
                        aspectHint={{ expects: 'wide', warning: wideWarning }}
                        size="lg"
                      />
                    )}
                    <p className="text-sm text-gray-500 mt-2">
                      {t('clientPortal.branding.help.companyLogoWide', {
                        defaultValue:
                          'Shown at the top of the expanded portal side panel, at 32px tall. Include your company name in the image — the panel stops printing it separately.',
                      })}
                    </p>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {t('clientPortal.branding.fields.companyLogoWideDark', {
                        defaultValue: 'Wide logo for dark backgrounds (optional)',
                      })}
                    </label>
                    {tenantId && (
                      <EntityImageUpload
                        entityType="tenant"
                        entityId={tenantId}
                        entityName={clientName || t('tabs.clientPortal', { defaultValue: 'Client portal' })}
                        imageUrl={logoWideDarkUrl}
                        imageFileName={logoInfo?.['wide-dark'].fileName ?? null}
                        uploadAction={handleLogoUpload('wide-dark')}
                        deleteAction={handleLogoDelete('wide-dark')}
                        linkDocumentAsAvatar={handleLogoLink('wide-dark')}
                        renderDocumentSelector={renderLogoDocumentSelector('wide-dark')}
                        onImageChange={(newLogoUrl) => {
                          setLogoWideDarkUrl(newLogoUrl || '');
                        }}
                        previewShape="rect"
                        aspectHint={{ expects: 'wide', warning: wideWarning }}
                        size="lg"
                      />
                    )}
                    <p className="text-sm text-gray-500 mt-2">
                      {t('clientPortal.branding.help.companyLogoWideDark', {
                        defaultValue: 'Optional. Used while the side panel background is dark. Falls back to the wide logo.',
                      })}
                    </p>
                  </div>
                </>
              )}
            </div>

            {/* Color Palette */}
            <div className="space-y-4">
              <label className="block text-sm font-medium text-gray-700">
                {t('clientPortal.branding.fields.colorPalette')}
              </label>
              {advancedAppearanceEnabled && (
                <>
                  <p className="text-sm text-gray-500" data-automation-id="client-portal-palette-scope">
                    {t('clientPortal.branding.help.colorPalette', {
                      defaultValue:
                        'These are accents on top of the organization theme: the primary color paints buttons, links and the welcome banner, the secondary color the banner’s second half and supporting accents, and the side panel picks up whichever you choose. Every other surface — page, cards, text, borders — comes from the theme under Settings → Appearance.',
                    })}
                  </p>

                  <div className="flex items-start justify-between gap-6 rounded-md border border-[rgb(var(--color-border-200))] p-3">
                    <div>
                      <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                        {t('clientPortal.branding.fields.followTheme', {
                          defaultValue: 'Use the organization theme in the portal',
                        })}
                      </div>
                      <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
                        {t('clientPortal.branding.help.followTheme', {
                          defaultValue:
                            'When on, the client portal uses the theme chosen under Settings → Appearance. When off, the colors below override it.',
                        })}
                      </p>
                    </div>
                    <Switch
                      id="client-portal-follow-theme"
                      checked={portalFollowsTheme}
                      disabled={brandingLoading || brandingSaving}
                      onCheckedChange={setPortalFollowsTheme}
                      aria-label={t('clientPortal.branding.fields.followTheme', {
                        defaultValue: 'Use the organization theme in the portal',
                      })}
                      data-automation-id="client-portal-follow-theme-switch"
                    />
                  </div>

                  {portalFollowsTheme && (
                    <p
                      className="text-xs text-[rgb(var(--color-text-500))]"
                      data-automation-id="client-portal-follow-theme-note"
                    >
                      {t('clientPortal.branding.help.followThemeActive', {
                        defaultValue:
                          'The colors below are kept but not applied while the portal follows the organization theme.',
                      })}
                    </p>
                  )}
                </>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-2">
                    {t('clientPortal.branding.fields.primaryColor')}
                  </label>
                  <ColorPicker
                    currentBackgroundColor={primaryColor || '#8B5CF6'}
                    onSave={(color) => {
                      // Set color or empty string to clear tenant override
                      setPrimaryColor(color || '');
                    }}
                    trigger={
                      <button
                        type="button"
                        className="flex items-center gap-2 px-3 py-2 border border-[rgb(var(--color-border-400))] rounded-md hover:bg-gray-50 transition-colors w-full"
                        disabled={brandingLoading || brandingSaving}
                      >
                        <div
                          className="w-8 h-8 rounded border border-gray-300"
                          style={{ backgroundColor: primaryColor || '#8B5CF6' }}
                        />
                        <span className="text-sm">{primaryColor || '#8B5CF6'}</span>
                      </button>
                    }
                    showTextColor={false}
                    previewType="circle"
                    colorMode="tag"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    {t('clientPortal.branding.help.primaryColor')}
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-2">
                    {t('clientPortal.branding.fields.secondaryColor')}
                  </label>
                  <ColorPicker
                    currentBackgroundColor={secondaryColor || '#6366F1'}
                    onSave={(color) => {
                      // Set color or empty string to clear tenant override
                      setSecondaryColor(color || '');
                    }}
                    trigger={
                      <button
                        type="button"
                        className="flex items-center gap-2 px-3 py-2 border border-[rgb(var(--color-border-400))] rounded-md hover:bg-gray-50 transition-colors w-full"
                        disabled={brandingLoading || brandingSaving}
                      >
                        <div
                          className="w-8 h-8 rounded border border-gray-300"
                          style={{ backgroundColor: secondaryColor || '#6366F1' }}
                        />
                        <span className="text-sm">{secondaryColor || '#6366F1'}</span>
                      </button>
                    }
                    showTextColor={false}
                    previewType="circle"
                    colorMode="tag"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    {t('clientPortal.branding.help.secondaryColor')}
                  </p>
                </div>
              </div>

              <div>
                <CustomSelect
                  id="client-portal-hero-gradient"
                  label={t('clientPortal.branding.fields.heroGradient', { defaultValue: 'Dashboard hero gradient' })}
                  options={[
                    {
                      value: 'primary-shades',
                      label: t('clientPortal.branding.heroGradient.primaryShades', {
                        defaultValue: 'Primary color to primary shade',
                      }),
                    },
                    {
                      value: 'primary-secondary',
                      label: t('clientPortal.branding.heroGradient.primarySecondary', {
                        defaultValue: 'Primary color to secondary color',
                      }),
                    },
                  ]}
                  value={portalHeroGradient}
                  onValueChange={(value) => setPortalHeroGradient(value as PortalHeroGradient)}
                  className="!w-fit"
                  disabled={brandingLoading || brandingSaving}
                  data-automation-id="client-portal-hero-gradient-select"
                />
                <p className="text-xs text-gray-500 mt-1">
                  {t('clientPortal.branding.help.heroGradient', {
                    defaultValue: 'Controls the welcome banner gradient on the client dashboard.',
                  })}
                </p>
              </div>

              <div>
                <CustomSelect
                  id="client-portal-sidebar-style"
                  label={t('clientPortal.branding.fields.sidebarStyle', { defaultValue: 'Side panel color' })}
                  options={[
                    {
                      value: 'default',
                      label: t('clientPortal.branding.sidebarStyle.default', {
                        defaultValue: 'Default (dark slate)',
                      }),
                    },
                    {
                      value: 'primary',
                      label: t('clientPortal.branding.sidebarStyle.primary', {
                        defaultValue: 'Primary color',
                      }),
                    },
                    {
                      value: 'secondary',
                      label: t('clientPortal.branding.sidebarStyle.secondary', {
                        defaultValue: 'Secondary color',
                      }),
                    },
                    {
                      value: 'custom',
                      label: t('clientPortal.branding.sidebarStyle.custom', {
                        defaultValue: 'Custom color',
                      }),
                    },
                  ]}
                  value={portalSidebarStyle}
                  onValueChange={(value) => setPortalSidebarStyle(value as PortalSidebarStyle)}
                  className="!w-fit"
                  disabled={brandingLoading || brandingSaving}
                  data-automation-id="client-portal-sidebar-style-select"
                />
                <p className="text-xs text-gray-500 mt-1">
                  {t('clientPortal.branding.help.sidebarStyle', {
                    defaultValue: 'Tints the client portal side panel with your primary or secondary color.',
                  })}
                </p>
              </div>

              {portalSidebarStyle === 'custom' && (
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-2">
                    {t('clientPortal.branding.fields.sidebarColor', {
                      defaultValue: 'Custom side panel color',
                    })}
                  </label>
                  <ColorPicker
                    currentBackgroundColor={portalSidebarColor || '#0C111D'}
                    onSave={(color) => setPortalSidebarColor(color || '')}
                    trigger={
                      <button
                        type="button"
                        className="flex items-center gap-2 px-3 py-2 border border-[rgb(var(--color-border-400))] rounded-md transition-colors w-fit"
                        disabled={brandingLoading || brandingSaving}
                        data-automation-id="client-portal-sidebar-color-picker"
                      >
                        <div
                          className="w-8 h-8 rounded border border-gray-300"
                          style={{ backgroundColor: portalSidebarColor || '#0C111D' }}
                        />
                        <span className="text-sm">{portalSidebarColor || '#0C111D'}</span>
                      </button>
                    }
                    showTextColor={false}
                    previewType="circle"
                    colorMode="tag"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    {t('clientPortal.branding.help.sidebarColor', {
                      defaultValue: 'Any color you like. The panel uses a darkened shade of it so the light side panel text stays readable.',
                    })}
                  </p>
                </div>
              )}
            </div>

            {/* Preview Selection Buttons */}
            <div className="border-t pt-4">
              <h4 className="text-sm font-medium text-gray-700 mb-3">{t('clientPortal.branding.preview')}</h4>
              <div className="flex items-center gap-3 mb-3">
                <Switch
                  id="branding-preview-theme-toggle"
                  checked={previewTheme === 'dark'}
                  onCheckedChange={(checked) => setPreviewTheme(checked ? 'dark' : 'light')}
                  label={t('clientPortal.branding.previewDarkMode')}
                  aria-label={t('clientPortal.brandingPreviewMode')}
                />
              </div>
              <div className="flex gap-2 mb-3">
                <Button
                  id="preview-dashboard"
                  type="button"
                  variant={previewMode === 'dashboard' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setPreviewMode(previewMode === 'dashboard' ? null : 'dashboard')}
                >
                  {previewMode === 'dashboard' ? t('clientPortal.branding.actions.hideDashboard') : t('clientPortal.branding.actions.previewDashboard')}
                </Button>
                {(() => {
                  const disabledMessage = t('clientPortal.branding.customDomainRequired');
                  const signInButton = (
                    <Button
                      id="preview-signin"
                      type="button"
                      variant={previewMode === 'signin' ? 'default' : 'outline'}
                      size="sm"
                      className={!hasCustomDomain ? 'cursor-not-allowed opacity-50' : ''}
                      onClick={(e) => {
                        if (!hasCustomDomain) {
                          e.preventDefault();
                          e.stopPropagation();
                          return;
                        }
                        setPreviewMode(previewMode === 'signin' ? null : 'signin');
                      }}
                      aria-disabled={!hasCustomDomain || undefined}
                      aria-describedby={!hasCustomDomain ? 'preview-signin-disabled-reason' : undefined}
                    >
                      {previewMode === 'signin' ? t('clientPortal.branding.actions.hideSignIn') : t('clientPortal.branding.actions.previewSignIn')}
                    </Button>
                  );
                  return !hasCustomDomain ? (
                    <>
                      <Tooltip content={disabledMessage}>{signInButton}</Tooltip>
                      <span id="preview-signin-disabled-reason" className="sr-only">
                        {disabledMessage}
                      </span>
                    </>
                  ) : (
                    signInButton
                  );
                })()}
              </div>

              {/* Dashboard Preview — small, hand-rolled mock that mirrors the
                  live client portal layout. Theme classes are switched per
                  previewTheme so the dark-mode toggle actually changes colors;
                  the wrapper is height-bounded so the page doesn't grow huge
                  when the preview is open. */}
              {previewMode === 'dashboard' && (() => {
                const isDark = previewTheme === 'dark';
                const pageBg = isDark ? 'bg-slate-950' : 'bg-gray-100';
                const surface = isDark ? 'bg-slate-900' : 'bg-white';
                const surfaceMuted = isDark ? 'bg-slate-800' : 'bg-white';
                const borderCls = isDark ? 'border-slate-700' : 'border-gray-200';
                const heading = isDark ? 'text-slate-100' : 'text-gray-900';
                const text = isDark ? 'text-slate-300' : 'text-gray-700';
                const subtext = isDark ? 'text-slate-400' : 'text-gray-500';
                const sidebarInactiveText = isDark ? '#94a3b8' : '#cbd5e1';
                // While the portal follows the organization theme its own brand
                // colors are inert, so the preview shows the theme's instead.
                const themeColors = advancedAppearanceEnabled && portalFollowsTheme
                  ? themeTokens?.[isDark ? 'dark' : 'light']
                  : undefined;
                const previewPrimary = themeColors?.primary || primaryColor || (isDark ? '#9855EE' : '#8A4DEA');
                const previewSecondary = themeColors?.secondary || secondaryColor || (isDark ? '#53D7FA' : '#40CFF9');
                const sidebarTint = themeColors
                  ? themeColors.sidebarBg
                  : portalSidebarStyle === 'primary'
                    ? getSidebarShade(previewPrimary, isDark)
                    : portalSidebarStyle === 'secondary'
                      ? getSidebarShade(previewSecondary, isDark)
                      : portalSidebarStyle === 'custom' && portalSidebarColor
                        ? getSidebarShade(portalSidebarColor, isDark)
                        : null;
                // The panel tint is right here, so the preview can pick the same
                // variant the live portal will.
                const previewPanelIsLight = isLightSurface(sidebarTint);
                const previewSidebarLogo = pickLogoForSurface(logoUrl, logoDarkUrl, previewPanelIsLight);
                const previewWideLogo = advancedAppearanceEnabled
                  ? pickLogoForSurface(logoWideUrl, logoWideDarkUrl, previewPanelIsLight)
                  : null;
                const heroGradientEnd = portalHeroGradient === 'primary-secondary'
                  ? previewSecondary
                  : primaryColor || themeColors
                    ? getPrimaryShadeEnd(previewPrimary, isDark)
                    : isDark
                      ? '#B891F5'
                      : '#6E3DBB';

                return (
                  <div className={`border ${borderCls} rounded-lg overflow-hidden ${pageBg} max-h-[560px] overflow-y-auto`}>
                    <div className="flex">
                      {/* Sidebar */}
                      <aside
                        className={`w-40 shrink-0 text-white py-3 ${sidebarTint ? '' : 'bg-slate-900'}`}
                        style={sidebarTint ? { backgroundColor: sidebarTint } : undefined}
                      >
                        <div className="px-3 flex items-center gap-2">
                          {previewWideLogo ? (
                            <img src={previewWideLogo} alt={t('clientPortal.signInPreview.logoAlt', { defaultValue: 'Logo' })} className="h-6 w-auto max-w-full object-contain" />
                          ) : (
                            <>
                              {previewSidebarLogo ? (
                                <img src={previewSidebarLogo} alt={t('clientPortal.signInPreview.logoAlt', { defaultValue: 'Logo' })} className="h-6 w-6 rounded-full object-contain bg-white/10" />
                              ) : (
                                <div
                                  className="h-6 w-6 rounded-full"
                                  style={{ backgroundColor: previewPrimary }}
                                />
                              )}
                              <span className="text-sm font-semibold truncate">
                                {clientName || t('clientPortal.dashboardPreview.clientName', { defaultValue: 'Your client' })}
                              </span>
                            </>
                          )}
                        </div>
                        <div className="px-3 mt-3 text-[10px] uppercase tracking-wider text-slate-400">
                          {t('clientPortal.dashboardPreview.workspaceSection', { defaultValue: 'Workspace' })}
                        </div>
                        <ul className="mt-1 space-y-0.5">
                          {[
                            { label: t('clientPortal.dashboardPreview.navDashboard', { defaultValue: 'Dashboard' }), active: true },
                            { label: t('clientPortal.dashboardPreview.navTickets', { defaultValue: 'Tickets' }), active: false },
                            { label: t('clientPortal.dashboardPreview.navServiceRequests', { defaultValue: 'Service requests' }), active: false },
                            { label: t('clientPortal.dashboardPreview.navProjects', { defaultValue: 'Projects' }), active: false },
                            ...(appointmentsEnabled
                              ? [{ label: t('clientPortal.dashboardPreview.navAppointments', { defaultValue: 'Appointments' }), active: false }]
                              : []),
                            { label: t('clientPortal.dashboardPreview.navDevices', { defaultValue: 'My devices' }), active: false },
                          ].map((item, idx) => (
                            <li key={idx}>
                              <div
                                className="mx-2 rounded px-2 py-1 text-xs"
                                style={
                                  item.active
                                    ? { backgroundColor: `${previewPrimary}33`, color: '#fff' }
                                    : { color: sidebarInactiveText }
                                }
                              >
                                {item.label}
                              </div>
                            </li>
                          ))}
                        </ul>

                        {/* Need help? footer, exactly where the live portal puts
                            it: under the nav, only the ticked lines, gone when
                            nothing resolves. */}
                        {supportContactPreviewLines.length > 0 && (
                          <div id="dashboard-preview-support-contact" className="mt-4 px-3">
                            <div className="h-px bg-white/20 mb-2" aria-hidden />
                            <div className="text-[10px] uppercase tracking-wider text-white/60">
                              {t('clientPortal.dashboardPreview.needHelp', { defaultValue: 'Need help?' })}
                            </div>
                            <div
                              className="mt-1 space-y-0.5 text-[10px] leading-snug break-words"
                              style={{ color: sidebarInactiveText }}
                            >
                              {supportContactPreviewLines.map(({ key, value }) => (
                                <div key={key}>{value}</div>
                              ))}
                            </div>
                          </div>
                        )}
                      </aside>

                      {/* Right column */}
                      <div className="flex-1 min-w-0">
                        {/* Topbar */}
                        <div className={`${surface} border-b ${borderCls} px-4 py-3 flex items-center justify-between`}>
                          <div className="min-w-0">
                            <div className={`text-[10px] uppercase tracking-wider ${subtext} truncate`}>
                              {clientName ? clientName.toUpperCase() : 'CLIENT PORTAL'}
                            </div>
                            <div className={`text-sm font-semibold ${heading}`}>
                              {t('clientPortal.dashboardPreview.dashboardTitle', { defaultValue: 'Dashboard' })}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className={`h-6 w-6 rounded-full ${isDark ? 'bg-slate-700' : 'bg-gray-100'}`} />
                            <div className={`h-6 w-6 rounded-full ${isDark ? 'bg-slate-700' : 'bg-gray-100'}`} />
                            <div className={`h-7 w-7 rounded-full ${isDark ? 'bg-slate-600' : 'bg-gray-300'}`} />
                          </div>
                        </div>

                        {/* Body */}
                        <div className="p-3 space-y-3">
                          {/* Hero */}
                          <div
                            className="rounded-lg p-3 text-white"
                            style={{
                              background: `linear-gradient(90deg, ${previewPrimary}, ${heroGradientEnd})`,
                            }}
                          >
                            <div className="text-[10px] uppercase tracking-wider text-white/80">
                              {t('clientPortal.dashboardPreview.welcomeBack', { defaultValue: 'Welcome back' })}
                            </div>
                            <div className="text-sm font-semibold">
                              {t('clientPortal.dashboardPreview.greeting', { defaultValue: 'Good morning, Alex 👋' })}
                            </div>
                            <p className="mt-1 text-xs text-white/85">
                              {t('clientPortal.dashboardPreview.subtitle')}
                            </p>
                          </div>

                          {/* KPI cards */}
                          <div className="grid grid-cols-5 gap-2">
                            {[
                              { label: t('clientPortal.dashboardPreview.openTickets'), value: '3' },
                              { label: t('clientPortal.dashboardPreview.activeProjects'), value: '5' },
                              { label: t('clientPortal.dashboardPreview.serviceRequests', { defaultValue: 'Service requests' }), value: '2' },
                              { label: t('clientPortal.dashboardPreview.upcomingVisits', { defaultValue: 'Upcoming visits' }), value: '1' },
                              { label: t('clientPortal.dashboardPreview.activeDevices', { defaultValue: 'Active devices' }), value: '8' },
                            ].map((card, idx) => (
                              <div
                                key={idx}
                                className={`rounded-lg ${surfaceMuted} border ${borderCls} p-2`}
                              >
                                <div className={`text-[10px] truncate ${subtext}`}>{card.label}</div>
                                <div
                                  className="mt-1 text-sm font-semibold"
                                  style={{ color: idx === 0 ? previewPrimary : isDark ? '#f1f5f9' : '#111' }}
                                >
                                  {card.value}
                                </div>
                              </div>
                            ))}
                          </div>

                          {/* Activity + side rail */}
                          <div className="grid grid-cols-3 gap-2">
                            <div className={`col-span-2 rounded-lg ${surfaceMuted} border ${borderCls} p-3`}>
                              <div className={`text-xs font-semibold ${heading} mb-2`}>
                                {t('clientPortal.dashboardPreview.recentActivity')}
                              </div>
                              <div className="space-y-1.5">
                                {[
                                  { dot: primaryColor, text: t('clientPortal.dashboardPreview.ticketUpdated'), when: t('clientPortal.dashboardPreview.hoursAgo', { count: 2 }) },
                                  { dot: secondaryColor, text: t('clientPortal.dashboardPreview.newInvoice'), when: t('clientPortal.dashboardPreview.hoursAgo', { count: 5 }) },
                                  { dot: primaryColor, text: t('clientPortal.dashboardPreview.milestoneCompleted'), when: t('clientPortal.dashboardPreview.dayAgo') },
                                ].map((row, idx) => (
                                  <div key={idx} className="flex items-center gap-2 text-[11px]">
                                    <span
                                      className="h-1.5 w-1.5 rounded-full"
                                      style={{ backgroundColor: row.dot || '#8B5CF6' }}
                                    />
                                    <span className={`${text} truncate`}>{row.text}</span>
                                    <span className={`ml-auto ${subtext} shrink-0`}>{row.when}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                            <div className={`rounded-lg ${surfaceMuted} border ${borderCls} p-3`}>
                              <div className={`text-xs font-semibold ${heading} mb-2`}>
                                {t('clientPortal.dashboardPreview.upcomingShort', { defaultValue: 'Upcoming' })}
                              </div>
                              <div className="flex items-start gap-2">
                                <div
                                  className="flex w-9 flex-col items-center justify-center rounded py-1"
                                  style={{
                                    backgroundColor: `${previewPrimary}1A`,
                                    color: previewPrimary,
                                  }}
                                >
                                  <div className="text-[9px] font-semibold uppercase tracking-wider">
                                    {formatCalendarDate(PREVIEW_APPOINTMENT_DATE, { month: 'short' })}
                                  </div>
                                  <div className="text-base font-semibold leading-none">
                                    {formatCalendarDate(PREVIEW_APPOINTMENT_DATE, { day: 'numeric' })}
                                  </div>
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className={`text-[11px] font-medium ${heading} truncate`}>
                                    {t('clientPortal.dashboardPreview.basicSupport', { defaultValue: 'Basic support' })}
                                  </div>
                                  <div className={`text-[10px] ${subtext}`}>12:30 PM · 60m</div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Sign-in Page Preview */}
              {previewMode === 'signin' && (
                <div className={previewTheme === 'dark' ? 'dark' : ''}>
                  <SignInPagePreview
                    branding={{
                      logoUrl,
                      logoDarkUrl,
                      primaryColor: (advancedAppearanceEnabled && portalFollowsTheme ? themeTokens?.[previewTheme].primary : '') || primaryColor || '#8B5CF6',
                      secondaryColor: (advancedAppearanceEnabled && portalFollowsTheme ? themeTokens?.[previewTheme].secondary : '') || secondaryColor || '#6366F1',
                      clientName
                    }}
                  />
                </div>
              )}
            </div>

            {/* Save Button */}
            <div className="flex justify-end">
              <Button
                id="save-branding-settings"
                variant="default"
                onClick={handleSaveBranding}
                disabled={brandingLoading || brandingSaving}
              >
                {brandingSaving ? t('common:actions.saving') : t('clientPortal.branding.actions.saveBranding')}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};

export default ClientPortalSettings;
