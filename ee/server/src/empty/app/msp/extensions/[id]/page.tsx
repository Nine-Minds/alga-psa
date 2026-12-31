import React from 'react';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';

export const metadata = {
  title: 'Extensions (EE only)'
};

export default function Page({ params }: { params: { id: string } }) {
  return (
    <ListPage>
      <ListPageHeading
        title="Extension not available"
        subtitle="The extensions system is available in Pro and is not included in this Community Edition build."
      />
      <div className="space-y-block">
        <p className="mt-block text-xs text-gray-500">Requested ID: {params.id}</p>
      </div>
    </ListPage>
  );
}
