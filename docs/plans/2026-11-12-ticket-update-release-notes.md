# Ticket update release notes

## API changes

- `PUT /api/v1/tickets/{id}` returns HTTP 400 when the payload includes `entered_at`. Supply the original opening time with `POST /api/v1/tickets` when creating a historical ticket.
- `PUT /api/v1/tickets/{id}` returns HTTP 400 when the payload includes `assigned_team_id`. Use `PUT /api/v1/tickets/{id}/team` to assign a team or `DELETE /api/v1/tickets/{id}/team` to remove it.
- MSP callers can set or clear `contact_group_id` through the generic update. The contact group must belong to the ticket's resulting client.
