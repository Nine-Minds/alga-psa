'use client';

/* global process */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { UpgradePrompt } from '@alga-psa/ui/components/UpgradePrompt';
import EntityImageUpload from '@alga-psa/ui/components/EntityImageUpload';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import { Palette, Sparkles } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { EntityLogoVariant } from '@alga-psa/types';
import {
  getTenantThemeAction,
  updateTenantThemeAction,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions';
import { getTenantBrandingAction } from '@alga-psa/tenancy/actions/tenant-actions/tenantBrandingActions';
import {
  getDashboardWelcomeSettingsAction,
  setDashboardWelcomeUseCompanyNameAction,
} from '@alga-psa/tenancy/actions/tenant-settings-actions/dashboardWelcomeActions';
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
import {
  DEFAULT_THEME_PAIR_ID,
  THEME_PAIRS,
  getThemePairMeta,
  type ThemePairId,
} from '@alga-psa/tenancy/lib/themePairs';
import {
  customThemePresetFor,
  generateCustomThemeStyles,
  type CustomThemeMode,
  type CustomThemeTokenKey,
  type CustomThemeTokens,
} from '@alga-psa/tenancy/lib/customTheme';
import ThemePairPreview from './ThemePairPreview';
import CustomThemeEditor from './CustomThemeEditor';

type CustomThemePair = { light: CustomThemeTokens; dark: CustomThemeTokens };

/** ICO is not covered by `image/*` in every browser's file picker. */
const FAVICON_ACCEPT = 'image/png,image/svg+xml,image/x-icon,image/vnd.microsoft.icon,.ico';

/** Everything the Save button persists — kept together so "dirty" is one compare. */
interface ThemeDraft {
  pairId: ThemePairId;
  customTheme: CustomThemePair;
  mspWhiteLabel: boolean;
}

/** Live preview style element, appended after the server-rendered theme styles. */
const PREVIEW_STYLE_ID = 'preview-tenant-theme-styles';

const AppearanceSettings = () => {
  const { t } = useTranslation('msp/settings');
  const router = useRouter();
  const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // `saved` is what the rest of the organization sees; `draft` is what this tab
  // is previewing. Nothing reaches the tenant until Save.
  const [saved, setSaved] = useState<ThemeDraft>(() => ({
    pairId: DEFAULT_THEME_PAIR_ID,
    customTheme: customThemePresetFor(DEFAULT_THEME_PAIR_ID),
    mspWhiteLabel: false,
  }));
  const [draft, setDraft] = useState<ThemeDraft>(() => ({
    pairId: DEFAULT_THEME_PAIR_ID,
    customTheme: customThemePresetFor(DEFAULT_THEME_PAIR_ID),
    mspWhiteLabel: false,
  }));
  // Which predefined pair the editor colors were seeded from, or null while the
  // tenant's own saved palette is on screen.
  const [customSeedPairId, setCustomSeedPairId] = useState<ThemePairId | null>(DEFAULT_THEME_PAIR_ID);
  const [savedCustomTheme, setSavedCustomTheme] = useState<CustomThemePair | null>(null);
  const [customMode, setCustomMode] = useState<CustomThemeMode>('light');
  const [tenantId, setTenantId] = useState('');
  const [clientName, setClientName] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [logoDarkUrl, setLogoDarkUrl] = useState('');
  const [logoWideUrl, setLogoWideUrl] = useState('');
  const [logoWideDarkUrl, setLogoWideDarkUrl] = useState('');
  const [faviconUrl, setFaviconUrl] = useState('');
  // File names and crop sources behind each slot; branding only holds the URLs.
  const [logoInfo, setLogoInfo] = useState<TenantLogoInfo | null>(null);
  // The dashboard welcome opt-in is not part of the theme draft: it is a single
  // flag, shared with Settings → General, and it saves the moment it is flipped.
  const [welcomeUsesCompanyName, setWelcomeUsesCompanyName] = useState(false);
  const [welcomeCompanyName, setWelcomeCompanyName] = useState<string | null>(null);
  const [welcomeSaving, setWelcomeSaving] = useState(false);

  const isDirty = useMemo(() => {
    if (draft.pairId !== saved.pairId) return true;
    if (draft.mspWhiteLabel !== saved.mspWhiteLabel) return true;
    // Colors only count while the custom pair is the one selected — a stale edit
    // on a predefined pair is never persisted.
    return draft.pairId === 'custom'
      && JSON.stringify(draft.customTheme) !== JSON.stringify(saved.customTheme);
  }, [draft, saved]);

  useRegisterUnsavedChanges('appearance-theme', isDirty);

  // The names are a convenience next to the previews, so a failure here is
  // logged and the slots simply stay nameless.
  const refreshLogoInfo = useCallback(async () => {
    try {
      setLogoInfo(await getTenantLogoInfoAction());
    } catch (error) {
      console.error('Failed to load tenant logo details', error);
    }
  }, []);

  useEffect(() => {
    const load = async () => {
      try {
        const [theme, branding, user, welcome] = await Promise.all([
          getTenantThemeAction(),
          getTenantBrandingAction(),
          getCurrentUser(),
          getDashboardWelcomeSettingsAction().catch(() => null),
          refreshLogoInfo(),
        ]);
        const persisted = theme.customTheme
          ? { light: theme.customTheme.light, dark: theme.customTheme.dark }
          : null;
        setSavedCustomTheme(persisted);

        let colors: CustomThemePair;
        if (theme.pairId === 'custom' && persisted) {
          // The custom palette is what the tenant is running, so edit that.
          colors = persisted;
          setCustomSeedPairId(null);
        } else {
          // Running a predefined pair: open on that pair's colors, so tweaking a
          // couple of them still yields a coherent theme. A palette saved during
          // an earlier visit must not shadow the pair on screen — it stays one
          // button away instead.
          const seed = theme.pairId === 'custom' ? DEFAULT_THEME_PAIR_ID : theme.pairId;
          colors = customThemePresetFor(seed);
          setCustomSeedPairId(seed);
        }

        const loaded: ThemeDraft = {
          pairId: theme.pairId,
          customTheme: colors,
          mspWhiteLabel: !!theme.mspWhiteLabel,
        };
        setSaved(loaded);
        setDraft(loaded);
        setLogoUrl(branding?.logoUrl || '');
        setLogoDarkUrl(branding?.logoDarkUrl || '');
        setLogoWideUrl(branding?.logoWideUrl || '');
        setLogoWideDarkUrl(branding?.logoWideDarkUrl || '');
        setFaviconUrl(branding?.faviconUrl || '');
        setClientName(branding?.clientName || '');
        setTenantId(user?.tenant || '');
        setWelcomeUsesCompanyName(welcome?.useCompanyName === true);
        setWelcomeCompanyName(welcome?.companyName ?? null);
      } catch (error) {
        handleError(error, t('appearance.messages.loadFailed', { defaultValue: 'Failed to load appearance settings' }));
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  // Paint the draft on the whole app while the tab is open. The pair attribute
  // is server-rendered, so this only has to keep it in step; custom colors need
  // their CSS too, appended after the server-rendered block so it wins.
  useEffect(() => {
    if (loading) return;
    document.documentElement.setAttribute('data-theme-pair', draft.pairId);

    const existing = document.getElementById(PREVIEW_STYLE_ID);
    if (draft.pairId !== 'custom') {
      existing?.remove();
      return;
    }
    const style = existing ?? document.createElement('style');
    style.id = PREVIEW_STYLE_ID;
    style.textContent = generateCustomThemeStyles(draft.customTheme);
    if (!existing) document.head.appendChild(style);
  }, [draft, loading]);

  // Leaving the tab drops the preview: the shell goes back to what is saved,
  // without waiting for a full page load to re-render the attribute.
  const savedPairRef = React.useRef(saved.pairId);
  savedPairRef.current = saved.pairId;
  useEffect(() => () => {
    document.getElementById(PREVIEW_STYLE_ID)?.remove();
    document.documentElement.setAttribute('data-theme-pair', savedPairRef.current);
  }, []);

  const handleTokenChange = useCallback((mode: CustomThemeMode, key: CustomThemeTokenKey, value: string) => {
    setDraft((current) => ({
      ...current,
      // Touching a color is the request to preview it, so the custom pair takes
      // over the shell right away.
      pairId: 'custom',
      customTheme: { ...current.customTheme, [mode]: { ...current.customTheme[mode], [key]: value } },
    }));
  }, []);

  const pairLabel = (id: ThemePairId) => {
    if (id === 'custom') {
      return t('appearance.pairs.custom.label', { defaultValue: 'Custom' });
    }
    const meta = getThemePairMeta(id);
    return meta ? t(meta.labelKey, { defaultValue: meta.label }) : id;
  };

  const seedFrom = (seed: ThemePairId) => {
    setDraft((current) => ({ ...current, pairId: 'custom', customTheme: customThemePresetFor(seed) }));
    setCustomSeedPairId(seed);
  };

  const selectPair = (id: ThemePairId) => {
    // While the editor is still on seeded colors, following the previewed pair
    // keeps the mock and the app showing the same palette.
    const reseed = id !== 'custom' && customSeedPairId !== null;
    setDraft((current) => ({
      ...current,
      pairId: id,
      customTheme: reseed ? customThemePresetFor(id) : current.customTheme,
    }));
    if (reseed) setCustomSeedPairId(id);
  };

  const save = async () => {
    setSaving(true);
    try {
      await updateTenantThemeAction({
        // Only a custom selection sends colors. Switching to a predefined pair
        // leaves the saved palette to the action's carry-forward, so an unsaved,
        // contrast-failing edit can never block a pair change.
        pairId: draft.pairId,
        ...(draft.pairId === 'custom' ? { customTheme: draft.customTheme } : {}),
        mspWhiteLabel: draft.mspWhiteLabel,
      });
      setSaved(draft);
      if (draft.pairId === 'custom') {
        setSavedCustomTheme(draft.customTheme);
        setCustomSeedPairId(null);
      }
      // The shell reads branding on the server, so refresh it instead of making
      // the admin reload to see the change.
      router.refresh();
      toast.success(t('appearance.messages.saved', { defaultValue: 'Appearance updated' }));
    } catch (error) {
      handleError(error, t('appearance.messages.saveFailed', { defaultValue: 'Failed to save appearance settings' }));
    } finally {
      setSaving(false);
    }
  };

  const toggleWelcomeCompanyName = async (checked: boolean) => {
    const previous = welcomeUsesCompanyName;
    setWelcomeSaving(true);
    setWelcomeUsesCompanyName(checked);
    try {
      const result = await setDashboardWelcomeUseCompanyNameAction(checked);
      if (isActionPermissionError(result)) {
        setWelcomeUsesCompanyName(previous);
        handleError(result, t('dashboardWelcome.messages.saveFailed', {
          defaultValue: 'Failed to update the dashboard welcome',
        }));
        return;
      }
      // The banner is rendered on the server, so refresh rather than making the
      // admin reload to see the new title.
      router.refresh();
      toast.success(t('dashboardWelcome.messages.saved', { defaultValue: 'Dashboard welcome updated' }));
    } catch (error) {
      setWelcomeUsesCompanyName(previous);
      handleError(error, t('dashboardWelcome.messages.saveFailed', {
        defaultValue: 'Failed to update the dashboard welcome',
      }));
    } finally {
      setWelcomeSaving(false);
    }
  };

  const discard = () => {
    setDraft(saved);
    setCustomSeedPairId(saved.pairId === 'custom' ? null : saved.pairId);
    toast.success(t('appearance.messages.discarded', { defaultValue: 'Preview discarded' }));
  };

  const handleLogoUpload = (variant: EntityLogoVariant) =>
    async (entityId: string, formData: FormData) => {
      const result = await uploadTenantLogo(entityId, formData, variant);
      // The sidebar mark is resolved server-side; refresh so the new logo lands
      // in the rail right away rather than on the next full page load.
      if (result?.success) {
        await refreshLogoInfo();
        router.refresh();
      }
      return result;
    };
  const handleLogoDelete = (variant: EntityLogoVariant) =>
    async (entityId: string) => {
      const result = await deleteTenantLogo(entityId, variant);
      if (result?.success) {
        await refreshLogoInfo();
        router.refresh();
      }
      return result;
    };
  // Re-cuts a square mark from the image it came from: the square upload when
  // there was one, otherwise the matching wide logo.
  const handleLogoRecrop = (variant: EntityLogoVariant) =>
    async (entityId: string, crop: LogoCropRect) => {
      const result = await recropTenantLogo(entityId, variant, crop);
      if (result?.success) {
        await refreshLogoInfo();
        router.refresh();
      }
      return result;
    };
  const handleLogoLink = (variant: EntityLogoVariant) =>
    async ({ entityId, documentId }: { entityId: string; documentId: string }) => {
      const result = await linkDocumentAsTenantLogo(entityId, documentId, variant);
      if (result?.success) {
        await refreshLogoInfo();
        router.refresh();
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
        id={`tenant-logo-${variant}-document-selector`}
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
    ? t('appearance.whiteLabel.cropHelp', {
        defaultValue:
          'Drag and zoom to choose the part shown in the collapsed side menu and every circular frame. Your wide logo is not changed.',
      })
    : t('appearance.whiteLabel.cropHelpFromSquare', {
        defaultValue:
          'Drag and zoom to choose the part shown in the collapsed side menu and every circular frame. Only the mark is changed, so you can adjust it again later.',
      }));

  const squareWarning = t('appearance.whiteLabel.warnings.expectSquare', {
    defaultValue:
      'That image is much wider than it is tall. The square mark slot is used in square spaces — the wide logo slot is probably the one you want.',
  });
  const wideWarning = t('appearance.whiteLabel.warnings.expectWide', {
    defaultValue:
      'That image is nearly square. The wide slot expects a landscape logo — the square mark slot is probably the one you want.',
  });

  const customSwatch = (mode: CustomThemeMode) => ({
    background: draft.customTheme[mode].background,
    card: draft.customTheme[mode].card,
    text: draft.customTheme[mode].textPrimary,
    primary: draft.customTheme[mode].primary,
    sidebar: draft.customTheme[mode].sidebarBg,
  });

  // The route shell and the settings nav already keep Community away from this
  // tab; this is the same boundary the tab body itself draws, so a stray mount
  // never offers a theme the server will refuse to save.
  if (!isEEAvailable) {
    return (
      <UpgradePrompt
        featureName={t('appearance.title', { defaultValue: 'Theme' })}
        pitch={t('appearance.upgrade.pitch', {
          defaultValue:
            'Organization-wide theme pairs, a custom palette editor and MSP white-labeling are part of Enterprise Edition.',
        })}
        ctaId="appearance-upgrade-link"
      />
    );
  }

  return (
    <div className="space-y-6">
      {isDirty && (
        <div
          className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 rounded-md border border-[rgb(var(--color-primary-300))] bg-[rgb(var(--color-primary-50))] px-4 py-3"
          data-automation-id="appearance-unsaved-bar"
        >
          <p className="text-sm text-[rgb(var(--color-text-700))]">
            {t('appearance.unsaved.notice', {
              defaultValue:
                'You are previewing an unsaved theme. Everyone else keeps the saved one until you apply this.',
            })}
          </p>
          <div className="flex gap-2">
            <Button
              id="discard-appearance"
              type="button"
              variant="outline"
              disabled={saving}
              onClick={discard}
            >
              {t('appearance.unsaved.discard', { defaultValue: 'Discard' })}
            </Button>
            <Button id="save-appearance" type="button" disabled={saving} onClick={save}>
              {t('appearance.unsaved.save', { defaultValue: 'Apply to everyone' })}
            </Button>
          </div>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>
            <span className="flex items-center gap-2">
              <Palette className="h-5 w-5" />
              {t('appearance.title', { defaultValue: 'Theme' })}
            </span>
          </CardTitle>
          <CardDescription>
            {t('appearance.description', {
              defaultValue:
                'Pick the light/dark pair everyone in this organization sees, in both the MSP app and the client portal. Each person still chooses light, dark or system for themselves.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {THEME_PAIRS.map((pair) => {
              const selected = draft.pairId === pair.id;
              return (
                <button
                  key={pair.id}
                  id={`theme-pair-${pair.id}`}
                  type="button"
                  disabled={loading || saving}
                  onClick={() => selectPair(pair.id)}
                  data-automation-id={`theme-pair-${pair.id}`}
                  aria-pressed={selected}
                  className={`rounded-lg border-2 p-3 text-left transition-colors ${
                    selected
                      ? 'border-[rgb(var(--color-primary-500))]'
                      : 'border-[rgb(var(--color-border-200))] hover:border-[rgb(var(--color-border-400))]'
                  }`}
                >
                  <div className="grid grid-cols-2 gap-2">
                    <ThemePairPreview swatch={pair.light} label={t('appearance.pairs.lightPreview', { defaultValue: '{{pair}} light', pair: t(pair.labelKey, { defaultValue: pair.label }) })} />
                    <ThemePairPreview swatch={pair.dark} label={t('appearance.pairs.darkPreview', { defaultValue: '{{pair}} dark', pair: t(pair.labelKey, { defaultValue: pair.label }) })} />
                  </div>
                  <div className="mt-2 text-sm font-medium">{t(pair.labelKey, { defaultValue: pair.label })}</div>
                  <p className="text-xs text-[rgb(var(--color-text-500))]">
                    {t(pair.descriptionKey, { defaultValue: pair.description })}
                  </p>
                </button>
              );
            })}

            {isEEAvailable && (
              <button
                id="theme-pair-custom"
                type="button"
                disabled={loading || saving}
                onClick={() => selectPair('custom')}
                data-automation-id="theme-pair-custom"
                aria-pressed={draft.pairId === 'custom'}
                className={`rounded-lg border-2 p-3 text-left transition-colors ${
                  draft.pairId === 'custom'
                    ? 'border-[rgb(var(--color-primary-500))]'
                    : 'border-[rgb(var(--color-border-200))] hover:border-[rgb(var(--color-border-400))]'
                }`}
              >
                <div className="grid grid-cols-2 gap-2">
                  <ThemePairPreview swatch={customSwatch('light')} label={t('appearance.pairs.lightPreview', { defaultValue: '{{pair}} light', pair: t('appearance.pairs.custom.label', { defaultValue: 'Custom' }) })} />
                  <ThemePairPreview swatch={customSwatch('dark')} label={t('appearance.pairs.darkPreview', { defaultValue: '{{pair}} dark', pair: t('appearance.pairs.custom.label', { defaultValue: 'Custom' }) })} />
                </div>
                <div className="mt-2 text-sm font-medium">
                  {t('appearance.pairs.custom.label', { defaultValue: 'Custom' })}
                </div>
                <p className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('appearance.pairs.custom.description', {
                    defaultValue: 'Your own colors, edited below.',
                  })}
                </p>
              </button>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('dashboardWelcome.label', { defaultValue: 'Use your company name in the dashboard welcome' })}</CardTitle>
          <CardDescription>
            {welcomeCompanyName
              ? t('dashboardWelcome.help', {
                  defaultValue:
                    'Off by default: the MSP dashboard reads "Welcome to your MSP command center". Turn this on and it names the client marked as your company instead. This switch saves on its own, right away.',
                })
              : t('dashboardWelcome.noCompany', {
                  defaultValue:
                    'No client is marked as your company yet. Pick one under Settings → General and its name can appear here.',
                })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between gap-4">
            <p className="text-sm">
              {t('dashboardWelcome.previewLabel', { defaultValue: 'Your team sees:' })}{' '}
              <span className="font-medium">
                {welcomeUsesCompanyName && welcomeCompanyName
                  ? t('dashboardWelcome.preview', {
                      defaultValue: 'Welcome to the {{companyName}} command center',
                      companyName: welcomeCompanyName,
                    })
                  : t('dashboardWelcome.previewDefault', {
                      defaultValue: 'Welcome to your MSP command center',
                    })}
              </span>
            </p>
            <Switch
              id="dashboard-welcome-company-name-toggle"
              checked={welcomeUsesCompanyName}
              disabled={loading || welcomeSaving || !welcomeCompanyName}
              onCheckedChange={toggleWelcomeCompanyName}
              aria-label={t('dashboardWelcome.label', {
                defaultValue: 'Use your company name in the dashboard welcome',
              })}
            />
          </div>
        </CardContent>
      </Card>

      {isEEAvailable && (
        <Card>
          <CardHeader>
            <CardTitle>
              <span className="flex items-center gap-2">
                <Sparkles className="h-5 w-5" />
                {t('appearance.custom.title', { defaultValue: 'Custom theme' })}
              </span>
            </CardTitle>
            <CardDescription>
              {t('appearance.custom.description', {
                defaultValue:
                  'Build your own light and dark variants. The full color scales are derived from these core colors, and contrast is checked before the theme can be saved.',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CustomThemeEditor
              theme={draft.customTheme}
              mode={customMode}
              onModeChange={setCustomMode}
              onTokenChange={handleTokenChange}
              seededFrom={customSeedPairId ? pairLabel(customSeedPairId) : undefined}
              disabled={loading || saving}
            />
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                id="reset-custom-theme"
                type="button"
                variant="outline"
                disabled={loading || saving}
                onClick={() => {
                  const seed = saved.pairId === 'custom' ? DEFAULT_THEME_PAIR_ID : saved.pairId;
                  seedFrom(seed);
                  toast.success(
                    t('appearance.custom.actions.resetDone', {
                      defaultValue: 'Colors reset to the {{pair}} theme — save to apply',
                      pair: pairLabel(seed),
                    }),
                  );
                }}
              >
                {t('appearance.custom.actions.reset', {
                  defaultValue: 'Reset to {{pair}} colors',
                  pair: pairLabel(saved.pairId === 'custom' ? DEFAULT_THEME_PAIR_ID : saved.pairId),
                })}
              </Button>
              {savedCustomTheme && customSeedPairId && (
                <Button
                  id="use-saved-custom-theme"
                  type="button"
                  variant="outline"
                  disabled={loading || saving}
                  onClick={() => {
                    setDraft((current) => ({ ...current, pairId: 'custom', customTheme: savedCustomTheme }));
                    setCustomSeedPairId(null);
                    toast.success(
                      t('appearance.custom.actions.useSavedDone', {
                        defaultValue: 'Your saved colors are back — save to apply',
                      }),
                    );
                  }}
                >
                  {t('appearance.custom.actions.useSaved', { defaultValue: 'Use my saved colors' })}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {isEEAvailable && (
        <Card>
          <CardHeader>
            <CardTitle>{t('appearance.whiteLabel.title', { defaultValue: 'White-label the MSP app' })}</CardTitle>
            <CardDescription>
              {t('appearance.whiteLabel.description', {
                defaultValue:
                  'The logo slots are shared with the client portal, but they only affect the MSP app after MSP UI customization is enabled below.',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {tenantId && (
              <div className="mb-6">
                <p className="mb-4 text-sm text-[rgb(var(--color-text-500))]">
                  {t('appearance.whiteLabel.logoHelp', {
                    defaultValue:
                      'The square mark is used wherever the space is square — the collapsed side menu and circular frames. Drop a wide logo into a square slot and you pick which part becomes the mark; once a wide logo is uploaded you can also cut the mark straight from it. The optional wide logo replaces the mark and the name in the expanded side menu, so upload one that already contains your company name. The side menu follows its own background: dark-background variants on a dark menu, light ones on a light menu, falling back to whichever variant you uploaded.',
                  })}
                </p>
                <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                  <div>
                    <label className="mb-2 block text-sm font-medium">
                      {t('appearance.whiteLabel.fields.mark', { defaultValue: 'Square mark' })}
                    </label>
                    <EntityImageUpload
                      entityType="tenant"
                      entityId={tenantId}
                      entityName={clientName || 'AlgaPSA'}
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
                      onImageChange={(next) => setLogoUrl(next || '')}
                      previewShape="square"
                      aspectHint={{ expects: 'square', warning: squareWarning }}
                      size="lg"
                    />
                    <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
                      {t('appearance.whiteLabel.hints.mark', {
                        defaultValue: 'Used in the collapsed side menu and every circular frame. Square works best.',
                      })}
                    </p>
                  </div>
                  <div>
                    <label className="mb-2 block text-sm font-medium">
                      {t('appearance.whiteLabel.fields.markDark', {
                        defaultValue: 'Square mark for dark backgrounds',
                      })}
                    </label>
                    <EntityImageUpload
                      entityType="tenant"
                      entityId={tenantId}
                      entityName={clientName || 'AlgaPSA'}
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
                      onImageChange={(next) => setLogoDarkUrl(next || '')}
                      previewShape="square"
                      aspectHint={{ expects: 'square', warning: squareWarning }}
                      size="lg"
                    />
                    <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
                      {t('appearance.whiteLabel.hints.markDark', {
                        defaultValue: 'Optional. Falls back to the square mark.',
                      })}
                    </p>
                  </div>
                  <div>
                    <label className="mb-2 block text-sm font-medium">
                      {t('appearance.whiteLabel.fields.wide', { defaultValue: 'Wide logo (optional)' })}
                    </label>
                    <EntityImageUpload
                      entityType="tenant"
                      entityId={tenantId}
                      entityName={clientName || 'AlgaPSA'}
                      imageUrl={logoWideUrl}
                      imageFileName={logoInfo?.wide.fileName ?? null}
                      uploadAction={handleLogoUpload('wide')}
                      deleteAction={handleLogoDelete('wide')}
                      linkDocumentAsAvatar={handleLogoLink('wide')}
                      renderDocumentSelector={renderLogoDocumentSelector('wide')}
                      onImageChange={(next) => setLogoWideUrl(next || '')}
                      previewShape="rect"
                      aspectHint={{ expects: 'wide', warning: wideWarning }}
                      size="lg"
                    />
                    <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
                      {t('appearance.whiteLabel.hints.wide', {
                        defaultValue:
                          'Shown only in the expanded side menu, at 32px tall. Include your company name in the image.',
                      })}
                    </p>
                  </div>
                  <div>
                    <label className="mb-2 block text-sm font-medium">
                      {t('appearance.whiteLabel.fields.wideDark', {
                        defaultValue: 'Wide logo for dark backgrounds (optional)',
                      })}
                    </label>
                    <EntityImageUpload
                      entityType="tenant"
                      entityId={tenantId}
                      entityName={clientName || 'AlgaPSA'}
                      imageUrl={logoWideDarkUrl}
                      imageFileName={logoInfo?.['wide-dark'].fileName ?? null}
                      uploadAction={handleLogoUpload('wide-dark')}
                      deleteAction={handleLogoDelete('wide-dark')}
                      linkDocumentAsAvatar={handleLogoLink('wide-dark')}
                      renderDocumentSelector={renderLogoDocumentSelector('wide-dark')}
                      onImageChange={(next) => setLogoWideDarkUrl(next || '')}
                      previewShape="rect"
                      aspectHint={{ expects: 'wide', warning: wideWarning }}
                      size="lg"
                    />
                    <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
                      {t('appearance.whiteLabel.hints.wideDark', {
                        defaultValue:
                          'Optional. Used while the side menu background is dark, which is the case in every built-in theme.',
                      })}
                    </p>
                  </div>
                </div>

                <div className="mt-6 border-t border-[rgb(var(--color-border-200))] pt-4">
                  <label className="mb-2 block text-sm font-medium">
                    {t('appearance.whiteLabel.fields.favicon', { defaultValue: 'Browser icon (favicon)' })}
                  </label>
                  <EntityImageUpload
                    entityType="tenant"
                    entityId={tenantId}
                    entityName={clientName || 'AlgaPSA'}
                    imageUrl={faviconUrl}
                    imageFileName={logoInfo?.favicon.fileName ?? null}
                    uploadAction={handleLogoUpload('favicon')}
                    deleteAction={handleLogoDelete('favicon')}
                    linkDocumentAsAvatar={handleLogoLink('favicon')}
                    renderDocumentSelector={renderLogoDocumentSelector('favicon')}
                    onImageChange={(next) => setFaviconUrl(next || '')}
                    previewShape="rect"
                    accept={FAVICON_ACCEPT}
                    size="lg"
                  />
                  <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
                    {t('appearance.whiteLabel.hints.favicon', {
                      defaultValue:
                        'PNG, SVG or ICO. Raster uploads are resized to 32x32. Applies to the MSP app and the client portal for your organization.',
                    })}
                  </p>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-4 border-t border-[rgb(var(--color-border-200))] pt-4">
              <div>
                <p className="text-sm font-medium">
                  {t('appearance.whiteLabel.colors.label', {
                    defaultValue: 'Enable MSP UI customization',
                  })}
                </p>
                <p className="text-sm text-[rgb(var(--color-text-500))]">
                  {t('appearance.whiteLabel.colors.help', {
                    defaultValue:
                      'Off by default. When enabled and applied, the MSP app uses the shared logo while its colors continue to come from the organization theme above.',
                  })}
                </p>
              </div>
              <Switch
                id="msp-white-label-toggle"
                checked={draft.mspWhiteLabel}
                disabled={loading || saving}
                onCheckedChange={(checked) => setDraft((current) => ({ ...current, mspWhiteLabel: checked }))}
                aria-label={t('appearance.whiteLabel.colors.label', {
                  defaultValue: 'Enable MSP UI customization',
                })}
              />
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
};

export default AppearanceSettings;
