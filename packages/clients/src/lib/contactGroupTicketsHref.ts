/**
 * The ticket list showing every ticket shared with a contact group. The `where` text is written out
 * because this package does not depend on tickets; a server test keeps it equal to `encodeTicketWhere`.
 * The list hides closed tickets and inactive boards and folds bundled children by default, so all
 * three are switched off. `boardFilterState=all` also keeps the list from opening on the board the
 * user was last on.
 */
export function contactGroupTicketsHref(groupId: string): string {
  const where = encodeURIComponent(`v1:contact_group_id:in:${groupId}`);
  return `/msp/tickets?where=${where}&statusId=all&boardFilterState=all&bundleView=individual`;
}
