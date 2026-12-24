import TicketListSkeleton from '@alga-psa/tickets/components/TicketListSkeleton';

export default function TicketsLoading() {
  return (
    <div id="tickets-page-container" className="bg-[rgb(var(--color-app-ground))] px-page-edge pt-page-top pb-page-edge">
      <TicketListSkeleton />
    </div>
  );
}
