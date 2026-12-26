'use client';

import React, { useCallback, useRef, useState } from 'react';

// Server UI components
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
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
            error: message || t('installer.finalizeError'),
            code,
            details,
          });
          setInstalling(false);
          return;
        }

        const fin = finalizeResponse.data;
        try {
          const installResult = await installExtensionForCurrentTenantV2({
            registryId: fin.extension.id,
            version: fin.version.version,
          });
          if (!installResult?.success) {
            throw new Error(t('installer.installCompleteError'));
          }
        } catch (installErr: any) {
          setError({
            error: installErr?.message ?? t('installer.installCompleteError'),
            code: installErr?.code,
            details: installErr?.details,
          });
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
  }, [file, signatureFile, t]);

  // Build the dynamic action buttons shown in a sticky 2x grid
  const renderActionButtons = () => {
    const buttons: React.ReactNode[] = [];
    if (!success) {
      buttons.push(
        <Button key="install" id="installer-install-btn" variant="default" disabled={!file || installing} onClick={handleInstall}>
          {installing ? t('installer.installing') : t('installer.install')}
        </Button>
      );
      buttons.push(
        <Button key="reset" id="installer-reset-btn" variant="ghost" disabled={installing} onClick={reset}>
          {t('installer.reset')}
        </Button>
      );
    } else {
      buttons.push(
        <Link
          key="manage"
          href="/msp/settings/extensions"
          className="inline-flex items-center justify-center px-3 py-2 text-sm rounded-md bg-primary-600 text-white hover:bg-primary-700"
        >
          {t('installer.manageExtensions')}
        </Link>
      );
      buttons.push(
        <Button key="install-another" id="installer-another-btn" variant="ghost" onClick={reset}>
          {t('installer.installAnother')}
        </Button>
      );
    }

    return (
      <div className="sticky bottom-0 left-0 right-0 bg-white border-t border-gray-200 p-4">
        <div className="grid grid-cols-2 gap-3">
          {buttons.map((b, idx) => (
            <div key={idx} className="flex justify-stretch">{b}</div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <Card className="relative">
      <CardHeader>
        <CardTitle>{t('installer.title')}</CardTitle>
        <CardDescription>{t('installer.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pb-24">
        {!success && (
          <>
            <div className="space-y-2">
              <Label htmlFor="installer-bundle-input">{t('installer.bundleLabel')}</Label>
              <Input
                id="installer-bundle-input"
                type="file"
                accept=".tar.zst,.zst"
                disabled={installing}
                onChange={handleFileChange}
              />
              <p className="text-xs text-gray-500">
                {t('installer.bundleHint')}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="installer-signature-input">{t('installer.signatureLabel')}</Label>
              <Input
                id="installer-signature-input"
                type="file"
                accept=".SIGNATURE,.json"
                ref={signatureInputRef}
                disabled={installing}
                onChange={handleSignatureChange}
              />
              <p className="text-xs text-gray-500">
                {t('installer.signatureHint')}
              </p>
            </div>
          </>
        )}

        {success && (
          <div className="space-y-3">
            <Alert variant="success">
              <AlertDescription>
                <div className="font-medium">{t('installer.installed')}</div>
                <div className="text-sm mt-1">
                  {t('installer.installedName', { name: success.extension.name, version: success.version.version })}
                </div>
              </AlertDescription>
            </Alert>
            <div />
          </div>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription>
              <div className="text-sm font-medium">{t('installer.error')}</div>
              <div className="text-sm mt-1">{error.error}</div>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
      {renderActionButtons()}
    </Card>
  );
}
