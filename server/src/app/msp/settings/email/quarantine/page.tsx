import type { Metadata } from 'next';
import { SettingsTab } from '@/components/settings/SettingsTab';
import { settingsTabMetadata } from '@/components/settings/settingsTabMetadata';
import { InboundQuarantineQueue } from '@alga-psa/integrations/components/email/admin/InboundQuarantineQueue';

export async function generateMetadata(): Promise<Metadata> {
  return settingsTabMetadata('email');
}

// Sits under the Email settings tab (/msp/settings/email). Admin-only: the
// queue's server actions require ticket_settings:update.
export default function InboundQuarantineQueueRoute() {
  return (
    <SettingsTab tabId="email">
      <InboundQuarantineQueue />
    </SettingsTab>
  );
}

export const dynamic = 'force-dynamic';
