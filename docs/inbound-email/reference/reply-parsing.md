# Reply Parsing and Outbound Markers

This reference outlines how inbound replies are parsed and how outbound notifications are prepared so that only the new message content is stored as a ticket comment.

## Outbound Markers

Every notification sent through `sendEventEmail` now includes reply-friendly markers:

- A hidden preheader `<div data-alga-preheader>` holding the first two visible lines of the rendered body (about 140 characters, cut at a word boundary, HTML-escaped; omitted when the body is empty). Mail clients use the first text of an HTML email as the inbox preview, so this keeps the preview showing the notification's content instead of the reply token or the boundary banner.
- A hidden, textless `<div>` element with `data-alga-reply-token`, `data-alga-ticket-id`, and related attributes so the parser can recover the originating entity, followed by a textless boundary `<div>`. These carry their data only in attributes and still come before all template content.
- A visible `--- Please reply above this line ---` banner. In the HTML part it is rendered **below** the message body; in the plain-text part it stays above the body.
- Plain-text footers (`[ALGA-REPLY-TOKEN …]`, `ALGA-TICKET-ID:…`, etc.) appended to the text version to cover clients that strip HTML elements.

For full-document HTML templates, the hidden block (preheader, token, boundary, in that order) is inserted immediately after `<body …>` and the banner immediately before the closing `</body>`, so nothing is emitted after `</html>`. Template fragments get the hidden block prepended and the banner appended.

Replies still resolve without visible token text: the parser merges tokens from the HTML `data-*` attributes with the plain-text `[ALGA-REPLY-TOKEN …]` lines, and the inbound workflow falls back to `In-Reply-To`/`References`/thread id. An HTML-only reply whose client strips `data-*` attributes resolves by threading headers alone.

When a corresponding event provides a `replyContext`, a conversation token is generated, persisted to the `email_reply_tokens` table, and embedded into the outbound email. Tokens capture:

- `ticketId` or `projectId`
- Optional `commentId` (for comment notifications)
- Optional `threadId` for threading hints

The `email_reply_tokens` table keeps the mapping so the inbound workflow can resolve replies even if subjects or threading headers change.

## Parser Heuristics

`shared/lib/email/replyParser.ts` applies a layered set of heuristics:

1. **Preheader removal** – strips `data-alga-preheader` elements (nested-safe) before token extraction and trimming, so a reply that lost the boundary does not inherit the preview excerpt as comment text. Emails sent with the older layout (token text inside the hidden div, banner at the top) still parse unchanged.
2. **Explicit boundary** – trims at `--- Please reply above this line ---` or localized variants.
3. **Token stripping** – removes `[ALGA-REPLY-TOKEN …]` and ID footers from the sanitized body.
4. **Provider headers** – recognises Gmail (`On … wrote:`), Outlook quoting, Microsoft Graph forwarded headers, and drops quoted history. The parser cuts only where the shape really is provider history, so it does not delete text the customer wrote:
   - **Wrapped Gmail attributions.** Gmail can fold a long `On <date> <Name> <addr> wrote:` line over two or three lines. The parser accepts it only when the `On …` part carries a date or time, the sender's address sits directly before `wrote:`, and the quoted previous message runs from there to the end of the message or to a signature.
   - **Replying to your own reply.** If an `On … wrote:` line is followed by a `>`-quoted run and then more authored text, the customer is answering inline. The parser keeps the attribution and the answer below it, and drops only the quoted run.
   - **Pasted evidence above the boundary.** Above the explicit Alga boundary, the parser preserves quotations and Outlook-style `From:`/`Sent:` blocks that carry no provider attribution with a sender address. This covers pasted error output, forwarded reports and localized quotations (`a écrit`, `escribió`, `schrieb`), along with any instructions written below them. A line such as "Here is what the deployment script wrote:" is not treated as a reply header.
   - **HTML marker boundary** (`html-marker-boundary`). Some clients quote in plain `<div>`s, which gives the HTML part no attribute or `<blockquote>` to cut at. Older notifications also carry the hidden token and banner as ordinary nodes. In both cases the HTML is cut at the earliest Alga marker, but only when the text part shows that everything after that marker is quoted history. When that is unclear, both renditions are kept.
5. **Quote filtering** – skips `>` prefixed lines while still allowing inline responses after quoted blocks.
6. **Signature trimming** – strips common signatures (`Thanks,`, `Best regards,`, `Sent from …`) within the trailing 12 lines.
7. **Fallback** – if everything is removed the original body is retained and flagged as low confidence.

The parser returns:

- Sanitized text/html
- Applied heuristics and warnings
- Extracted token metadata (conversation token, ticket/comment/project identifiers)
- Confidence level (`high`, `medium`, `low`)

Fixtures under `server/src/lib/email/__fixtures__/` cover Gmail top-posting, Outlook inline replies, forwarded chains, and signature-heavy responses. Vitest inline snapshots describe the sanitized output for each scenario.

## Inbound Workflow Integration

The workflow stores the parser result (`metadata.parser`) alongside the comment. When a reply arrives:

- If a conversation token is present, `find_ticket_by_reply_token` resolves the target ticket/comment before consulting threading headers.
- Low-confidence parses log a warning and include truncated raw bodies in the comment metadata for operator review.
- **A successful parse owns the stored body.** The in-app processor (`processInboundEmailInApp.ts`) and the workflow email actions (`registerEmailWorkflowActions.ts`, `emailNodes.ts`) make this decision with one helper, `shared/services/email/inboundReplyBody.ts`. If the parser rejects its own HTML trim, it returns `sanitizedHtml: undefined`, and the comment is built from `sanitizedText`. The original HTML is never used in that case. Reviving it used to bring back the quoted history, hidden reply tokens and duplicate signatures the parser had just removed. The raw body is used only when parsing threw and there is no parse result.
- **Empty replies are suppressed, attachment-only replies are not.** A reply with no text above the boundary once tokens and banners are stripped creates no comment, in both the in-app and workflow paths. A reply that carries attachments, or authored media in its HTML, still creates a comment and updates the ticket's response state.
- The rule applies to newly processed messages. Comments stored earlier are not rewritten.
- Attachments are processed exactly as before; trimming only affects the comment body.

## Provider Notes

| Provider | Behaviours handled | Key heuristics |
|----------|-------------------|----------------|
| Gmail    | Top-posted replies with `On … wrote:` headers, inline quoting, Mail API quoting markers | Boundary split, provider header detection, quote filtering |
| Outlook / Exchange | Prefixed `>` quoting, `_` separators, mobile signatures (`Sent from Outlook`) | Quote filtering, signature trimming |
| Microsoft Graph | Forwarded chains (`Forwarded message`), multilingual headers (`Envoyé :`, `De :`) | Localised header detection, forwarded header breakpoints |

These behaviours inform the regex lists in the parser so new providers can be added without rewriting workflow logic. Adjustments for additional locales can be made via `ReplyParserConfig` (see `getDefaultReplyParserConfig`).

## Configuration Surface

`getDefaultReplyParserConfig()` exposes the defaults. Consumers can supply overrides (alternate delimiter text, custom signature markers, etc.) when invoking the parser through `parse_email_reply`.

## Data Model Summary

```
email_reply_tokens
  tenant UUID (PK part)
  token TEXT (PK part)
  ticket_id UUID NULL
  project_id UUID NULL
  comment_id UUID NULL
  entity_type TEXT DEFAULT 'ticket'
  metadata JSONB
  template TEXT
  recipient_email TEXT
  created_at TIMESTAMP WITH TIME ZONE
  expires_at TIMESTAMP WITH TIME ZONE NULL
```

Rows expire manually (retention policy TBD). The workflow uses the mapping purely to locate the target record on inbound replies.
