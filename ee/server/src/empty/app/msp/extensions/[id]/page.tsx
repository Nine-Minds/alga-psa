import React from 'react';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';

export const metadata = {
  title: 'Extensions (EE only)'
};

export default function Page({ params }: { params: { id: string } }) {
  return (
    <SettingsPageFrame
      title="Extension not available"
      subtitle="The extensions system is available in Pro and is not included in this Community Edition build."
    >
      <p className="text-xs text-gray-500">Requested ID: {params.id}</p>
    </SettingsPageFrame>
  );
}
