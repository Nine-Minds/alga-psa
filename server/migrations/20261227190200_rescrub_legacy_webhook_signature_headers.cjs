// Revisit Boolean-only rows even when the original migration was already applied.
// The shared backfill skips rows with a recorded signature-header policy on retry.
module.exports = require('./20261227190100_scrub_inbound_delivery_credentials.cjs');
