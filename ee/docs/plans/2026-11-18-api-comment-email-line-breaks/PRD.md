# Preserve line breaks in API ticket comment emails

A ticket comment submitted as plain text can contain a greeting, a blank line and a numbered list. Alga stores those line breaks. Its HTML formatter wraps the text in one paragraph, where email clients collapse newlines to spaces. The notification sender also collapses whitespace when producing the plain-text alternative.

Preserve each authored line break in the HTML email, the plain-text alternative and the API's derived comment HTML. Treat LF, CRLF and CR as one break each. Keep markup in plain-text comments literal, preserve existing rich-text behavior, and keep the stored note and request format intact. This is a rendering change and requires no data migration.

A reply with a blank line after the greeting and two numbered lines must show that spacing in both parts of the notification. The ticket API must return HTML that displays the same line breaks.
