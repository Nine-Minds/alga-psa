// Fails when a Next production build still registers one of the removed, unused
// registration or sign-up actions.
//
// Run: node scripts/guard-retired-server-actions.mjs <nextDir>
// Exit 0: none found. Exit 1: found. Exit 2: the manifest cannot be checked.

import fs from 'node:fs/promises';
import path from 'node:path';

const RETIRED_NAMES = new Set([
  'initiateRegistration',
  'verifyContactEmail',
  'getUserClientIdForRegistration',
  'registerUser',
  'verifyRegisterUser',
]);
const RETIRED_FILES = ['registrationHelpers.ts', 'registrationActions.ts'];
const PREFIX = '[retired-server-actions-guard]';

function unusable(message) {
  console.error(`${PREFIX} ${message}`);
  process.exit(2);
}

const nextDir = process.argv[2] ?? 'server/.next';
const manifestPath = path.join(nextDir, 'server', 'server-reference-manifest.json');

let manifest;
try {
  manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
} catch (error) {
  unusable(`Cannot read ${manifestPath}: ${error.message}`);
}

// Either runtime map may be empty; both being empty means the format changed.
const entries = ['node', 'edge'].flatMap((runtime) => Object.values(manifest?.[runtime] ?? {}));
if (entries.length === 0) unusable(`No server action entries in ${manifestPath}`);

const unrecognized = entries.filter(
  (entry) => typeof entry?.exportedName !== 'string' || typeof entry?.filename !== 'string',
);
if (unrecognized.length > 0) {
  unusable(`${unrecognized.length} of ${entries.length} entries lack exportedName or filename in ${manifestPath}`);
}

const found = entries.filter(
  ({ exportedName, filename }) =>
    RETIRED_NAMES.has(exportedName) || RETIRED_FILES.some((file) => filename.endsWith(file)),
);

if (found.length > 0) {
  console.error(`${PREFIX} ${found.length} of ${entries.length} entries match removed actions:`);
  for (const { exportedName, filename } of found) console.error(`${PREFIX}   ${exportedName} (${filename})`);
  process.exit(1);
}

console.log(`${PREFIX} OK: 0 of ${entries.length} entries match removed actions.`);
