'use client';

import React, { useCallback, useRef, useState } from 'react';

// Server UI components
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'react-hot-toast';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

// EE server actions
import { extFinalizeUpload, extAbortUpload, extUploadProxy, extGetUploadLimit } from '../../../lib/actions/extBundleActions';
import { installExtensionForCurrentTenantV2 } from '../../../lib/actions/extRegistryV2Actions';

type UploadProxyResponse = {
  filename: string;
  size: number;
  declaredHash?: string;
  upload: { stagingId: string; strategy: 'staging' };
};

type FinalizeSuccess = {
  extension: { id: string; name: string; publisher?: string };
  version: { id: string; version: string; signatureStatus: 'verified' | 'unverified' };
  contentHash: string;
  canonicalKey: string;
};

type ApiError = {
  error: string;
  code?: string;
  details?: unknown;
};

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** Refusals the user can act on, in the user's language; the server's own message is English. */
const REFUSAL_MESSAGE_KEYS: Record<string, string> = {
  EXTENSION_VERSION_ALREADY_EXISTS: 'installer.errors.versionExists',
  EXTENSION_ENTRY_UNASSIGNED: 'installer.errors.entryUnassigned',
  EXTENSION_PUBLISHER_REQUIRED: 'installer.errors.publisherRequired',
  EXTENSION_BUNDLE_NOT_AVAILABLE: 'installer.errors.packageMissing',
  EXTENSION_BUNDLE_CHECK_FAILED: 'installer.errors.packageCheckFailed',
};

export default function InstallerPanel() {
  const { t } = useTranslation('msp/extensions');
  const { formatNumber } = useFormatters();
  const formatBundleBytes = (bytes: number) =>
    `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  // Core UI state (minimal)
  const [file, setFile] = useState<File | null>(null);
  const [installing, setInstalling] = useState(false);

  // Background flow state
  const uploadKeyRef = useRef<string | null>(null);
  const manifestFileInputRef = useRef<HTMLInputElement | null>(null);

  // Outcomes
  const [error, setError] = useState<ApiError | null>(null);
  const [success, setSuccess] = useState<FinalizeSuccess | null>(null);

  // Optional manifest override (collapsed by default, user can expand to customize)
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [manifestJson, setManifestJson] = useState('');
  const [signatureText, setSignatureText] = useState('');

  // Legacy: only shown if extraction fails
  const [needsManifest, setNeedsManifest] = useState(false);

  const refusalMessage = useCallback((code?: string, details?: unknown): string | undefined => {
    const key = code ? REFUSAL_MESSAGE_KEYS[code] : undefined;
    return key && t(key, { version: (details as { version?: string } | undefined)?.version ?? '' });
  }, [t]);

  /** Install a finalized version; false when it was refused or failed and the error is on screen. */
  const installFinalized = useCallback(async (fin: FinalizeSuccess): Promise<boolean> => {
    try {
      const result = await installExtensionForCurrentTenantV2({
        registryId: fin.extension.id,
        version: fin.version.version,
      });
      if (result?.success) return true;
      setError({ error: refusalMessage(result?.code) ?? t('installer.installCompleteError'), code: result?.code });
    } catch (installErr: any) {
      setError({
        error: installErr?.message ?? t('installer.installCompleteError'),
        code: installErr?.code,
        details: installErr?.details,
      });
    }
    return false;
  }, [refusalMessage, t]);

  const handleManifestFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) {
      try {
        const text = await f.text();
        setManifestJson(text);
      } catch {
        toast.error(t('messages.manifestReadFailed'));
      }
    }
    e.target.value = '';
  }, [t]);

  const reset = useCallback(async () => {
    try {
      const key = uploadKeyRef.current;
      if (key) {
        void extAbortUpload({ stagingId: key, reason: 'user_reset' });
      }
    } catch {
      // ignore abort errors
    }
    uploadKeyRef.current = null;
    setFile(null);
    setInstalling(false);
    setError(null);
    setSuccess(null);
    setNeedsManifest(false);
    setShowAdvanced(false);
    setManifestJson('');
    setSignatureText('');
    if (manifestFileInputRef.current) {
      manifestFileInputRef.current.value = '';
    }
  }, []);

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    if (f) {
      if (!f.name.endsWith('.tar.zst')) {
        toast.error(t('messages.invalidBundleExtension', { filename: f.name }));
        e.currentTarget.value = '';
        return;
      }
      setFile(f);
    } else {
      setFile(null);
    }
  }, [t]);

  // Primary "one-click" install: proxy upload (server action) -> finalize
  const handleInstall = useCallback(async () => {
    if (!file) return;

    setInstalling(true);
    setError(null);
    setSuccess(null);
    setNeedsManifest(false);

    try {
      // 0) Refuse a bundle over the server's limit before sending it
      const { maxBytes } = await extGetUploadLimit();
      if (file.size > maxBytes) {
        setError({
          error: t('messages.bundleTooLarge', { size: formatBundleBytes(file.size), limit: formatBundleBytes(maxBytes) }),
          code: 'UPLOAD_SIZE_LIMIT_EXCEEDED',
          details: { size: file.size, maxBytes },
        });
        setInstalling(false);
        return;
      }

      // 1) Upload via server action proxy (FormData)
      const fd = new FormData();
      fd.set('file', file);
      fd.set('filename', file.name);
      fd.set('size', String(file.size));
      const payload = (await extUploadProxy(fd)) as UploadProxyResponse;
      const key = payload?.upload?.stagingId;
      if (!key || typeof key !== 'string') {
        setError({ error: t('installer.uploadNoKey') });
        setInstalling(false);
        return;
      }
      uploadKeyRef.current = key;

      // 2) Finalize - manifest is auto-extracted from bundle, but user can override
      try {
        const trimmedManifest = manifestJson.trim();
        const finalizeResponse = await extFinalizeUpload({
          stagingId: key,
          size: file.size,
          // Only pass manifestJson if user provided an override
          ...(trimmedManifest ? { manifestJson: trimmedManifest } : {}),
          ...(signatureText.trim() ? { signature: { algorithm: 'ed25519', text: signatureText.trim() } } : {}),
          responseMode: 'result' as const,
        });

        if (!finalizeResponse.success) {
          const { code, message, details } = (finalizeResponse as { success: false; error: { message: string; code?: string; details?: unknown } }).error;
          // Offer manual manifest input when the manifest is missing or invalid. Not when extraction failed:
          // finalize extracts before it reads a provided manifest, so it would fail the same way again.
          const manifestIssue = code === 'MANIFEST_NOT_FOUND' || code === 'INVALID_MANIFEST';
          if (code === 'INVALID_SIGNATURE') setShowAdvanced(true);
          if (manifestIssue) {
            setNeedsManifest(true);
          }
          setError({
            error: refusalMessage(code, details) || message || (manifestIssue ? t('installer.manifestMissing') : t('installer.finalizeError')),
            code,
            details,
          });
          setInstalling(false);
          return;
        }

        const fin = finalizeResponse.data;
        if (!(await installFinalized(fin))) {
          setInstalling(false);
          return;
        }
        setSuccess(fin);
        setInstalling(false);
      } catch (finErr: any) {
        setError({
          error: finErr?.message ?? t('installer.finalizeError'),
          code: finErr?.code,
          details: finErr?.details,
        });
        setInstalling(false);
      }
    } catch (err: any) {
      setError({ error: err?.message ?? t('installer.installUnexpected'), details: err });
      setInstalling(false);
    }
  }, [file, installFinalized, manifestJson, refusalMessage, signatureText, t]);

  // Secondary finalize step if manifest is required
  const handleFinalizeWithManifest = useCallback(async () => {
    const key = uploadKeyRef.current;
    if (!key) return;
    const trimmedManifest = manifestJson.trim();
    if (!trimmedManifest) {
      setError({ error: t('installer.finalizeRequireManifest') });
      return;
    }

    setInstalling(true);
    setError(null);

    try {
      // Validate JSON locally to avoid server round trip with invalid payload
      JSON.parse(trimmedManifest);

      const finalizeResponse = await extFinalizeUpload({
        stagingId: key,
        size: file?.size,
        manifestJson: trimmedManifest,
        ...(signatureText.trim() ? { signature: { algorithm: 'ed25519', text: signatureText.trim() } } : {}),
        responseMode: 'result' as const,
      });

      if (!finalizeResponse.success) {
        const { message, code, details } = (finalizeResponse as { success: false; error: { message: string; code?: string; details?: unknown } }).error;
        setError({
          error: refusalMessage(code, details) || message || t('installer.finalizeProvidedFailed'),
          code,
          details,
        });
        return;
      }

      const fin = finalizeResponse.data;
      if (!(await installFinalized(fin))) return;

      setSuccess(fin);
      setNeedsManifest(false);
    } catch (err: any) {
      setError({
        error: err?.message ?? t('installer.finalizeProvidedFailed'),
        code: err?.code,
        details: err?.details,
      });
    } finally {
      setInstalling(false);
    }
  }, [manifestJson, file?.size, installFinalized, refusalMessage, signatureText, t]);

  const actionButtons = success ? (
    <>
      <Button id="installer-manage-btn" asChild>
        <Link href="/msp/settings/extensions">{t('installer.manageExtensions')}</Link>
      </Button>
      <Button id="installer-another-btn" variant="ghost" onClick={reset}>
        {t('installer.installAnother')}
      </Button>
    </>
  ) : needsManifest ? (
    <>
      <Button id="installer-finalize-btn" disabled={installing || !manifestJson.trim()} onClick={handleFinalizeWithManifest}>
        {installing ? t('installer.finalizing') : t('installer.finalize')}
      </Button>
      <Button id="installer-cancel-btn" variant="ghost" disabled={installing} onClick={reset}>
        {t('installer.cancel')}
      </Button>
    </>
  ) : (
    <>
      <Button id="installer-install-btn" disabled={!file || installing} onClick={handleInstall}>
        {installing ? t('installer.installing') : t('installer.install')}
      </Button>
      <Button id="installer-reset-btn" variant="ghost" disabled={installing} onClick={reset}>
        {t('installer.reset')}
      </Button>
    </>
  );

  return (
    <SettingsSection title={t('installer.title')} description={t('installer.description')}>
      {!success && (
        <>
          <SettingsField label={t('installer.bundleLabel')} htmlFor="installer-bundle-input" help={t('installer.bundleHint')}>
            <Input
              id="installer-bundle-input"
              type="file"
              accept=".tar.zst,.zst"
              disabled={installing}
              onChange={handleFileChange}
            />
          </SettingsField>

          {/* Optional manifest override - collapsible */}
          {!needsManifest && (
            <>
              <SettingsRow>
                <Button
                  id="installer-advanced-toggle"
                  variant="ghost"
                  className="-ml-control-x"
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced(!showAdvanced)}
                  disabled={installing}
                >
                  <ChevronDown className={`mr-1 h-4 w-4 transition-transform ${showAdvanced ? '' : '-rotate-90'}`} />
                  {t('installer.advancedOptions')}
                </Button>
              </SettingsRow>
              {showAdvanced && (
                <>
                  <SettingsField
                    label={t('installer.signatureLabel')}
                    htmlFor="installer-signature"
                  >
                    <Input
                      id="installer-signature"
                      maxLength={128}
                      value={signatureText}
                      onChange={event => setSignatureText(event.target.value)}
                      disabled={installing}
                    />
                  </SettingsField>
                  <SettingsField label={t('installer.customManifestLabel')} htmlFor="installer-manifest-json">
                    <TextArea
                      id="installer-manifest-json"
                      wrapperClassName="mb-0"
                      placeholder={t('installer.customManifestPlaceholder')}
                      rows={8}
                      value={manifestJson}
                      onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setManifestJson(e.target.value)}
                      disabled={installing}
                    />
                    <Input
                      id="installer-manifest-file"
                      type="file"
                      accept=".json"
                      ref={manifestFileInputRef}
                      containerClassName="hidden"
                      onChange={handleManifestFileChange}
                      disabled={installing}
                    />
                    <SettingsRow className="mt-head">
                      <Button
                        id="installer-manifest-browse-btn"
                        variant="outline"
                        onClick={() => manifestFileInputRef.current?.click()}
                        disabled={installing}
                      >
                        {t('installer.browse')}
                      </Button>
                    </SettingsRow>
                  </SettingsField>
                </>
              )}
            </>
          )}

          {/* Fallback: shown only if manifest extraction failed */}
          {needsManifest && (
            <>
              <div className="text-sm text-warning">
                {t('installer.manifestExtractFailed')}
              </div>
              <SettingsField label={t('installer.manifestJsonLabel')} htmlFor="installer-manifest-json-fallback">
                <TextArea
                  id="installer-manifest-json-fallback"
                  wrapperClassName="mb-0"
                  placeholder={t('installer.manifestJsonPlaceholder')}
                  rows={10}
                  value={manifestJson}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setManifestJson(e.target.value)}
                  disabled={installing}
                />
                <Input
                  id="installer-manifest-file-fallback"
                  type="file"
                  accept=".json"
                  ref={manifestFileInputRef}
                  containerClassName="hidden"
                  onChange={handleManifestFileChange}
                  disabled={installing}
                />
                <SettingsRow className="mt-head">
                  <Button
                    id="installer-manifest-browse-btn-fallback"
                    variant="outline"
                    onClick={() => manifestFileInputRef.current?.click()}
                    disabled={installing}
                  >
                    {t('installer.browse')}
                  </Button>
                </SettingsRow>
              </SettingsField>
            </>
          )}
        </>
      )}

      {success && (
        <Alert variant="success">
          <AlertDescription>
            <div className="font-medium">{t('installer.installed')}</div>
            <div className="mt-help">
              {t('installer.installedName', { name: success.extension.name, version: success.version.version })}
            </div>
            <div className="mt-help">
              {success.version.signatureStatus === 'verified'
                ? t('installer.signatureVerified')
                : t('installer.signatureUnverified')}
            </div>
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            <div className="font-medium">{t('installer.error')}</div>
            <div className="mt-help">{error.error}</div>
          </AlertDescription>
        </Alert>
      )}

      <SettingsRow>{actionButtons}</SettingsRow>
    </SettingsSection>
  );
}
