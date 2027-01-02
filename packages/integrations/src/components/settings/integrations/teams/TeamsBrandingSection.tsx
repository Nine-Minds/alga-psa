'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import ColorPicker from '@alga-psa/ui/components/ColorPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ImageIcon, RotateCcw, Upload } from 'lucide-react';
import {
  getTeamsBrandingSettings,
  previewTeamsBrandingIcon,
  saveTeamsBrandingSettings,
  type TeamsBrandingSettingsResponse,
} from '../../../../actions';

type BrandingSettings = NonNullable<TeamsBrandingSettingsResponse['settings']>;
type BrandingValues = BrandingSettings['tenantBranding'];
type FieldErrors = NonNullable<TeamsBrandingSettingsResponse['fieldErrors']>;
type IconOrigin = BrandingValues['iconOrigin'];

interface IconChoice {
  /** What the save does: `keep` leaves the stored Teams icon alone. */
  source: 'keep' | IconOrigin;
  origin: IconOrigin;
  preview: string | null;
  outline: string | null;
  outlineFallback: boolean;
  file: File | null;
}

interface BrandingForm {
  enabled: boolean;
  appName: string;
  accentColor: string;
  icon: IconChoice;
}

// Both limits are enforced by the server; here they only save a round trip.
const APP_NAME_MAX_LENGTH = 30;
const ICON_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_ACCENT_COLOR = '#0F766E';
const ALGA_ICON_URL = '/images/avatar-purple-big.png';

const ALGA_ICON: IconChoice = { source: 'default', origin: 'default', preview: null, outline: null, outlineFallback: false, file: null };

function iconFrom(values: BrandingValues, source: IconChoice['source']): IconChoice {
  return {
    source,
    origin: values.iconOrigin,
    preview: values.iconPreview,
    outline: values.outlinePreview,
    outlineFallback: values.outlineFallback,
    file: null,
  };
}

/** The saved values, or the tenant branding when nothing was ever saved. */
function formFrom(settings: BrandingSettings, enabled = settings.enabled): BrandingForm {
  const values = settings.saved ?? settings.tenantBranding;
  return {
    enabled,
    appName: values.appName,
    accentColor: values.accentColor,
    icon: iconFrom(values, settings.saved ? 'keep' : values.iconOrigin),
  };
}

export function TeamsBrandingSection({
  configured,
  onRevisionChange,
}: {
  /** Whether Teams has a saved setup; the branding is stored with it. */
  configured: boolean;
  onRevisionChange: (revision: number) => void;
}) {
  const { t } = useTranslation('msp/integrations');
  const [settings, setSettings] = React.useState<BrandingSettings | null>(null);
  const [form, setForm] = React.useState<BrandingForm | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<FieldErrors>({});
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);
  const [busy, setBusy] = React.useState<'save' | 'reset' | 'icon' | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const loadFailed = t('integrations.teams.settings.branding.errors.load', { defaultValue: 'Failed to load Teams branding' });
  const saveFailed = t('integrations.teams.settings.branding.errors.save', { defaultValue: 'Failed to save Teams branding' });

  const applySettings = React.useCallback((next: BrandingSettings) => {
    setSettings(next);
    onRevisionChange(next.revision);
  }, [onRevisionChange]);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await getTeamsBrandingSettings();
        if (cancelled) return;
        if (!result.success || !result.settings) throw new Error(result.error);
        applySettings(result.settings);
        setForm(formFrom(result.settings));
        setError(null);
      } catch {
        if (!cancelled) setError(loadFailed);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applySettings, configured, loadFailed]);

  const change = (patch: Partial<BrandingForm>) => {
    setForm((current) => (current ? { ...current, ...patch } : current));
    setSaved(false);
  };

  const iconErrorMessage = (reason: FieldErrors['icon']) => {
    if (reason === 'too_large') {
      return t('integrations.teams.settings.branding.errors.iconTooLarge', { defaultValue: 'The image is too large. Use one of up to 5 MB.' });
    }
    if (reason === 'missing') {
      return t('integrations.teams.settings.branding.errors.iconMissing', { defaultValue: 'Your tenant branding has no logo any more. Choose another icon.' });
    }
    return t('integrations.teams.settings.branding.errors.iconUnsupported', { defaultValue: 'This file cannot be used. Choose a PNG, JPEG, GIF, WebP or SVG image.' });
  };

  const handleReset = async () => {
    setBusy('reset');
    setError(null);
    try {
      // Read again: the tenant branding may have changed since the page was opened.
      const result = await getTeamsBrandingSettings();
      if (!result.success || !result.settings) throw new Error(result.error);
      const { tenantBranding } = result.settings;
      applySettings(result.settings);
      setFieldErrors({});
      change({
        appName: tenantBranding.appName,
        accentColor: tenantBranding.accentColor,
        icon: iconFrom(tenantBranding, tenantBranding.iconOrigin),
      });
    } catch {
      setError(loadFailed);
    } finally {
      setBusy(null);
    }
  };

  const handleIconOrigin = (origin: IconOrigin) => {
    if (!settings) return;
    setFieldErrors((current) => ({ ...current, icon: undefined }));
    const { saved: savedValues, tenantBranding } = settings;

    if (origin === 'default') {
      change({ icon: ALGA_ICON });
    } else if (origin === 'tenant_logo' && tenantBranding.iconOrigin === 'tenant_logo') {
      change({ icon: iconFrom(tenantBranding, 'tenant_logo') });
    } else if (savedValues?.iconOrigin === origin) {
      change({ icon: iconFrom(savedValues, 'keep') });
    } else {
      change({ icon: { ...ALGA_ICON, source: 'upload', origin: 'upload' } });
    }
  };

  const handleIconFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > ICON_MAX_BYTES) {
      setFieldErrors((current) => ({ ...current, icon: 'too_large' }));
      return;
    }

    setBusy('icon');
    setFieldErrors((current) => ({ ...current, icon: undefined }));
    setError(null);
    try {
      const formData = new FormData();
      formData.set('icon', file);
      const result = await previewTeamsBrandingIcon(formData);
      if (result.success && result.iconPreview) {
        change({
          icon: {
            source: 'upload',
            origin: 'upload',
            preview: result.iconPreview,
            outline: result.outlinePreview ?? null,
            outlineFallback: result.outlineFallback === true,
            file,
          },
        });
      } else if (result.iconError) {
        setFieldErrors((current) => ({ ...current, icon: result.iconError }));
      } else {
        throw new Error(result.error);
      }
    } catch {
      setError(t('integrations.teams.settings.branding.errors.icon', { defaultValue: 'Failed to read the image' }));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    if (!form) return;
    setBusy('save');
    setError(null);
    setSaved(false);

    try {
      const formData = new FormData();
      formData.set('enabled', String(form.enabled));
      if (form.enabled) {
        formData.set('appName', form.appName);
        formData.set('accentColor', form.accentColor);
        formData.set('iconSource', form.icon.source);
        if (form.icon.source === 'upload' && form.icon.file) formData.set('icon', form.icon.file);
      }

      const result = await saveTeamsBrandingSettings(formData);
      if (result.fieldErrors) {
        setFieldErrors(result.fieldErrors);
        return;
      }
      if (!result.success || !result.settings) throw new Error(result.error);
      applySettings(result.settings);
      setForm(formFrom(result.settings));
      setFieldErrors({});
      setSaved(true);
    } catch {
      setError(saveFailed);
    } finally {
      setBusy(null);
    }
  };

  const renderFields = (current: BrandingForm, loaded: BrandingSettings) => {
    const nameLength = current.appName.trim().length;
    const nameError = nameLength > APP_NAME_MAX_LENGTH || fieldErrors.appName === 'too_long'
      ? t('integrations.teams.settings.branding.errors.nameTooLong', {
          defaultValue: 'Teams allows up to {{max}} characters. Shorten the name.',
          max: APP_NAME_MAX_LENGTH,
        })
      : nameLength === 0
        ? t('integrations.teams.settings.branding.errors.nameRequired', { defaultValue: 'Enter a name.' })
        : undefined;
    const hasTenantLogo = loaded.tenantBranding.iconOrigin === 'tenant_logo' || loaded.saved?.iconOrigin === 'tenant_logo';
    const iconOptions = [
      ...(hasTenantLogo
        ? [{ value: 'tenant_logo', label: t('integrations.teams.settings.branding.icon.tenantLogo', { defaultValue: 'Tenant logo' }) }]
        : []),
      { value: 'upload', label: t('integrations.teams.settings.branding.icon.upload', { defaultValue: 'Uploaded image' }) },
      { value: 'default', label: t('integrations.teams.settings.branding.icon.default', { defaultValue: 'AlgaPSA icon' }) },
    ];
    const iconSrc = current.icon.origin === 'default' ? ALGA_ICON_URL : current.icon.preview;
    // The AlgaPSA package makes its small icon from the same image.
    const outlineSrc = current.icon.origin === 'default' ? ALGA_ICON_URL : current.icon.outline;

    return (
      <>
        <SettingsField
          label={t('integrations.teams.settings.branding.name.label', { defaultValue: 'App name' })}
          htmlFor="teams-branding-app-name"
          helpId="teams-branding-app-name-help"
          help={t('integrations.teams.settings.branding.name.help', {
            defaultValue: '{{used}} of {{max}} characters. Used for the app, its tab and the texts of the bot.',
            used: nameLength,
            max: APP_NAME_MAX_LENGTH,
          })}
        >
          <Input
            id="teams-branding-app-name"
            value={current.appName}
            onChange={(event) => {
              setFieldErrors((errors) => ({ ...errors, appName: undefined }));
              change({ appName: event.target.value });
            }}
            error={nameError}
            aria-describedby="teams-branding-app-name-help"
            containerClassName="mb-0"
          />
        </SettingsField>

        <SettingsField
          label={t('integrations.teams.settings.branding.color.label', { defaultValue: 'Accent color' })}
          help={t('integrations.teams.settings.branding.color.help', { defaultValue: 'Teams can show it behind the icon.' })}
        >
          <ColorPicker
            currentBackgroundColor={current.accentColor}
            onSave={(color) => {
              setFieldErrors((errors) => ({ ...errors, accentColor: undefined }));
              change({ accentColor: color?.toUpperCase() ?? DEFAULT_ACCENT_COLOR });
            }}
            trigger={
              <Button id="teams-branding-accent-color" variant="outline">
                <span className="h-5 w-5 rounded border border-border" style={{ backgroundColor: current.accentColor }} />
                {current.accentColor}
              </Button>
            }
            showTextColor={false}
            previewType="circle"
            colorMode="solid"
          />
          {fieldErrors.accentColor ? (
            <Alert variant="destructive" className="mt-help">
              <AlertDescription>
                {t('integrations.teams.settings.branding.errors.color', { defaultValue: 'Enter a color as #RRGGBB.' })}
              </AlertDescription>
            </Alert>
          ) : null}
        </SettingsField>

        <SettingsField
          label={t('integrations.teams.settings.branding.icon.label', { defaultValue: 'Icon' })}
          htmlFor="teams-branding-icon-source"
          help={t('integrations.teams.settings.branding.icon.help', {
            defaultValue: 'A square image of at least 192 x 192 pixels looks best. PNG, JPEG, GIF, WebP or SVG, up to 5 MB.',
          })}
        >
          <SettingsRow>
            <CustomSelect
              id="teams-branding-icon-source"
              options={iconOptions}
              value={current.icon.origin}
              onValueChange={(value) => handleIconOrigin(value as IconOrigin)}
              disabled={busy !== null}
            />
            {current.icon.origin === 'upload' ? (
              <>
                <input
                  ref={fileInputRef}
                  id="teams-branding-icon-file"
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
                  className="hidden"
                  aria-label={t('integrations.teams.settings.branding.icon.choose', { defaultValue: 'Choose image' })}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    // Lets the same file be chosen again after an error.
                    event.target.value = '';
                    void handleIconFile(file);
                  }}
                />
                <Button
                  id="teams-branding-icon-upload"
                  variant="outline"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy !== null}
                >
                  <Upload className="h-4 w-4" />
                  {t('integrations.teams.settings.branding.icon.choose', { defaultValue: 'Choose image' })}
                </Button>
              </>
            ) : null}
          </SettingsRow>
          {fieldErrors.icon ? (
            <Alert id="teams-branding-icon-error" variant="destructive" className="mt-help">
              <AlertDescription>{iconErrorMessage(fieldErrors.icon)}</AlertDescription>
            </Alert>
          ) : null}
        </SettingsField>

        {loaded.iconUnavailable && current.icon.source === 'keep' ? (
          <Alert id="teams-branding-icon-unavailable" variant="warning">
            <AlertDescription>
              {t('integrations.teams.settings.branding.icon.unavailable', {
                defaultValue: 'The saved icon cannot be read, so the package uses the AlgaPSA icon. Choose the icon again.',
              })}
            </AlertDescription>
          </Alert>
        ) : null}

        {current.icon.outlineFallback ? (
          <Alert id="teams-branding-outline-notice" variant="info">
            <AlertDescription>
              {t('integrations.teams.settings.branding.icon.outlineFallback', {
                defaultValue: 'Teams also needs a small white icon on a transparent background. It cannot be made from this image, so a plain speech bubble is used there. A logo with a transparent background avoids this.',
              })}
            </AlertDescription>
          </Alert>
        ) : null}

        <SettingsField label={t('integrations.teams.settings.branding.preview.label', { defaultValue: 'Preview' })}>
          <div id="teams-branding-preview" className="flex w-fit max-w-full items-center gap-toolbar rounded-md border border-border p-inset">
            <span
              data-testid="teams-branding-preview-color"
              className="w-1 self-stretch rounded"
              style={{ backgroundColor: current.accentColor }}
            />
            {iconSrc ? (
              <img
                src={iconSrc}
                alt={t('integrations.teams.settings.branding.preview.icon', { defaultValue: 'App icon' })}
                className="h-control-lg w-control-lg shrink-0 object-contain"
              />
            ) : (
              <span className="flex h-control-lg w-control-lg shrink-0 items-center justify-center rounded border border-dashed border-border text-muted-foreground">
                <ImageIcon className="h-5 w-5" />
              </span>
            )}
            {outlineSrc ? (
              // White on transparent, so it needs a dark ground in either theme.
              <span className="flex h-control-lg w-control-lg shrink-0 items-center justify-center rounded bg-black">
                <img
                  src={outlineSrc}
                  alt={t('integrations.teams.settings.branding.preview.outline', { defaultValue: 'Small app icon' })}
                  className="h-control w-control object-contain"
                />
              </span>
            ) : null}
            <span className="min-w-0 break-words font-medium">{current.appName.trim()}</span>
          </div>
        </SettingsField>

        <Button id="teams-branding-reset" variant="outline" onClick={() => void handleReset()} disabled={busy !== null}>
          <RotateCcw className="h-4 w-4" />
          {t('integrations.teams.settings.branding.reset', { defaultValue: 'Reset to tenant branding' })}
        </Button>
      </>
    );
  };

  const nameLength = form?.appName.trim().length ?? 0;
  const valid = !form?.enabled || (
    nameLength > 0
    && nameLength <= APP_NAME_MAX_LENGTH
    && !(form.icon.source === 'upload' && !form.icon.file)
  );
  const initial = settings ? formFrom(settings) : null;
  const dirty = Boolean(form && initial) && (
    form!.enabled !== initial!.enabled
    || (form!.enabled && (
      form!.appName !== initial!.appName
      || form!.accentColor !== initial!.accentColor
      || form!.icon.source !== 'keep'
    ))
  );

  return (
    <SettingsSection
      id="teams-branding"
      title={t('integrations.teams.settings.branding.title', { defaultValue: 'App branding' })}
      description={t('integrations.teams.settings.branding.description', {
        defaultValue: 'Show the Teams app under your own name, icon and color. The publisher and the privacy and terms links stay AlgaPSA.',
      })}
    >
      {error ? (
        <Alert id="teams-branding-error" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {settings && form ? (
        <>
          <SettingsSwitchField
            id="teams-branding-enabled"
            checked={form.enabled}
            onCheckedChange={(enabled) => {
              setFieldErrors({});
              setForm(formFrom(settings, enabled));
              setSaved(false);
            }}
            disabled={!settings.configured || busy !== null}
            label={t('integrations.teams.settings.branding.enabled.label', { defaultValue: 'Use my branding' })}
            help={settings.configured
              ? t('integrations.teams.settings.branding.enabled.help', { defaultValue: 'When this is off, Teams shows AlgaPSA. Your values are kept.' })
              : t('integrations.teams.settings.branding.enabled.notConfigured', { defaultValue: 'Save the Teams setup above first.' })}
          />

          {form.enabled ? renderFields(form, settings) : null}

          {saved ? (
            <Alert id="teams-branding-saved" variant="success">
              <AlertDescription>
                {t('integrations.teams.settings.branding.saved', { defaultValue: 'Teams branding saved.' })}
              </AlertDescription>
            </Alert>
          ) : null}

          <SettingsRow>
            <Button
              id="teams-branding-save"
              onClick={() => void handleSave()}
              disabled={busy !== null || !settings.configured || !dirty || !valid}
            >
              {busy === 'save'
                ? t('common:actions.saving')
                : t('integrations.teams.settings.branding.save', { defaultValue: 'Save branding' })}
            </Button>
          </SettingsRow>
        </>
      ) : null}
    </SettingsSection>
  );
}
