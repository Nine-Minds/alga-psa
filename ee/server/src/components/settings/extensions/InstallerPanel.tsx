'use client';

import React, { useCallback, useRef, useState } from 'react';

// Server UI components
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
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
  upload: { key: string; strategy: 'staging' };
};

type FinalizeSuccess = {
  extension: { id: string; name: string; publisher?: string };
  version: { id: string; version: string };
  contentHash: string;
  canonicalKey: string;
};

type ApiError = {
  error: string;
  code?: string;
  details?: unknown;
};

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
/** Matches the server's cap on signature text. */
const MAX_SIGNATURE_FILE_BYTES = 4096;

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

  // Optional detached signature written by `alga sign`
  const [signatureFile, setSignatureFile] = useState<File | null>(null);
  const signatureInputRef = useRef<HTMLInputElement | null>(null);

  // Background flow state
  const uploadKeyRef = useRef<string | null>(null);

  // Outcomes
  const [error, setError] = useState<ApiError | null>(null);
  const [success, setSuccess] = useState<FinalizeSuccess | null>(null);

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

  const reset = useCallback(async () => {
    try {
      const key = uploadKeyRef.current;
      if (key) {
        void extAbortUpload({ key, reason: 'user_reset' });
      }
    } catch {
      // ignore abort errors
    }
    uploadKeyRef.current = null;
    setFile(null);
    setInstalling(false);
    setError(null);
    setSuccess(null);
    setSignatureFile(null);
    if (signatureInputRef.current) {
      signatureInputRef.current.value = '';
    }
  }, []);

  const handleSignatureChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    if (f && f.size > MAX_SIGNATURE_FILE_BYTES) {
      toast.error(t('messages.invalidSignatureFile', { filename: f.name }));
      e.currentTarget.value = '';
      setSignatureFile(null);
      return;
    }
    setSignatureFile(f);
  }, [t]);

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
      const key = payload?.upload?.key;
      if (!key || typeof key !== 'string') {
        setError({ error: t('installer.uploadNoKey') });
        setInstalling(false);
        return;
      }
      uploadKeyRef.current = key;

      // 2) Finalize - the server reads the manifest from the bundle
      try {
        const signatureText = signatureFile ? await signatureFile.text() : undefined;
        const finalizeResponse = await extFinalizeUpload({
          key,
          size: file.size,
          ...(signatureText ? { signature: { text: signatureText } } : {}),
          responseMode: 'result' as const,
        });

        if (!finalizeResponse.success) {
          const { code, message, details } = (finalizeResponse as { success: false; error: { message: string; code?: string; details?: unknown } }).error;
          setError({
            error: refusalMessage(code, details) || message || t('installer.finalizeError'),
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
  }, [file, signatureFile, installFinalized, refusalMessage, t]);

  const actionButtons = success ? (
    <>
      <Button id="installer-manage-btn" asChild>
        <Link href="/msp/settings/extensions">{t('installer.manageExtensions')}</Link>
      </Button>
      <Button id="installer-another-btn" variant="ghost" onClick={reset}>
        {t('installer.installAnother')}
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

          <SettingsField label={t('installer.signatureLabel')} htmlFor="installer-signature-input" help={t('installer.signatureHint')}>
            <Input
              id="installer-signature-input"
              type="file"
              accept=".SIGNATURE,.json"
              ref={signatureInputRef}
              disabled={installing}
              onChange={handleSignatureChange}
            />
          </SettingsField>
        </>
      )}

      {success && (
        <Alert variant="success">
          <AlertDescription>
            <div className="font-medium">{t('installer.installed')}</div>
            <div className="mt-help">
              {t('installer.installedName', { name: success.extension.name, version: success.version.version })}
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
