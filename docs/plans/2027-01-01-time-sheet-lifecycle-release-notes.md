# Time sheets: submitting, reopening and approving

Time sheet approval now follows one set of rules in the time sheets screens and in the API.

- **Empty sheets cannot be submitted.** A time sheet needs at least one time entry before it
  can go to an approver.
- **Resubmitting sends every entry back for review.** When a sheet you reopened or that had
  changes requested is submitted again, all of its entries are submitted with it.
- **Approved entries stay locked on a reopened sheet.** Reopening a sheet does not make its
  approved entries editable again. Reopening a sheet that already has invoiced time is not
  allowed.
- **Reversing an approval and acting for someone else need stronger API rights.** Reversing
  an approval needs the `time_sheet:reverse` right. Working on another person's time sheet
  through the API needs the right to approve or manage time sheets, plus either access to
  everyone's time sheets or being that person's manager.
- **Reject takes a note only.** `POST /api/v1/time-sheets/{id}/reject` accepts a `notes` text
  and nothing else. It asks the submitter for changes; it no longer accepts the general
  time sheet update fields.
- **Bulk now approves.** `POST /api/v1/time-sheets/bulk` used to list time sheets. It now
  approves up to 50 submitted time sheets and reports the result for each sheet.
- **Submitting needs the `time_sheet:submit` right,** as the time sheets screens already
  required.
- **Approving your own time.** You can approve your own time only when no other active
  internal user is able to approve it. The approval is recorded in the time sheet history as
  self-approved. In every other case someone else has to approve it.
- **Saving a time entry no longer sets its status.** A save may repeat the entry's current
  status (`DRAFT` for a new entry) and it is ignored; any other status is refused. Approval
  happens only through the approval actions.
