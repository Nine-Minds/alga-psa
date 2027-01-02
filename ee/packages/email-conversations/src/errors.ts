const messages = {
  EMAIL_RECIPIENTS_INVALID: 'Enter explicit To and Cc recipients.',
  EMAIL_BODY_INVALID: 'Enter a valid email body.',
  EMAIL_SUBJECT_INVALID: 'Enter a valid email subject.',
  EMAIL_MAILBOX_UNAVAILABLE: 'The selected mailbox is unavailable.',
  EMAIL_MAILBOX_CANNOT_SEND: 'The selected mailbox cannot send email.',
  EMAIL_MAILBOX_CANNOT_RECEIVE: 'Connect an inbound provider for the selected mailbox.',
  EMAIL_MAILBOX_RECEIVE_ADDRESS_MISMATCH: 'The inbound provider receives a different mailbox address.',
  EMAIL_REPLY_MATCHER_UNAVAILABLE: 'Email conversation reply matching is unavailable.',
  EMAIL_CORRESPONDENT_INVALID: 'Enter a valid correspondent email address.',
  EMAIL_SEND_NOT_RETRYABLE: 'This email is not waiting for a decision.',
  EMAIL_DUPLICATE_WARNING_REQUIRED: 'Confirm that the recipients may receive this email twice.',
  EMAIL_MAILBOX_CHANGED: 'The mailbox settings changed since this email was reviewed.',
  EMAIL_HELD_SOURCE_FORBIDDEN: 'Permission denied.',
  EMAIL_HELD_SOURCE_UNAVAILABLE: 'The held message is unavailable.',
  EMAIL_HELD_SENDER_UNAUTHENTICATED: 'The sender did not authenticate.',
  EMAIL_HELD_DESTINATION_UNAVAILABLE: 'The destination conversation is unavailable.',
  EMAIL_HELD_REPLY_RESOLVED: 'The held reply has already been resolved.',
  EMAIL_HELD_IDENTITY_CONFLICT: 'A different message has this email identity.',
  EMAIL_HELD_RELEASE_FAILED: 'The held reply could not be released.',
  EMAIL_HELD_SOURCE_CORRUPT: 'The held message failed verification.',
} as const;

export class EmailConversationError extends Error {
  constructor(public readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'EmailConversationError';
  }
}
