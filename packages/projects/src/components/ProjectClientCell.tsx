'use client';

import type { IProject } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { projectClientPresentation } from '../lib/projectClientPresentation';

export function ProjectClientCell({ project, onQuickView }: {
  project: IProject;
  onQuickView: (clientId: string) => void;
}) {
  const client = projectClientPresentation(project);
  if (!client) return <ClientNameCell clientName={null} />;
  return (
    <ClientNameCell clientId={client.client_id} clientName={client.client_name} logoUrl={client.logoUrl}>
      <Button
        id={`project-client-quick-view-${client.client_id}`}
        variant="link"
        size="xs"
        onClick={(event) => {
          event.stopPropagation();
          onQuickView(client.client_id);
        }}
        className="h-auto min-h-0 p-0 text-left whitespace-normal break-words"
      >
        {client.client_name}
      </Button>
    </ClientNameCell>
  );
}
