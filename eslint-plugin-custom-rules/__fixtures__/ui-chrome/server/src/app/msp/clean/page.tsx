import { PublicPage } from '@alga-psa/ui/components/PublicPage';

// Not this page's outermost box: a component of the same file, and what stands inside the box.
const Row = ({ row }) => <div className="p-4 container">{row}</div>;

export default function CleanPage({ rows }) {
  if (!rows) return <PublicPage><p className="p-4" /></PublicPage>;
  return (
    <div className="flex h-full flex-col p-0 px-page-edge pb-page-edge pt-page-top">
      <div className="p-6">{rows.map((row) => <Row row={row} />)}</div>
    </div>
  );
}
