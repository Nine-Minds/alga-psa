import type { RmmProvider } from '@alga-psa/types';

// LEVERAGE: pattern rmm-provider-registration — hand-maintained provider display map
export function getRmmProviderDisplayName(provider?: RmmProvider | string): string {
  switch (provider) {
    case 'ninjaone':
      return 'NinjaOne';
    case 'tacticalrmm':
      return 'Tactical RMM';
    case 'xcitium':
      return 'Xcitium';
    case 'action1':
      return 'Action1';
    case 'tanium':
      return 'Tanium';
    case 'datto':
      return 'Datto RMM';
    case 'levelio':
      return 'Level';
    case 'unifi':
      return 'UniFi';
    case 'connectwise_automate':
      return 'CW Automate';
    case 'huntress':
      return 'Huntress';
    default:
      return provider || 'Unknown';
  }
}
