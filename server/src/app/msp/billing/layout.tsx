import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import SectionPageEdge from '../_components/SectionPageEdge';
import WorkspaceRouteLayout from '../_components/WorkspaceRouteLayout';

interface LayoutProps {
  children: React.ReactNode;
}

export default async function Layout({ children }: Readonly<LayoutProps>) {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/billing', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  return (
    <WorkspaceRouteLayout>
      <SectionPageEdge>{children}</SectionPageEdge>
    </WorkspaceRouteLayout>
  );
}
