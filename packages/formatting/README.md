# Rich-text formatting

Use `convertBlockContentToHTML` and `convertBlockContentToMarkdown` for
BlockNote arrays or ProseMirror documents, including their serialized JSON
forms. `formatBlockNoteContent` produces both renditions and normalizes HTML
paragraph spacing for email.

The renderers preserve table cells, headers, spans and alignment; nested lists;
completed tasks; quotes; expanded toggles; code; and dividers. Tables include
inline borders and padding for email clients. Code tokens are joined without
inserting extra line breaks, and authored line breaks are retained.

HTML text and attributes are escaped, and links and images use the shared
URL-scheme restrictions. The renderer does not authorize recipients or
documents. Email callers retain responsibility for their existing visibility,
attachment and inline-image handling.

Server-side PDF and preview callers must isolate resource loading using
`prepareHtmlForIsolatedRendering` and `configureIsolatedPage` from
`@alga-psa/core/rendering/isolatedRendering` before rendering generated
HTML in a browser.
