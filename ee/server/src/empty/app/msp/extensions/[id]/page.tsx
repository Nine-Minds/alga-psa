import React from 'react';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export const metadata = {
  title: 'Extensions (EE only)'
};

export default function Page({ params }: { params: { id: string } }) {
  return (
    <div className="p-6">
      <PageHeader
        title="Extension Not Available"
        subtitle="The extensions system is available in Pro and is not included in this Community Edition build."
      />
      <p className="mt-4 text-xs text-gray-500">Requested ID: {params.id}</p>
    </div>
  );
}
