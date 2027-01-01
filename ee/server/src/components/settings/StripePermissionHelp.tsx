'use client';

import React from 'react';
import { Code } from '@alga-psa/ui/components/Code';
import { SettingsPart } from '@alga-psa/ui/components/SettingsSection';
import { STRIPE_CAPABILITIES, STRIPE_PERMISSION_MANIFEST } from '../../lib/payments/stripePermissionManifest';

export function StripePermissionHelp({ id, title, deferredLabel, states }: { id: string; title: string; deferredLabel: string; states: string }) {
  return <details className="text-sm">
    <summary id={id} className="cursor-pointer font-medium">{title}</summary>
    <div className="mt-head space-y-field">
      <p>{states}</p>
      {STRIPE_CAPABILITIES.map((capability) => <SettingsPart key={capability} title={capability}>
        <ul className="list-disc list-inside">
          {STRIPE_PERMISSION_MANIFEST.filter((permission) => permission.capabilities.includes(capability)).map((permission) => <li key={permission.id}>
            <Code>{permission.id}</Code> ({permission.access}){permission.probe.kind === 'first-use' ? ` — ${deferredLabel}` : ''}
          </li>)}
        </ul>
      </SettingsPart>)}
    </div>
  </details>;
}
