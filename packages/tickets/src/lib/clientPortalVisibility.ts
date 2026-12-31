// Moved to @alga-psa/authorization (portal/visibility). Kept as a re-export so
// existing importers keep working; new code should import from the new home.
export {
  applyTicketVisibilityFilter,
  ticketMatchesVisibility,
  type ContactVisibilityContext,
  type TicketVisibilityRecord,
} from '@alga-psa/authorization/portal/visibility';
