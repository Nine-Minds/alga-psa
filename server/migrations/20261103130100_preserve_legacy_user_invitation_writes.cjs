const { installUserInvitationEmailCompatibility } = require('./utils/userInvitationEmailCompatibility.cjs');

// Repair databases that already recorded the normalization migration.
exports.up = installUserInvitationEmailCompatibility;

// Application rollback still needs the insert bridge and the required key.
exports.down = installUserInvitationEmailCompatibility;
