import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../..');

const files = [
  'packages/integrations/src/services/email/providers/GmailAdapter.ts',
  'server/src/services/email/providers/GmailAdapter.ts',
  'shared/services/email/providers/GmailAdapter.ts',
  'packages/integrations/src/services/email/EmailProviderService.ts',
  'server/src/services/email/EmailProviderService.ts',
];

// A log call whose argument is the config object itself (not a property of it, not a projection).
const RAW_CONFIG_ARGUMENT =
  /(?:console\.\w+|logger\.\w+|this\.log)\((?:[^()]*,\s*)?(?:\w+\??\.)*(?:vendorConfig|provider_config)\s*[,)]/;

describe('source guard: provider config is never a raw log argument', () => {
  it.each(files)('%s', (file) => {
    expect(readFileSync(path.join(repoRoot, file), 'utf8')).not.toMatch(RAW_CONFIG_ARGUMENT);
  });
});
