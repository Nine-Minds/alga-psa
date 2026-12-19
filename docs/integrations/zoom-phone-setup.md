# Set up Zoom Phone

Use one Server-to-Server OAuth app per Zoom account. You need Zoom Phone, permission to manage account apps in Zoom Marketplace, and system settings access in an AlgaPSA Enterprise tenant with the Pro telephony entitlement. The Alga endpoint must be reachable from Zoom over HTTPS.

## 1. Create the Zoom app

1. In [Zoom App Marketplace](https://marketplace.zoom.us/), open **Develop → Build App** and choose **Server-to-Server OAuth**. Name the app and complete the required contact information.
2. Save the account ID, client ID and client secret from App Credentials. In Feature, locate the webhook **Secret Token**. The webhook token and OAuth client secret serve different purposes. Keep both private.
3. Grant these account-level read scopes for the [Phone API](https://developers.zoom.us/docs/api/phone/) and [Phone events](https://developers.zoom.us/docs/api/phone/events/).

| Scope | Used for |
| --- | --- |
| `phone:read:list_users:admin` | Connection test and extension mapping |
| `phone:read:list_call_logs:admin` | Call history |
| `phone:read:call_log:admin` | Call element details |
| `phone:read:call:admin` | Ringing and completed call events |
| `phone:read:voicemail:admin` | Voicemail audio and transcripts |
| `phone:read:call_recording:admin` | Call recordings |
| `phone:read:recording_transcript:admin` | Recording transcripts |

4. Activate the OAuth app so Alga can request an account token. Follow Zoom's [Server-to-Server OAuth guide](https://developers.zoom.us/docs/internal-apps/s2s-oauth/) if activation is unavailable.

## 2. Connect AlgaPSA

In **Settings → Integrations → Communication → Telephony**, configure **Zoom Phone**. Enter all four values and choose **Test**. This checks token issuance and phone user access. Select **Connect** to save the credentials and load extensions. Alga stores secrets in the tenant secret store. When rotating one secret, leave the unchanged secret blank and choose **Save**.

Copy the event notification URL shown on the card. It ends in `/api/telephony/zoom-phone/{tenantSlug}/events`. Use the URL from the correct tenant.

## 3. Subscribe to events

In the Zoom app's Feature settings, enable Event Subscriptions, add an account-wide subscription and paste the event URL. Select **Validate**. Subscribe to the following events, save the subscription and make sure the app remains active.

| Purpose | Events |
| --- | --- |
| Call history | `phone.callee_call_element_completed`, `phone.caller_call_element_completed` |
| Incoming call card | `phone.callee_ringing`, `phone.callee_answered`, `phone.callee_missed`, `phone.callee_ended` |
| Voicemail | `phone.voicemail_received`, `phone.voicemail_transcript_completed` |
| Recordings | `phone.recording_completed`, `phone.recording_transcript_completed` |

Keep the endpoint reachable for automatic revalidation. Validation failures usually mean an incorrect webhook token, a wrong tenant URL, or server clock drift of more than five minutes. If Test reports missing scopes, check the phone user scope and reactivate the app after changing permissions.

## 4. Choose ticket policies and verify

- The call and voicemail ticket switches are independent and off by default. Set a default board, an open ticket status and a priority. A matched voicemail can create a ticket with the audio attached. The audio document is private. Transcripts appear as internal comments, even when they arrive before the audio. Unlinking the ticket prevents automatic creation of a replacement on later deliveries. Calls without a confident match remain in **Interactions → Calls** for manual attribution.
- Moving a ticket to another client hides the original voicemail and transcript on that ticket, including in the client portal. Anyone who can read the call and its documents can still open them from the original client's interaction. Editing a call's notes or title, or attaching a document, keeps that interaction with its original client during a transfer.
- Changing the client on a call's interaction hides its recordings and transcripts there, and the interaction says so. Set the original client back to see them again.
- A call started from a ticket is filed on that ticket, even when the number is unknown or shared. It is not filed when the number belongs only to other clients, and a message says so when you click.
- A call stays with the client its number matches. If a technician picks a different client on the incoming call card, the ticket, notes and time are saved for that client, but the call is not linked to the ticket. The technician sees a message saying so.
- Zoom can send a recording or voicemail before it confirms the corresponding leg of a transferred call. Alga holds that media privately until it can verify the caller and client, and deletes it after 7 days if it cannot. Files over 200 MB are not stored.
- Calls between colleagues are not logged, and neither are their voicemails and recordings. They have no client to attribute.
- Alga matches Zoom user emails to active internal users on connection and daily. An unmapped extension still logs completed calls. Install the Zoom desktop client to use the Zoom Phone link beside a phone number. The number itself opens the default dialer.
- With a known contact, check a call and a voicemail in **Interactions → Calls**. Verify playback from the ticket and check for a transcript if enabled in Zoom. A successful Test alone does not verify event delivery or media permissions.

To stop ingestion, select **Disconnect** and disable the subscription in Zoom. Disconnect removes the saved credentials. Existing interactions, tickets and files remain available.
