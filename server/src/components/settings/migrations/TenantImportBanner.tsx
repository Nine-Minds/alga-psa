'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRouter } from 'next/navigation';

export interface TenantImportMode {
  active: boolean;
  /** Set for a user who may open the import. */
  migrationJobId: string | null;
}

/** Sent by the import's own page, so its admin does not wait for the next check. */
export const TENANT_IMPORT_CHANGED = 'tenant-import-changed';
const RECHECK_ACTIVE_MS = 30_000;
const RECHECK_IDLE_MS = 120_000;

/**
 * Shown to everybody signed in while a full import holds the workspace. A colleague may have
 * had the page open since before it started, so returning to the window checks again.
 */
export default function TenantImportBanner({ initialMode }: { initialMode: TenantImportMode }): React.JSX.Element | null {
  const [mode, setMode] = useState(initialMode);
  const checkedAt = useRef(Date.now());

  const check = useCallback(async () => {
    checkedAt.current = Date.now();
    // A check that fails changes nothing; the next one answers.
    const next = await import('@/lib/migrations/tenantImportMode').then(actions => actions.getTenantImportMode()).catch(() => null);
    if (next) setMode(next);
  }, []);

  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === 'visible' && Date.now() - checkedAt.current > RECHECK_IDLE_MS) void check();
    };
    const onChanged = () => void check();
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener(TENANT_IMPORT_CHANGED, onChanged);
    const timer = mode.active ? setInterval(() => void check(), RECHECK_ACTIVE_MS) : undefined;
    return () => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener(TENANT_IMPORT_CHANGED, onChanged);
      clearInterval(timer);
    };
  }, [check, mode.active]);

  return mode.active ? <ActiveBanner migrationJobId={mode.migrationJobId} /> : null;
}

/** Its own component: every page mounts the banner, and only a held workspace needs the settings texts. */
function ActiveBanner({ migrationJobId }: Pick<TenantImportMode, 'migrationJobId'>): React.JSX.Element {
  const { t } = useTranslation('msp/settings');
  const router = useRouter();
  return (
    <Alert id="tenant-import-banner" variant="warning" className="rounded-none border-x-0 border-t-0 shadow-none">
      <AlertDescription className="flex items-center justify-between gap-block">
        <span>{t('importExport.tenantImport.banner.message', { defaultValue: 'Data from another workspace is being imported here. Until an administrator confirms it, please do not create or change records. Emails, scheduled jobs, API keys and webhooks are off.' })}</span>
        {migrationJobId && (
          <Button id="tenant-import-banner-open-button" variant="link" size="xs" className="flex-shrink-0"
            onClick={() => router.push(`/msp/settings/import-export?migrationJobId=${migrationJobId}`)}>
            {t('importExport.tenantImport.banner.open', { defaultValue: 'Open the import' })}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
