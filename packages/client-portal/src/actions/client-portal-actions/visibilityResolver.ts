// Shim: the portal-visibility layer lives in @alga-psa/authorization.
export {
  applyTicketVisibilityFilter,
  ticketMatchesVisibility,
  type ContactVisibilityContext,
} from '@alga-psa/authorization/portal/visibility';
export { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
