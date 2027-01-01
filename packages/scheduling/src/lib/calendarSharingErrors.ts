// Older action responses contain only the English reason.
const sharingErrors = new Map([
  ['A calendar needs at least one member who can manage it.', 'groupCalendars.errors.managerRequired'],
  ['Invalid share recipient.', 'groupCalendars.errors.invalidRecipient'],
  ['Invalid access level for this calendar.', 'groupCalendars.errors.invalidAccess'],
  ['Each user or team can only be listed once.', 'groupCalendars.errors.duplicateMember'],
  ['Calendars can only be shared with MSP users.', 'groupCalendars.errors.internalOnly'],
  ['One or more teams could not be found.', 'groupCalendars.errors.teamNotFound'],
  ['You cannot share a calendar with its owner.', 'groupCalendars.errors.owner'],
  ['Calendar not found.', 'groupCalendars.errors.notFound'],
  ['Calendar name is required.', 'groupCalendars.errors.nameRequired'],
  ['Failed to load calendar members.', 'groupCalendars.errors.loadMembers'],
  ['Failed to load users.', 'groupCalendars.errors.users'],
  ['Failed to load calendar sharing.', 'sharing.errors.load'],
  ['Failed to save calendar sharing.', 'sharing.errors.save'],
  ['Failed to create calendar.', 'groupCalendars.errors.create'],
  ['Failed to update calendar.', 'groupCalendars.errors.update'],
  ['Failed to save calendar members.', 'groupCalendars.errors.saveMembers'],
  ['Failed to archive calendar.', 'groupCalendars.errors.archive'],
  ['Failed to restore calendar.', 'groupCalendars.errors.restore'],
  ['Permission denied to view schedules.', 'groupCalendars.errors.view'],
  ['Permission denied: shared calendars are only available to MSP users.', 'groupCalendars.errors.mspOnly'],
  ["Permission denied to manage another user's calendar sharing.", 'groupCalendars.errors.otherUser'],
  ['Permission denied to manage this calendar.', 'groupCalendars.errors.permission'],
]);

export function calendarSharingErrorKey(error: string) {
  return sharingErrors.get(error);
}
