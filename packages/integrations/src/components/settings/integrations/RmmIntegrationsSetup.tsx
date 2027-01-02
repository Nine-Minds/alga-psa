'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ProviderHeader, ProviderList, ProviderListRow, ProviderMark, ProviderState } from '@alga-psa/ui/components/ProviderList';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import type { RmmProvider } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getAvailableRmmProviderRegistry,
  type RmmProviderMetadata
} from '../../../lib/rmm/providerRegistry';
import {
  getRmmIntegrationStatuses,
} from '../../../actions/integrations/rmmIntegrationStatusActions';
import type { RmmIntegrationStatus } from '../../../lib/rmm/rmmIntegrationStatus';

import TacticalRmmIntegrationSettings from './TacticalRmmIntegrationSettings';

/** Each screen reports a possible change of its connection, so that the line above it stays true. */
type RmmSettingsComponent = React.ComponentType<{ onConnectionChange?: () => void }>;

type RmmIntegrationOption = {
  metadata: RmmProviderMetadata;
  component: RmmSettingsComponent;
};

// LEVERAGE: pattern rmm-provider-registration — mark style, dynamic import and component map are hand-maintained per provider
const PROVIDER_MARKS: Record<RmmProviderMetadata['icon'], { className: string; label: string }> = {
  // Xcitium and Action1 take their colour as a value: a palette class more would grow the count
  // that themeContract.test.ts holds this file to.
  xcitium: { className: 'bg-[#164e63] text-base', label: 'X' },
  action1: { className: 'bg-[#f0541e] text-[9px] tracking-wider', label: 'A1' },
  tacticalrmm: { className: 'bg-amber-500 text-[9px] tracking-wider', label: 'TRMM' },
  datto: { className: 'bg-sky-600 text-[9px] tracking-wider', label: 'DRMM' },
  ninjaone: { className: 'bg-slate-900 text-base', label: 'N' },
  tanium: { className: 'bg-red-600 text-base', label: 'T' },
  levelio: { className: 'bg-blue-600 text-base', label: 'L' },
  unifi: { className: 'bg-sky-600 text-base', label: 'U' },
  huntress: { className: 'bg-emerald-600 text-base', label: 'H' }
};

function RmmProviderMark({ icon }: { icon: RmmProviderMetadata['icon'] }) {
  const { className, label } = PROVIDER_MARKS[icon];
  return <ProviderMark className={className}>{label}</ProviderMark>;
}

interface RmmProviderStateProps {
  status?: RmmIntegrationStatus;
  /** The authorization has expired or was rejected; device sync is skipped until the provider is reconnected. */
  reconnectRequired: boolean;
  loaded: boolean;
}

function RmmProviderState({ status, reconnectRequired, loaded }: RmmProviderStateProps) {
  const { t } = useTranslation('msp/integrations');

  if (!loaded) {
    return <ProviderState tone="loading" label={t('integrations.providersWorkbench.badges.loading', { defaultValue: 'Loading' })} />;
  }
  if (!status?.isActive) {
    return <ProviderState tone="off" label={t('integrations.rmm.setup.status.notConnected', { defaultValue: 'Not connected' })} />;
  }
  if (reconnectRequired) {
    return <ProviderState tone="error" label={t('integrations.accounting.setup.reconnectRequired', { defaultValue: 'Reconnect required' })} />;
  }
  if (status.syncStatus === 'error') {
    return <ProviderState tone="warning" label={t('integrations.rmm.setup.status.syncError', { defaultValue: 'Sync error' })} />;
  }
  return (
    <ProviderState
      tone="ok"
      label={status.deviceCount > 0
        ? status.deviceCount === 1
          ? t('integrations.rmm.setup.status.connectedOneDevice', { defaultValue: 'Connected · 1 device' })
          : t('integrations.rmm.setup.status.connectedWithDevices', {
              defaultValue: 'Connected · {{count}} devices',
              count: status.deviceCount
            })
        : t('integrations.rmm.setup.status.connected', { defaultValue: 'Connected' })}
    />
  );
}

function ProviderLoading({ title }: { title: string }) {
  const { t } = useTranslation('msp/integrations');
  const provider = getAvailableRmmProviderRegistry({ isEnterprise: true }).find((metadata) => metadata.title === title);
  return (
    <SettingsSection
      title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
      description={provider?.description}
    >
      <div className="flex items-center gap-toolbar">
        <Spinner size="sm" />
        <span className="text-sm text-muted-foreground">
          {t('integrations.rmm.setup.loadingProvider', {
            defaultValue: 'Loading {{title}} integration settings...',
            title
          })}
        </span>
      </div>
    </SettingsSection>
  );
}

// LEVERAGE: pattern rmm-provider-registration — dynamic import and component map are hand-maintained per provider
// Dynamic imports for EE providers.
const XcitiumIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/XcitiumIntegrationSettings'),
  { loading: () => <ProviderLoading title="Xcitium" />, ssr: false }
);

const Action1IntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/Action1IntegrationSettings'),
  { loading: () => <ProviderLoading title="Action1" />, ssr: false }
);

const NinjaOneIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/NinjaOneIntegrationSettings'),
  {
    loading: () => <ProviderLoading title="NinjaOne" />,
    ssr: false
  }
);

const TaniumIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/TaniumIntegrationSettings'),
  {
    loading: () => <ProviderLoading title="Tanium" />,
    ssr: false
  }
);

const LevelIoIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/LevelIoIntegrationSettings'),
  {
    // i18n-literal: RMM product name
    loading: () => <ProviderLoading title="Level" />,
    ssr: false
  }
);

const UniFiIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/UniFiIntegrationSettings'),
  {
    loading: () => <ProviderLoading title="UniFi" />,
    ssr: false
  }
);

const DattoRmmIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/DattoRmmIntegrationSettings'),
  {
    loading: () => <ProviderLoading title="Datto RMM" />,
    ssr: false
  }
);

const HuntressIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/HuntressIntegrationSettings'),
  {
    loading: () => <ProviderLoading title="Huntress" />,
    ssr: false
  }
);

const providerSettingsComponents: Partial<Record<RmmProvider, RmmSettingsComponent>> = {
  xcitium: XcitiumIntegrationSettings,
  action1: Action1IntegrationSettings,
  tacticalrmm: TacticalRmmIntegrationSettings,
  datto: DattoRmmIntegrationSettings,
  ninjaone: NinjaOneIntegrationSettings,
  tanium: TaniumIntegrationSettings,
  levelio: LevelIoIntegrationSettings,
  unifi: UniFiIntegrationSettings,
  huntress: HuntressIntegrationSettings
};

export default function RmmIntegrationsSetup() {
  const { t } = useTranslation('msp/integrations');
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  const options = useMemo<RmmIntegrationOption[]>(
    () => {
      const availableProviders = getAvailableRmmProviderRegistry({
        isEnterprise: isEEAvailable
      });

      return availableProviders
        .map((metadata) => {
          const component = providerSettingsComponents[metadata.id];
          if (!component) {
            return null;
          }

          return { metadata, component };
        })
        .filter((option): option is RmmIntegrationOption => option !== null);
    },
    [isEEAvailable]
  );

  const [selected, setSelected] = useState<RmmProvider | null>(
    () => (searchParams?.get('rmmProvider') as RmmProvider | null) ?? null
  );
  const selectedOption = selected ? options.find((option) => option.metadata.id === selected) ?? null : null;

  const [statuses, setStatuses] = useState<Record<string, RmmIntegrationStatus>>({});
  const [reconnectProviders, setReconnectProviders] = useState<string[]>([]);
  const [statusesLoaded, setStatusesLoaded] = useState(false);

  const loadStatuses = useCallback(async () => {
    try {
      const result = await getRmmIntegrationStatuses();
      if (result.success && result.statuses) {
        setStatuses(result.statuses);
        setReconnectProviders(result.reconnectRequired ?? []);
      }
    } catch {
      // Status is supplemental; rows fall back to "Not connected".
    } finally {
      setStatusesLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadStatuses();
  }, [loadStatuses]);

  const selectProvider = useCallback(
    (provider: RmmProvider | null) => {
      setSelected(provider);
      const params = new URLSearchParams(searchParams?.toString() ?? '');
      if (provider) {
        params.set('rmmProvider', provider);
      } else {
        params.delete('rmmProvider');
      }
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [pathname, router, searchParams]
  );

  const sortedOptions = useMemo(() => {
    return [...options].sort((a, b) => {
      const aActive = statuses[a.metadata.id]?.isActive ? 0 : 1;
      const bActive = statuses[b.metadata.id]?.isActive ? 0 : 1;
      return aActive - bActive;
    });
  }, [options, statuses]);

  const providerState = (provider: RmmProvider) => (
    <RmmProviderState
      status={statuses[provider]}
      reconnectRequired={reconnectProviders.includes(provider)}
      loaded={statusesLoaded}
    />
  );

  const header = (option: RmmIntegrationOption, back?: React.ComponentProps<typeof ProviderHeader>['back']) => (
    <ProviderHeader
      back={back}
      mark={<RmmProviderMark icon={option.metadata.icon} />}
      name={option.metadata.title}
      badges={option.metadata.badge
        ? <Badge variant={option.metadata.badge.variant}>{option.metadata.badge.label}</Badge>
        : undefined}
      state={providerState(option.metadata.id)}
    />
  );

  // In CE, Tactical is the only supported RMM provider UI we expose today, so there is no list to go back to.
  if (!isEEAvailable) {
    const tactical = options.find((option) => option.metadata.id === 'tacticalrmm');
    return (
      <div className="space-y-head" id="rmm-integrations-setup">
        {tactical ? header(tactical) : null}
        <TacticalRmmIntegrationSettings onConnectionChange={loadStatuses} />
      </div>
    );
  }

  if (selectedOption) {
    return (
      <div className="space-y-head" id="rmm-integrations-setup">
        {header(selectedOption, {
          id: 'rmm-integrations-back',
          onBack: () => {
            selectProvider(null);
            void loadStatuses();
          },
          backTo: 'rmmIntegrations'
        })}

        <selectedOption.component onConnectionChange={loadStatuses} />
      </div>
    );
  }

  return (
    <div id="rmm-integrations-setup">
      <ProviderList aria-label={t('integrations.rmm.setup.title', { defaultValue: 'RMM integrations' })}>
        {sortedOptions.map((option) => (
          <ProviderListRow
            key={option.metadata.id}
            id={`rmm-integration-row-${option.metadata.id}`}
            mark={<RmmProviderMark icon={option.metadata.icon} />}
            name={option.metadata.title}
            description={option.metadata.description}
            badges={option.metadata.badge
              ? <Badge variant={option.metadata.badge.variant}>{option.metadata.badge.label}</Badge>
              : undefined}
            state={providerState(option.metadata.id)}
            action={{
              id: `rmm-integration-configure-${option.metadata.id}`,
              label: t('integrations.setup.configure', { defaultValue: 'Configure' }),
              onClick: () => selectProvider(option.metadata.id)
            }}
          />
        ))}
      </ProviderList>
    </div>
  );
}
