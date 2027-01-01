import { BentoBoard, BentoTile } from '@alga-psa/ui/components/bento';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';
import { cn } from '@alga-psa/ui/lib/utils';

const facts = cn('flex', 'gap-x-3 sm:py-1.5');

export function RecordSpacingVariants({ open }) {
  return (
    <RecordPage className="p-6">
      <RecordHeading title="Acme" />
      <BentoBoard
        id="acme-board"
        main={<div className="space-y-4" />}
        tiles={[{ key: 'a', zone: 'end', rank: 1, node: <BentoTile id="a" className={open ? '!mt-4' : facts}><button className="h-9" /></BentoTile> }]}
      />
      {/* Not counted: zero, named steps, icon sizes, and a dialog the page opens. */}
      <div className="m-0 gap-block mb-page-head h-control h-4 w-10" />
      <Dialog><div className="p-6 space-y-4" /></Dialog>
    </RecordPage>
  );
}
