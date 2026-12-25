'use client';

import React, { useState, useEffect } from 'react';
import { useParams } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Download, Lock, FileText, AlertCircle, CheckCircle } from 'lucide-react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { I18nWrapper } from '@alga-psa/tenancy/components';

interface ShareInfo {
  documentName: string;
  mimeType: string;
  fileSize: number;
  shareType: 'public' | 'password' | 'portal_authenticated';
  requiresPassword: boolean;
  requiresAuth: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
}

function formatFileSize(bytes: number): string {
  if (!bytes) return '--';
  const units = ['B', 'KB', 'MB', 'GB'];
  let unitIndex = 0;
  let size = bytes;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

function getFileIcon(mimeType: string): string {
  if (mimeType?.startsWith('image/')) return 'image';
  if (mimeType?.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'pdf';
  return 'file';
}

// The API's `error` text is English, for its log; the page words the reason itself.
function shareErrorText(code: string | undefined, t: (key: string, fallback: string) => string): string {
  switch (code) {
    case 'invalid':
      return t('share.errors.linkInvalid', 'Invalid share link');
    case 'revoked':
      return t('share.errors.linkRevoked', 'This share link has been revoked.');
    case 'expired':
      return t('share.errors.linkExpired', 'This share link has expired.');
    case 'download_limit_reached':
      return t('share.errors.downloadLimitReached', 'Download limit has been reached.');
    case 'file_not_found':
      return t('share.errors.fileNotFound', 'File not found');
    default:
      return t('share.errors.loadFailed', 'Failed to load share link');
  }
}

function ShareLandingContent() {
  const { t } = useTranslation();
  // toLocaleString() with no locale follows the browser, not the app's.
  const { formatDate } = useFormatters();
  const params = useParams();
  const token = params?.token as string;

  const [shareInfo, setShareInfo] = useState<ShareInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadSuccess, setDownloadSuccess] = useState(false);

  useEffect(() => {
    if (!token) return;

    const fetchInfo = async () => {
      setIsLoading(true);
      setError(null);

      try {
        const response = await fetch(`/api/share/${token}/info`);
        const data = await response.json();

        if (!response.ok) {
          setError(shareErrorText(data.code, t));
          return;
        }

        setShareInfo(data);
      } catch (err) {
        setError(t('share.errors.connectionFailed', 'Failed to connect to server'));
      } finally {
        setIsLoading(false);
      }
    };

    fetchInfo();
  }, [token]);

  const handleDownload = async () => {
    if (!token) return;

    setIsDownloading(true);
    setDownloadError(null);
    setDownloadSuccess(false);

    try {
      const headers: HeadersInit = {};
      if (shareInfo?.requiresPassword && password) {
        headers['x-share-password'] = password;
      }

      const response = await fetch(`/api/share/${token}`, { headers });

      if (!response.ok) {
        if (response.status === 401) {
          setDownloadError(t('share.errors.passwordRequired', 'Password required'));
        } else if (response.status === 403) {
          setDownloadError(t('share.errors.invalidPassword', 'Invalid password'));
        } else {
          setDownloadError(t('share.errors.downloadFailedRetry', 'Download failed. Please try again.'));
        }
        return;
      }

      // Get the blob and trigger download
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = shareInfo?.documentName || 'download';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Delay revocation to ensure download starts
      setTimeout(() => window.URL.revokeObjectURL(url), 100);

      setDownloadSuccess(true);

      // Refresh info to get updated download count
      const infoResponse = await fetch(`/api/share/${token}/info`);
      if (infoResponse.ok) {
        const data = await infoResponse.json();
        setShareInfo(data);
      }
    } catch (err) {
      setDownloadError(t('share.errors.downloadFailed', 'Download failed'));
    } finally {
      setIsDownloading(false);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardContent className="py-12 text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto"></div>
            <p className="mt-4 text-muted-foreground">{t('status.loading', 'Loading...')}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardContent className="py-12 text-center">
            <AlertCircle className="w-12 h-12 text-destructive mx-auto mb-4" />
            <h2 className="text-xl font-semibold mb-2">{t('share.errors.linkNotAvailable', 'Link not available')}</h2>
            <p className="text-muted-foreground">{error}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!shareInfo) {
    return null;
  }

  const isExpired = shareInfo.expiresAt && new Date(shareInfo.expiresAt) < new Date();
  const isDownloadLimitReached = shareInfo.maxDownloads !== null &&
                                  shareInfo.downloadCount >= shareInfo.maxDownloads;

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
            <FileText className="w-8 h-8 text-primary" />
          </div>
          <CardTitle className="text-xl">{shareInfo.documentName}</CardTitle>
          <CardDescription>
            {formatFileSize(shareInfo.fileSize)} &middot; {shareInfo.mimeType?.split('/')[1]?.toUpperCase() || 'FILE'}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {isExpired && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{t('share.errors.linkExpired', 'This share link has expired.')}</AlertDescription>
            </Alert>
          )}

          {isDownloadLimitReached && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{t('share.errors.downloadLimitReached', 'Download limit has been reached.')}</AlertDescription>
            </Alert>
          )}

          {shareInfo.requiresAuth && (
            <Alert>
              <Lock className="h-4 w-4" />
              <AlertDescription>
                {t('share.loginRequired', 'This file requires authentication. Please sign in to download.')}
              </AlertDescription>
            </Alert>
          )}

          {shareInfo.requiresPassword && !isExpired && !isDownloadLimitReached && (
            <div className="space-y-2">
              <label className="text-sm font-medium flex items-center gap-2">
                <Lock className="w-4 h-4" />
                {t('share.errors.passwordRequired', 'Password required')}
              </label>
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('share.enterPassword', 'Enter password')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && password) {
                    handleDownload();
                  }
                }}
              />
            </div>
          )}

          {downloadError && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{downloadError}</AlertDescription>
            </Alert>
          )}

          {downloadSuccess && (
            <Alert>
              <CheckCircle className="h-4 w-4 text-green-600" />
              <AlertDescription>{t('share.downloadStarted')}</AlertDescription>
            </Alert>
          )}

          <Button
            id="share-download"
            className="w-full"
            onClick={handleDownload}
            disabled={
              isDownloading ||
              isExpired ||
              isDownloadLimitReached ||
              shareInfo.requiresAuth ||
              (shareInfo.requiresPassword && !password)
            }
          >
            {isDownloading ? (
              <>
                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                {t('share.downloading', { defaultValue: 'Downloading...' })}
              </>
            ) : (
              <>
                <Download className="w-4 h-4 mr-2" />
                {t('share.downloadFile', { defaultValue: 'Download file' })}
              </>
            )}
          </Button>

          {shareInfo.maxDownloads && (
            <p className="text-xs text-center text-muted-foreground">
              {t('share.downloadsUsed', {
                defaultValue: '{{used}} of {{max}} downloads used',
                used: shareInfo.downloadCount,
                max: shareInfo.maxDownloads,
              })}
            </p>
          )}

          {shareInfo.expiresAt && !isExpired && (
            <p className="text-xs text-center text-muted-foreground">
              {t('share.expiresAt', {
                defaultValue: 'Expires: {{date}}',
                date: formatDate(new Date(shareInfo.expiresAt), {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }),
              })}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default function ShareLandingPage() {
  return (
    <I18nWrapper portal="client">
      <ShareLandingContent />
    </I18nWrapper>
  );
}
