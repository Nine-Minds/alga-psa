# Plan: show files on main-conversation messages in All activity

Card `08fc372b-061f-4359-afb9-b4ace35e8627`, ticket alga-2026-0003919. Follow-up to PR #5236.

Everything below was found by reading the code at `76b2672ff6`. No test or browser check has been run for this plan.
Paths starting `conversations/` are under `packages/conversations/src/`, `tickets/` under `packages/tickets/src/`.

## Starting point

- PR #5236 (`9955a71a53`) and PR #5229 (`a91ca66ec6`) are merged, on `origin/main` (`54e31f1ad3`) and in this branch.
- The branch is 2 commits behind `origin/main`. Those commits do not touch tickets, conversations, documents or `shared`. Merge main before implementing.
- **The reported symptom has changed.** It was seen at `66021bc7f1`, when All activity printed plain text only. `f0d44dad91` (now in this branch) renders the message body through `RichTextViewer`.

## Root cause

Main messages can carry files in two ways. All activity lists neither.

| | Uploaded in the ticket composer | Protected file shared into the main conversation |
|---|---|---|
| Stored as | Document, `ticket_comment_attachments` row, and a block in the note holding the URL and name | `conversation_files` row owned by the ticket, linked by `conversation_lineage` with a null destination conversation |
| All activity today | The body should now show an icon and name with no link. The file list is empty. | **Missing entirely** |
| Main conversation today | The same body viewer: name, no link | Linked in `TicketMessageSharing` |

1. `tickets/lib/conversations/ticketConversationActivity.ts:91-92` drops every row with a null `conversationId` before looking up files. Line 94 then returns `[]`.
2. `messageFiles` (`tickets/lib/conversations/conversationView.ts:44-94`) could not serve them anyway: it matches on conversation id (55, 60, 65) and on `owner_type: 'conversation'` (75).
3. **Missing shared files: confirmed from code.** Main copies use a different owner type (`conversations/shareFiles.ts:18-22`), and `ActivityEntries` has no other source of files (`tickets/components/ticket/TicketConversationNavigator.tsx:701-702`). A share posted without text leaves nothing to show.

### File names already reach readers who cannot open the file

The activity query checks the comment's audience, not document permission. It returns `note` and `markdownContent` unchanged (`ticketConversationActivity.ts:83-95`), and an uploaded file's name is in the note. A user with ticket read but no document access therefore receives the name today. Checking only the new list would not meet the card's rule, so the body must be filtered too.

## Existing rules to reuse

| Files | List | Download |
|---|---|---|
| Uploaded | `authorizeNativeShareFile`, `listNativeShareFiles` (`conversations/nativeShareFiles.ts:15-64`): active internal user, product scope, `document:read` or `ticket_attachment:read` with a ticket association, then `authorizeAndRedactDocuments` | `/api/documents/download/{fileId}`: `canReadDocument` (`packages/documents/src/lib/documentPermissions.ts:27`), then `authorizeAndRedactDocuments` |
| Shared, protected | `listConversationShareDetails` (`conversations/shareLineage.ts:97-113`), which the main conversation uses. It re-reads the message audience and calls `resolveReadableFile` for each file. | `/api/conversation-files/{fileId}`: the same `resolveReadableFile` (`conversations/files/access.ts:29`) |

`authorizeAndRedactDocuments` also applies the comment-attachment audience rules (`shared/lib/ticketCommentAttachments.ts:219`). No new permission rule is needed.

## Changes

1. **`conversations/nativeShareFiles.ts`**: move the checks in `authorizeNativeShareFile` into a batched function that takes many documents: one user and permission lookup, one `authorizeAndRedactDocuments` call, one `external_files` read. The existing single-file and list functions call it, so sharing and All activity keep one rule. Preserve the `alga_artifact` exclusion.

2. **New `tickets/lib/conversations/mainMessageFiles.ts`**, given only main rows that passed the audience and reply-token filters:
   - Uploaded files: attached rows for those comments, plus documents named by upload URLs in the note or markdown (`commentAttachmentFileIds`). The second source covers older messages that have no attachment row.
   - Shared files: `listConversationShareDetails`, using only `.files`. Send ids in chunks of `CONVERSATION_SHARE_READ_BATCH_SIZE` (100), because a larger request returns `{}` without an error.
   - Return the readable files and a filtered body for each comment.

3. **Body filtering, on the server:**
   - Unreadable, deleted or unresolvable file: remove its block, link or markdown reference, including name, caption and URL.
   - Readable file, video or audio block: remove it from the body and list it, so the name appears once.
   - Readable image: keep it inline and do not list it again.
   - Return `markdownContent: null` when `note` is present. The client only uses it as a fallback, and it can repeat the name.
   - Handle BlockNote, ProseMirror, markdown and HTML bodies. If a body names an unreadable file and cannot be parsed, omit the body.
   - Never write the filtered body back to the database.

4. **`ticketConversationActivity.ts`**: call the helper for main rows, keep `messageFiles` for named rows, and update the comment on line 20. Skip file work for the single-message anchor check (`mainCommentId`), which only needs to know whether the message is readable.

5. **`TicketConversationFile` and `ConversationFileList.tsx`**: add an optional `source: 'document'`. The list uses `/api/documents/download/` for it and `/api/conversation-files/` otherwise. `ActivityEntries` already renders this list, so its markup does not change.

The main conversation, the REST API and the database schema do not change.

## Decision for review

The main conversation lists shared files only while the capability admits `start` (`tickets/actions/ticketConversationDraftActions.ts:87-94`). All activity and the download route also work in `serve`, when rollout is off but conversations exist. **Proposed:** require `start` for shared main files, so All activity never lists one that the main conversation hides. The cost is that they disappear from both places when rollout is turned off.

## Tests

Write each test first and confirm it fails for the expected reason.

**Integration**, `server/src/test/integration/ticketConversationsEngine.integration.test.ts`, beside the All activity file test (line 4334). `createUser` grants ticket permissions only, so readers who should open documents need `document:read` or `ticket_attachment:read` added.

- **(a) Attachment-only main message:** a note with one file block lists the file once with id, name, size and `source: 'document'`, and has no file block left in the body. The download route returns the bytes.
- **(b) Protected file shared into main:** share from a private named conversation, post with an empty body, consume the draft. The copy is listed and downloads. A seat technician who can read the main message sees the copy, but not the source message or its file id.
- **(c) Reader without access:** the message is visible, but the whole serialized response contains neither file name nor file id, and a direct download is refused. Cover:
  - ticket read without document access;
  - a seat technician and an internal-only main message;
  - a seat technician of another client, and a user of another tenant;
  - names in a file block, image, caption, link and `markdownContent`.
- **Regressions:** named messages' files are unchanged; more than 100 main messages still list shared files; a removed attachment and a deleted message list nothing; with rollout off, shared main files are not listed; existing share tests still pass after the refactor.

**Component**, `TicketConversationNavigator.test.tsx`: each source gets the correct link, and an attachment-only main message shows one link and no body. `ConversationMessageBody.test.tsx` must still pass, including inline images.

**Live browser check, for the human review step (PHR)**, on a build verified with `alga-workspace-source check`:
1. Before the change, record what an attachment-only main message shows in All activity. This settles the changed symptom.
2. After it, post one through the ticket composer. Confirm the name and size appear once, then download and compare checksums.
3. Repeat with a protected file shared into main.
4. Sign in as the reader without document access. Confirm the name is absent from the page and the network response, and that the direct URL is refused.

## Risks

- **#5229** added `authorType` to the activity entry and the AI label in `ActivityEntries`. Keep both.
- **#5252** (open, Synthesize) edits `TicketConversationNavigator.tsx` and its test. This plan avoids the component; expect a small conflict in the test file.
- **Body filtering is the riskiest part.** Too little leaks a name; too much removes a user's text. Text an author typed by hand that happens to match a file name is kept.
- **Long tickets:** uploaded files are checked in one batch. Shared files are still checked one at a time, as in the main conversation.
- **Import boundary:** `nativeShareFiles` is loaded dynamically today to keep storage code out of the server entry point. Keep it that way.

## Out of scope

The main conversation itself shows an uploaded file's name to a reader without document access, because it renders the unfiltered note. This card does not change that view. It needs its own card if the name should be hidden there too.
