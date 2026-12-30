# Microsoft Teams Meetings Setup

This is the browser-served copy of the Teams meetings runbook.

Canonical source:

- `docs/integrations/teams-meetings-setup.md`

## Quick setup

1. Grant Microsoft Graph application permissions `Calendars.ReadWrite`, `OnlineMeetings.ReadWrite.All`, `OnlineMeetingRecording.Read.All`, and `OnlineMeetingTranscript.Read.All`.
2. Scope `Calendars.ReadWrite` to the organizer mailbox with Exchange Application Access Policy or Exchange RBAC for Applications.
3. Create a Teams Application Access Policy for the organizer account.
4. In the Teams admin center, open `Meetings > Meeting settings > Transcript API access`. Turn on `Microsoft Graph access`, then select `Configure` and turn on `Include speaker attribution`. Both are off by default.
5. Save the organizer UPN in `Settings -> Integrations -> Microsoft Teams`.
6. Run Teams diagnostics after policy propagation. Microsoft says Teams policy changes can take up to 30 minutes to affect Graph calls.

Recording and transcript APIs are protected/metered Microsoft Graph APIs. Complete any Microsoft approval flow required for production tenants before enabling artifact capture.

## Exchange mailbox scope example

```powershell
Connect-ExchangeOnline

$appId = "<your-app-registration-client-id>"
$organizerUpn = "scheduling@acme.com"

New-ApplicationAccessPolicy `
  -AppId $appId `
  -PolicyScopeGroupId "Alga-Teams-Meeting-Organizers@acme.com" `
  -AccessRight RestrictAccess `
  -Description "Restrict AlgaPSA calendar access to Teams meeting organizer mailboxes"

Test-ApplicationAccessPolicy `
  -Identity $organizerUpn `
  -AppId $appId
```

Teams Application Access Policy does not scope calendar access; mailbox scoping is configured in Exchange.

## Teams Application Access Policy example

```powershell
Connect-MicrosoftTeams

$appId = "<your-app-registration-client-id>"
$organizerUpn = "scheduling@acme.com"
$organizerObjectId = (Get-CsOnlineUser -Identity $organizerUpn).ExternalDirectoryObjectId

New-CsApplicationAccessPolicy `
  -Identity "Alga-Appointment-Meetings" `
  -AppIds $appId `
  -Description "Allow AlgaPSA to create appointment meetings"

Grant-CsApplicationAccessPolicy `
  -PolicyName "Alga-Appointment-Meetings" `
  -Identity $organizerObjectId
```

## Transcript access example

```powershell
Connect-MicrosoftTeams

Set-CsTeamsMeetingConfiguration -EnableGraphTranscriptAccess $true -EnableAttributedTranscripts $true -Identity Global
```

Without `Microsoft Graph access`, Microsoft refuses every transcript and AlgaPSA saves only recordings. Without `Include speaker attribution`, transcripts are saved without speaker names.

## References

- Transcript API access: https://learn.microsoft.com/en-us/microsoftteams/meeting-transcript-api-access
- Microsoft Graph events: https://learn.microsoft.com/en-us/graph/api/user-post-events
- Microsoft Graph online meetings: https://learn.microsoft.com/en-us/graph/api/application-post-onlinemeetings
- Application Access Policy: https://learn.microsoft.com/en-us/graph/cloud-communication-online-meeting-application-access-policy
- Exchange Application Access Policy: https://learn.microsoft.com/en-us/graph/auth-limit-mailbox-access
