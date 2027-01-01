import SectionPageEdge from '../_components/SectionPageEdge';

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <SectionPageEdge>{children}</SectionPageEdge>;
}
