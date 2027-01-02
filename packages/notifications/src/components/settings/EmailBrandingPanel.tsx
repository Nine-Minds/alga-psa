'use client';

import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { Button } from "@alga-psa/ui/components/Button";
import ColorPicker from "@alga-psa/ui/components/ColorPicker";
import { Label } from "@alga-psa/ui/components/Label";
import { SettingsField, SettingsRow, SettingsSection, SettingsSections, SettingsSwitchField } from "@alga-psa/ui/components/SettingsSection";
import { Badge } from '@alga-psa/ui/components/Badge';
import { useRegisterUnsavedChanges } from "@alga-psa/ui/context";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { getErrorMessage } from "@alga-psa/ui/lib/errorHandling";
import {
  applyEmailPalette,
  decorateBrandedHtml,
  isDarkEmailHeader,
  pickBrandLogoVariant,
  STOCK_EMAIL_PALETTE,
  type EmailBrandingLogoArtwork,
} from "@alga-psa/email/branding";
import {
  getEmailBrandingStatusAction,
  removeEmailBrandingAction,
  saveEmailBrandingAction,
} from "../../actions";
import type { EmailBrandingStatus } from "../../lib/emailBranding";
import type { SystemEmailTemplate } from "../../types/notification";
import { ApplyEmailBrandingDialog } from "./ApplyEmailBrandingDialog";
import { EmailTemplatePreview } from "./EmailTemplatePreview";
import {
  NEW_TEMPLATE_DISMISS_KEY,
  OVERRIDABLE_TOKENS,
  SOURCE_FALLBACKS,
  TOKEN_FALLBACKS,
  TOKEN_IDS,
  draftFromStatus,
  draftMatchesSuggestion,
  resolveDraft,
  shouldShowNewTemplateBanner,
  type EmailBrandingDraft,
  type OverridableToken,
} from "./emailBrandingPanelState";

/** Tried in order for the single panel preview; every template gets its own preview in the apply dialog. */
const PREFERRED_PREVIEW_TEMPLATE_NAMES = ['ticket-created', 'invoice-email'];

/** The artwork pin, in the order the panel offers it; auto follows the header color. */
const LOGO_ARTWORK_OPTIONS: Array<{ value: EmailBrandingLogoArtwork; key: string; fallback: string }> = [
  { value: 'auto', key: 'logoArtworkAuto', fallback: 'Match the header' },
  { value: 'light', key: 'logoArtworkLight', fallback: 'Light-background logo' },
  { value: 'dark', key: 'logoArtworkDark', fallback: 'Dark-background logo' },
];

/** Client-side edition check; the server enforces it again with isEnterprise. */
const isEnterpriseEdition = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** One palette color, picked through the shared ColorPicker popover. Resetting hands `null` back to the caller. */
function ColorField({ id, label, value, disabled, onChange }: {
  id: string;
  label: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string | null) => void;
}) {
  const safeValue = HEX.test(value) ? value : '#ffffff';

  return (
    <SettingsField label={label} htmlFor={id}>
      <ColorPicker
        currentBackgroundColor={safeValue}
        onSave={(backgroundColor) => onChange(backgroundColor)}
        showTextColor={false}
        previewType="circle"
        colorMode="solid"
        trigger={
          <button
            type="button"
            id={id}
            aria-label={label}
            disabled={disabled}
            className="flex h-control w-full items-center gap-toolbar rounded-md border border-[rgb(var(--color-border-400))] px-inset-x transition-colors hover:border-[rgb(var(--color-border-500))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span
              className="h-6 w-6 shrink-0 rounded border border-[rgb(var(--color-border-300))]"
              style={{ backgroundColor: safeValue }}
            />
            <span className="font-identifier text-xs">{value}</span>
          </button>
        }
      />
    </SettingsField>
  );
}

/**
 * The "Email branding" card above the template table: prefilled with the colors
 * the tenant already picked elsewhere, previewed live against real system
 * templates, and saved without touching a single template row.
 */
export function EmailBrandingPanel({
  systemTemplates,
  selectedLanguages,
  onStatusChange,
  onApplied,
}: {
  systemTemplates: (SystemEmailTemplate & { category: string })[];
  selectedLanguages: Set<string>;
  onStatusChange?: (status: EmailBrandingStatus | null) => void;
  /** Refreshes the templates table once rows have been written or removed. */
  onApplied?: () => void | Promise<void>;
}) {
  const { t } = useTranslation('msp/settings');
  const [status, setStatus] = useState<EmailBrandingStatus | null>(null);
  const [draft, setDraft] = useState<EmailBrandingDraft | null>(null);
  const [savedDraft, setSavedDraft] = useState<EmailBrandingDraft | null>(null);
  const [showAdjust, setShowAdjust] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyPreselection, setApplyPreselection] = useState<string[] | undefined>(undefined);
  const [dismissedNewCount, setDismissedNewCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await getEmailBrandingStatusAction();
      setStatus(next);
      onStatusChange?.(next);
      const nextDraft = draftFromStatus(next);
      setDraft(nextDraft);
      setSavedDraft(nextDraft);
    } catch (loadError) {
      setError(getErrorMessage(loadError));
    }
  }, [onStatusChange]);

  useEffect(() => {
    loadStatus();
    const dismissed = typeof window !== 'undefined'
      ? window.sessionStorage?.getItem(NEW_TEMPLATE_DISMISS_KEY)
      : null;
    setDismissedNewCount(dismissed === null ? null : Number(dismissed));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isDirty = useMemo(
    () => !!draft && !!savedDraft && JSON.stringify(draft) !== JSON.stringify(savedDraft),
    [draft, savedDraft],
  );
  useRegisterUnsavedChanges('email-branding-panel', isDirty);

  const resolved = useMemo(() => (draft ? resolveDraft(draft) : STOCK_EMAIL_PALETTE), [draft]);

  const previewTemplate = useMemo(() => {
    const language = selectedLanguages.size > 0 ? [...selectedLanguages][0] : 'en';
    const inLanguage = systemTemplates.filter((template) => template.language_code === language);
    const pool = inLanguage.length > 0 ? inLanguage : systemTemplates;
    const preferred = PREFERRED_PREVIEW_TEMPLATE_NAMES
      .map((name) => pool.find((template) => template.name === name))
      .find((template): template is SystemEmailTemplate & { category: string } => !!template);

    return preferred ?? pool[0] ?? null;
  }, [systemTemplates, selectedLanguages]);

  const update = useCallback((patch: Partial<EmailBrandingDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const updateOverride = useCallback((token: OverridableToken, value: string) => {
    setDraft((current) => {
      if (!current) return current;
      const overrides = { ...current.overrides };
      if (value) overrides[token] = value;
      else delete overrides[token];
      return { ...current, overrides };
    });
  }, []);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      await saveEmailBrandingAction({
        primary: draft.primary,
        secondary: draft.singleColor ? null : draft.secondary,
        overrides: draft.overrides,
        logo: draft.logoVariant
          ? { variant: draft.logoVariant, ...(draft.logoArtwork !== 'auto' ? { artwork: draft.logoArtwork } : {}) }
          : null,
        hideAttribution: draft.hideAttribution,
      });
      setSavedDraft(draft);
      await loadStatus();
    } catch (saveError) {
      setError(getErrorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    setRemoving(true);
    setError(null);
    try {
      await removeEmailBrandingAction();
      await onApplied?.();
      await loadStatus();
    } catch (removeError) {
      setError(getErrorMessage(removeError));
    } finally {
      setRemoving(false);
    }
  };

  if (!status || !draft) return null;

  const sourceLabel = status.palette
    ? t('notifications.emailBranding.source.saved', 'Saved')
    : t(`notifications.emailBranding.source.${status.suggestion.source}`, SOURCE_FALLBACKS[status.suggestion.source]);

  const showNewTemplateBanner = shouldShowNewTemplateBanner(status, dismissedNewCount);
  // A tenant may have uploaded only the dark artwork of a shape, which is still
  // a logo this palette can use.
  const hasWideLogo = !!(status.logoOptions.logoWideUrl || status.logoOptions.logoWideDarkUrl);
  const hasSquareLogo = !!(status.logoOptions.logoUrl || status.logoOptions.logoDarkUrl);
  const hasAnyLogo = hasWideLogo || hasSquareLogo;

  // Preview exactly what an apply would write, brand assets included — same
  // chooser, same header-darkness rule, same pin. The row references the logo
  // by content-id, so the preview swaps it back for the branding URL the iframe
  // can actually load.
  const headerIsDark = isDarkEmailHeader(resolved);
  const previewHtml = (html: string) => {
    const recolored = applyEmailPalette(html, STOCK_EMAIL_PALETTE, resolved);
    if (!isEnterpriseEdition || !status.isEnterprise) return recolored;

    const variant = draft.logoVariant
      ? pickBrandLogoVariant(draft.logoVariant, headerIsDark, status.logoOptions, draft.logoArtwork)
      : null;

    return decorateBrandedHtml(recolored, {
      logo: variant ? { variant, alt: status.logoOptions.clientName ?? '' } : undefined,
      hideAttribution: draft.hideAttribution,
    });
  };

  const dismissNewTemplates = () => {
    setDismissedNewCount(status.newTemplateNames.length);
    window.sessionStorage?.setItem(NEW_TEMPLATE_DISMISS_KEY, String(status.newTemplateNames.length));
  };

  return (
    <SettingsSections>
      {showNewTemplateBanner && (
        <div
          id="new-email-templates-banner"
          className="flex flex-wrap items-center justify-between gap-toolbar rounded border border-amber-200 bg-amber-50 p-inset text-sm text-amber-900"
        >
          <span>
            {t('notifications.emailBranding.newTemplates.message', {
              defaultValue: '{{count}} templates were added since you last applied your palette.',
              count: status.newTemplateNames.length,
            })}
          </span>
          <span className="flex flex-wrap gap-toolbar">
            <Button
              id="apply-branding-to-new-templates"
              size="sm"
              disabled={!status.canEdit}
              onClick={() => {
                setApplyPreselection(status.newTemplateNames);
                setApplyOpen(true);
              }}
            >
              {t('notifications.emailBranding.newTemplates.action', 'Apply palette to new templates')}
            </Button>
            <Button id="dismiss-new-email-templates" size="sm" variant="ghost" onClick={dismissNewTemplates}>
              {t('notifications.emailBranding.newTemplates.dismiss', 'Dismiss')}
            </Button>
          </span>
        </div>
      )}

      <SettingsSection
        id="email-branding-card"
        // The fields stand beside a live preview, so the heading stands above both.
        wide
        title={t('notifications.emailBranding.title', 'Email branding')}
        description={t('notifications.emailBranding.description', 'Put your colors on every outbound email. Preview them here, then choose which templates to apply them to.')}
        actions={(
          <Badge
            id="email-branding-source-chip"
            className="shrink-0 bg-primary-100 text-primary-700 border-transparent"
          >
            {sourceLabel}
          </Badge>
        )}
      >
        {error && (
          <div id="email-branding-error" className="rounded border border-red-200 bg-red-50 p-inset text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 gap-block lg:grid-cols-2">
          <div className="space-y-field">
            <ColorField
              id="email-branding-primary-color"
              label={t('notifications.emailBranding.fields.primary', 'Primary color')}
              value={draft.primary}
              disabled={!status.canEdit}
              onChange={(value) => update({ primary: value ?? status.suggestion.primary })}
            />

            {!draft.singleColor && (
              <ColorField
                id="email-branding-secondary-color"
                label={t('notifications.emailBranding.fields.secondary', 'Secondary color')}
                value={draft.secondary}
                disabled={!status.canEdit}
                onChange={(value) => update({ secondary: value ?? status.suggestion.secondary })}
              />
            )}

            <SettingsSwitchField
              id="email-branding-single-color"
              checked={draft.singleColor}
              disabled={!status.canEdit}
              onCheckedChange={(checked) => update({ singleColor: checked })}
              label={t('notifications.emailBranding.fields.singleColor', 'Single color (derive the gradient from the primary color)')}
            />

            {!draftMatchesSuggestion(draft, status) && (
              <Button
                id="use-suggested-email-colors"
                variant="ghost"
                size="inline"
                className="flex items-center"
                disabled={!status.canEdit}
                onClick={() => update({
                  primary: status.suggestion.primary,
                  secondary: status.suggestion.secondary,
                  singleColor: false,
                })}
              >
                <RefreshCw className="h-3 w-3" />
                {t('notifications.emailBranding.actions.useSuggested', 'Use suggested colors')}
              </Button>
            )}

            {isEnterpriseEdition && status.isEnterprise && (
              <div id="email-branding-enterprise-section" className="space-y-field border-t border-border pt-field">
                <SettingsSwitchField
                  id="email-branding-use-logo"
                  checked={!!draft.logoVariant}
                  disabled={!status.canEdit || !hasAnyLogo}
                  onCheckedChange={(checked) => update({
                    logoVariant: checked ? (hasWideLogo ? 'wide' : 'default') : null,
                  })}
                  label={t('notifications.emailBranding.enterprise.useLogo', 'Use my logo in the email header')}
                />

                {hasAnyLogo ? (
                  draft.logoVariant && (
                    <div className="space-y-field">
                      <SettingsRow>
                        {hasWideLogo && (
                          <Button
                            id="email-branding-logo-variant-wide"
                            size="sm"
                            variant={draft.logoVariant === 'wide' ? 'default' : 'outline'}
                            disabled={!status.canEdit}
                            onClick={() => update({ logoVariant: 'wide' })}
                          >
                            {t('notifications.emailBranding.enterprise.logoWide', 'Wide logo')}
                          </Button>
                        )}
                        {hasSquareLogo && (
                          <Button
                            id="email-branding-logo-variant-default"
                            size="sm"
                            variant={draft.logoVariant === 'default' ? 'default' : 'outline'}
                            disabled={!status.canEdit}
                            onClick={() => update({ logoVariant: 'default' })}
                          >
                            {t('notifications.emailBranding.enterprise.logoDefault', 'Square logo')}
                          </Button>
                        )}
                      </SettingsRow>

                      <SettingsField
                        label={t('notifications.emailBranding.enterprise.logoArtwork', 'Logo artwork')}
                        helpId="email-branding-logo-artwork-hint"
                        help={headerIsDark
                          ? t('notifications.emailBranding.enterprise.logoArtworkAutoDark', 'Automatic reads this header as dark and uses the dark-background logo.')
                          : t('notifications.emailBranding.enterprise.logoArtworkAutoLight', 'Automatic reads this header as light and uses the light-background logo.')}
                      >
                        <SettingsRow>
                          {LOGO_ARTWORK_OPTIONS.map(({ value, key, fallback }) => (
                            <Button
                              key={value}
                              id={`email-branding-logo-artwork-${value}`}
                              size="sm"
                              variant={draft.logoArtwork === value ? 'default' : 'outline'}
                              disabled={!status.canEdit}
                              onClick={() => update({ logoArtwork: value })}
                            >
                              {t(`notifications.emailBranding.enterprise.${key}`, fallback)}
                            </Button>
                          ))}
                        </SettingsRow>
                      </SettingsField>
                    </div>
                  )
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t('notifications.emailBranding.enterprise.noLogo', 'Upload a logo in Settings → Client portal → Branding to use it here.')}
                  </p>
                )}

                <SettingsSwitchField
                  id="email-branding-show-attribution"
                  checked={!draft.hideAttribution}
                  disabled={!status.canEdit}
                  onCheckedChange={(checked) => update({ hideAttribution: !checked })}
                  label={t('notifications.emailBranding.enterprise.showAttribution', 'Show "Powered by AlgaPSA" in the footer')}
                />
              </div>
            )}

            <div className="space-y-head">
              <Button
                id="email-branding-adjust-tokens"
                variant="ghost"
                size="inline"
                className="flex items-center"
                onClick={() => setShowAdjust((open) => !open)}
              >
                {showAdjust ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                {t('notifications.emailBranding.actions.adjust', 'Adjust derived colors')}
              </Button>

              {showAdjust ? (
                <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
                  {OVERRIDABLE_TOKENS.map((token) => (
                    <ColorField
                      key={token}
                      id={`email-branding-override-${TOKEN_IDS[token]}`}
                      label={t(`notifications.emailBranding.tokens.${token}`, TOKEN_FALLBACKS[token])}
                      value={draft.overrides[token] ?? resolved[token]}
                      disabled={!status.canEdit}
                      onChange={(value) => updateOverride(token, value ?? '')}
                    />
                  ))}
                </div>
              ) : (
                <div className="flex flex-wrap gap-toolbar">
                  {OVERRIDABLE_TOKENS.map((token) => (
                    <div
                      key={token}
                      id={`email-branding-swatch-${TOKEN_IDS[token]}`}
                      title={`${t(`notifications.emailBranding.tokens.${token}`, TOKEN_FALLBACKS[token])}: ${resolved[token]}`}
                      className="h-6 w-6 rounded border border-gray-300"
                      style={{ backgroundColor: resolved[token] }}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-label">
            <Label>{t('notifications.emailBranding.preview.title', 'Preview')}</Label>
            {previewTemplate && (
              <EmailTemplatePreview
                key={`${previewTemplate.name}-${previewTemplate.language_code}`}
                id={`email-branding-preview-${previewTemplate.name}`}
                htmlContent={previewHtml(previewTemplate.html_content)}
                brandLogoUrls={status.logoOptions}
                templateName={previewTemplate.name}
              />
            )}
          </div>
        </div>

        <SettingsRow>
          <Button
            id="save-email-branding"
            disabled={!status.canEdit || saving || !isDirty}
            onClick={handleSave}
          >
            {saving
              ? t('common:actions.saving')
              : t('notifications.emailBranding.actions.save', 'Save palette')}
          </Button>

          <Button
            id="open-apply-email-branding"
            variant="outline"
            disabled={!status.canEdit || !status.palette || isDirty}
            onClick={() => {
              setApplyPreselection(undefined);
              setApplyOpen(true);
            }}
          >
            {t('notifications.emailBranding.actions.apply', 'Apply to templates')}
          </Button>

          {status.palette?.appliedAt && (
            <Button
              id="remove-email-branding"
              variant="outline"
              disabled={!status.canEdit || removing}
              onClick={handleRemove}
            >
              {removing
                ? t('notifications.emailBranding.actions.removing', 'Removing...')
                : t('notifications.emailBranding.actions.remove', 'Remove branding from all templates')}
            </Button>
          )}

          {isDirty && (
            <span className="self-center text-sm text-muted-foreground">
              {t('notifications.emailBranding.unsavedHint', 'Save the palette before applying it.')}
            </span>
          )}
        </SettingsRow>

        <ApplyEmailBrandingDialog
          isOpen={applyOpen}
          onClose={() => {
            setApplyOpen(false);
            setApplyPreselection(undefined);
            loadStatus();
          }}
          status={status}
          preselectedNames={applyPreselection}
          onApplied={async () => { await onApplied?.(); }}
        />
      </SettingsSection>
    </SettingsSections>
  );
}
