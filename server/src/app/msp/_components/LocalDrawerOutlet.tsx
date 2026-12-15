'use client';

import { DrawerOutlet } from '@alga-psa/ui';
import { wrapWorkspaceDrawerContent } from './workspaceDrawerContent';

interface LocalDrawerOutletProps {
  /** Set when the route's drawers show full records (e.g. a ticket) that need the workspace providers. */
  workspaceContent?: boolean;
}

export default function LocalDrawerOutlet({ workspaceContent = false }: LocalDrawerOutletProps) {
  return <DrawerOutlet wrapContent={workspaceContent ? wrapWorkspaceDrawerContent : undefined} />;
}
