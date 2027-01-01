/**
 * Extension Details Page
 * 
 * Shows detailed information about an extension and allows configuration
 */
'use client';

import React, { useState, useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
import { ContainerComponent } from '@alga-psa/ui/ui-reflection/types';
import { Extension } from '../../../lib/extensions/types';
import { SettingsIcon, CheckCircleIcon, XCircleIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
// Fallback to console for logging in EE components
import { fetchExtensionById, toggleExtension, uninstallExtension } from '../../../lib/actions/extensionActions';
import { fetchExtensionVersions } from '../../../lib/actions/extensionVersionActions';
import { ExtensionPermissions } from './ExtensionPermissions';
import { getInstallInfo, reprovisionExtension } from '../../../lib/actions/extensionDomainActions';
import BackNav from '@alga-psa/ui/components/BackNav';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsFact, SettingsFacts, SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';

/**
 * Extension Details page
 */
export default function ExtensionDetails() {
  const { t } = useTranslation('msp/extensions');
  const params = useParams();
  const router = useRouter();
  const extensionId = params.id as string;
  
  const [extension, setExtension] = useState<Extension | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [versionsLoading, setVersionsLoading] = useState<boolean>(true);
  const [versions, setVersions] = useState<Array<{
    versionId: string;
    version: string;
    publishedAt: Date;
    contentHash: string | null;
    installed: boolean;
  }>>([]);
  type RunnerStatus = { state?: string } | null;
  const [installInfo, setInstallInfo] = useState<{ domain: string | null; status: RunnerStatus } | null>(null);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  
  // Register with Alga's UI automation system
  const { automationIdProps } = useAutomationIdAndRegister<ContainerComponent>({
    id: `extension-details-${extensionId}`,
    type: 'container',
    label: t('details.label')
  });
  
  // Fetch extension details
  useEffect(() => {
    const fetchExtensionDetails = async () => {
      try {
        const foundExtension = await fetchExtensionById(extensionId);
        setExtension(foundExtension);
        setLoading(false);
        setVersionsError(null);
        setVersionsLoading(true);
        if (foundExtension) {
          const [info, versionRows] = await Promise.all([
            getInstallInfo(extensionId).catch(() => null),
            fetchExtensionVersions(extensionId).catch((versionErr) => {
              console.error('Failed to fetch extension versions', { extensionId, error: versionErr });
              setVersionsError(t('details.versionsLoadFailed', { defaultValue: 'Failed to load versions' }));
              return [];
            }),
          ]);
          if (info) {
            const domain = typeof info.runner_domain === 'string' ? info.runner_domain : null;
            const rawStatus: unknown = info.runner_status;
            let status: RunnerStatus = null;
            if (rawStatus && typeof rawStatus === 'object') {
              const maybe = rawStatus as { state?: unknown };
              status = typeof maybe.state === 'string' ? { state: maybe.state } : {};
            }
            setInstallInfo({ domain, status });
          }
          const normalizedRows = versionRows.map((row) => ({
            ...row,
            publishedAt: row.publishedAt instanceof Date ? row.publishedAt : new Date(row.publishedAt),
          })).sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
          setVersions(normalizedRows);
        } else {
          setVersions([]);
        }
        setVersionsLoading(false);
      } catch (err) {
        console.error('Failed to fetch extension details', { extensionId, error: err });
        setError(t('details.loadDetailsFailed', { defaultValue: 'Failed to load extension details' }));
        setLoading(false);
        setVersionsLoading(false);
      }
    };
    
    void fetchExtensionDetails();
  }, [extensionId]);
  
  // Handle toggling extension
  const handleToggleExtension = async () => {
    if (!extension) return;
    
    try {
      const result = await toggleExtension(extensionId);
      if (!result.success) {
        toast.error(result.message || t('messages.toggleFailed'));
        return;
      }
      
      // Update local state
      setExtension(prevExtension => 
        prevExtension ? { ...prevExtension, is_enabled: !prevExtension.is_enabled } : null
      );
      
      console.info(`Extension ${extension.is_enabled ? 'disabled' : 'enabled'}`, { extensionId });
    } catch (err) {
      console.error('Failed to toggle extension', { extensionId, error: err });
      toast.error(extension.is_enabled ? t('messages.disableFailed') : t('messages.enableFailed'));
    }
  };

  const handleReprovision = async () => {
    try {
      const result = await reprovisionExtension(extensionId);
      setInstallInfo({ domain: result.domain || null, status: { state: 'provisioning' } });
    } catch (_e) {
      toast.error(t('messages.reprovisionFailed'));
    }
  };
  
  // Handle removing extension
  const handleRemoveExtension = () => {
    setShowRemoveConfirm(true);
  };

  const confirmRemoveExtension = async () => {
    setShowRemoveConfirm(false);

    try {
      const result = await uninstallExtension(extensionId);
      if (!result.success) {
        toast.error(result.message || t('messages.removeFailed'));
        return;
      }

      console.info('Extension removed', { extensionId });
      toast.success(t('messages.extensionRemoved'));

      // Navigate back to extensions list
      router.push('/msp/settings/extensions');
    } catch (err) {
      console.error('Failed to remove extension', { extensionId, error: err });
      toast.error(t('messages.removeFailed'));
    }
  };
  
  const settingsPath = `/msp/settings/extensions/${extensionId}/settings`;

  return (
    <ReflectionContainer id={`extension-details-${extensionId}`} label={t('details.label')} className="h-full">
      <div className="h-full" {...automationIdProps}>
        <SettingsPageFrame
          back={<BackNav id="extension-details-back" href="/msp/settings/extensions" backTo="extensions" />}
          title={loading ? t('details.fallbackTitle') : extension?.name || t('details.notFoundTitle')}
          badges={extension && (
            <Badge variant={extension.is_enabled ? 'success' : 'default-muted'}>
              {extension.is_enabled ? t('details.enabled') : t('details.disabled')}
            </Badge>
          )}
          actions={extension && (
            <>
              <Button id="remove-extension-button" variant="destructive" onClick={() => { void handleRemoveExtension(); }}>
                {t('details.remove')}
              </Button>
              <Button id="extension-settings-link" variant="outline" asChild>
                <Link href={settingsPath}>
                  <SettingsIcon className="h-4 w-4 mr-1.5" />
                  {t('details.settings')}
                </Link>
              </Button>
              <Button
                id="toggle-extension-button"
                variant={extension.is_enabled ? 'outline' : 'default'}
                onClick={() => { void handleToggleExtension(); }}
              >
                {extension.is_enabled ? (
                  <>
                    <XCircleIcon className="h-4 w-4 mr-1.5" />
                    {t('details.disable')}
                  </>
                ) : (
                  <>
                    <CheckCircleIcon className="h-4 w-4 mr-1.5" />
                    {t('details.enable')}
                  </>
                )}
              </Button>
            </>
          )}
        >
          {loading && (
            <div className="flex justify-center items-center py-12">
              <LoadingIndicator layout="stacked" text={t('details.loading')} spinnerProps={{ size: 'md' }} />
            </div>
          )}

          {error && !loading && (
            <Alert variant="destructive">
              <AlertDescription>
                <p className="font-medium">{t('details.error')}</p>
                <p className="mt-help">{error}</p>
              </AlertDescription>
            </Alert>
          )}

          {!loading && !error && extension && (
            <SettingsSections>
              <SettingsSection title={t('details.sectionInfo')}>
                <SettingsFacts>
                  <SettingsFact label={t('details.runtimeDomain')}>
                    {installInfo?.domain || '—'}
                    {installInfo?.status?.state ? (
                      <span className="ml-2 text-muted-foreground">{String(installInfo.status.state)}</span>
                    ) : null}
                  </SettingsFact>
                  <SettingsFact label={t('details.description')}>{extension.description}</SettingsFact>
                  <SettingsFact label={t('details.version')}>{extension.version}</SettingsFact>
                  <SettingsFact label={t('details.author')}>
                    {typeof extension.manifest.author === 'string'
                      ? extension.manifest.author
                      : (extension.manifest.author?.name || t('details.unknownAuthor'))}
                  </SettingsFact>
                  {extension.manifest.homepage && (
                    <SettingsFact label={t('details.homepage')}>
                      <a
                        href={extension.manifest.homepage}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary-600 hover:text-primary-800"
                      >
                        {extension.manifest.homepage}
                      </a>
                    </SettingsFact>
                  )}
                  {extension.manifest.license && (
                    <SettingsFact label={t('details.license')}>{extension.manifest.license}</SettingsFact>
                  )}
                  <SettingsFact label={t('details.installedDate')}>{extension.created_at.toLocaleDateString()}</SettingsFact>
                  <SettingsFact label={t('details.lastUpdated')}>{extension.updated_at.toLocaleDateString()}</SettingsFact>
                </SettingsFacts>
                <SettingsRow>
                  {installInfo?.domain ? (
                    <>
                      <Button id="extension-open-domain" variant="outline" asChild>
                        <a href={`https://${installInfo.domain}`} target="_blank" rel="noopener noreferrer">
                          {t('details.open')}
                        </a>
                      </Button>
                      <Button
                        id="extension-copy-domain"
                        variant="outline"
                        onClick={() => { void navigator.clipboard.writeText(`https://${installInfo.domain}`); }}
                      >
                        {t('details.copy')}
                      </Button>
                    </>
                  ) : (
                    <Button id="extension-provision-domain" variant="outline" onClick={() => { void handleReprovision(); }}>
                      {t('details.provision')}
                    </Button>
                  )}
                </SettingsRow>
                {/* The notice's own heading is the title of this group. */}
                <Alert variant="info">
                  <AlertDescription>
                    <p>
                      {t('details.infoInstalled', { installedDate: extension.created_at.toLocaleDateString(), updatedDate: extension.updated_at.toLocaleDateString() })}
                    </p>
                    <p className="mt-help">{t('details.infoRefreshHint')}</p>
                  </AlertDescription>
                </Alert>
              </SettingsSection>

              <SettingsSection title={t('details.sectionPermissions')}>
                {extension.manifest.permissions && extension.manifest.permissions.length > 0 ? (
                  <ExtensionPermissions permissions={extension.manifest.permissions} />
                ) : (
                  <p className="text-sm text-muted-foreground">{t('details.noPermissions')}</p>
                )}
              </SettingsSection>

              <SettingsSection title={t('details.sectionVersions')}>
                {versionsLoading ? (
                  <p className="text-sm text-muted-foreground">{t('details.loadingVersions')}</p>
                ) : versionsError ? (
                  <p className="text-sm text-destructive">{versionsError}</p>
                ) : versions.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('details.noVersions')}</p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table data-automation-id="extension-versions-table">
                      <TableHeader>
                        <TableRow>
                          <TableHead scope="col">{t('details.colVersion')}</TableHead>
                          <TableHead scope="col">{t('details.colPublished')}</TableHead>
                          <TableHead scope="col">{t('details.colContentHash')}</TableHead>
                          <TableHead scope="col">{t('details.colInstalled')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {versions.map((row) => (
                          <TableRow key={row.versionId}>
                            <TableCell className="whitespace-nowrap">{row.version}</TableCell>
                            <TableCell className="whitespace-nowrap">{row.publishedAt.toLocaleString()}</TableCell>
                            <TableCell className="font-identifier text-xs break-all">{row.contentHash ?? '—'}</TableCell>
                            <TableCell className="whitespace-nowrap">{row.installed ? t('details.yes') : t('details.no')}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </SettingsSection>

              <SettingsSection title={t('details.sectionComponents')}>
                {Array.isArray(extension.manifest.components) && extension.manifest.components.length > 0 ? (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead scope="col">{t('details.colType')}</TableHead>
                          <TableHead scope="col">{t('details.colId')}</TableHead>
                          <TableHead scope="col">{t('details.colEntryPoint')}</TableHead>
                          <TableHead scope="col">{t('details.colMountPoint')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(extension.manifest.components as Array<Record<string, unknown>>).map((component, index) => {
                          const text = (key: string) => (typeof component[key] === 'string' ? (component[key] as string) : '-');
                          return (
                            <TableRow key={index}>
                              <TableCell>{text('type')}</TableCell>
                              <TableCell>{text('id')}</TableCell>
                              <TableCell className="break-all">{text('entryPoint')}</TableCell>
                              <TableCell>{text('mountPoint')}</TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('details.noComponents')}</p>
                )}
              </SettingsSection>

              {extension.manifest.settings && extension.manifest.settings.length > 0 && (
                <SettingsSection
                  title={t('details.settings')}
                  description={t(extension.manifest.settings.length === 1 ? 'details.settingsCountOne' : 'details.settingsCountOther', { count: extension.manifest.settings.length })}
                >
                  <SettingsRow>
                    <Button id="go-to-settings-button" variant="outline" asChild>
                      <Link href={settingsPath}>
                        <SettingsIcon className="h-4 w-4 mr-1.5" />
                        {t('details.manageSettings')}
                      </Link>
                    </Button>
                  </SettingsRow>
                </SettingsSection>
              )}
            </SettingsSections>
          )}
        </SettingsPageFrame>
      </div>
      <ConfirmationDialog
        isOpen={showRemoveConfirm}
        onClose={() => setShowRemoveConfirm(false)}
        onConfirm={confirmRemoveExtension}
        title={t('details.removeTitle')}
        message={t('details.removeMessage')}
        confirmLabel={t('details.confirmRemove')}
        cancelLabel={t('details.cancel')}
        id="remove-extension-confirm"
      />
    </ReflectionContainer>
  );
}
