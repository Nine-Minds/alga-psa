// Lints probe source through the real root eslint.config.js. A later flat-config
// block that sets `no-restricted-imports` replaces the earlier options for the
// files both match, so only the resolved config shows what is enforced.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: path.join(ROOT, 'eslint.config.js') });

const OPERATOR = 'Operator Stripe credentials are forbidden';
const BARREL = 'not the /actions barrel';
const PROBE = [
  "import { getOperatorStripeSecretKey } from '@ee/lib/payments/operatorStripeConfig';",
  "import { getClients } from '@alga-psa/clients/actions';",
  'export const probe = [getOperatorStripeSecretKey, getClients];',
].join('\n');

async function restrictions(filePath) {
  const [result] = await eslint.lintText(PROBE, { filePath: path.join(ROOT, filePath) });
  const messages = result.messages
    .filter((message) => message.ruleId === 'no-restricted-imports' && message.severity === 2)
    .map((message) => message.message);
  return {
    operator: messages.some((message) => message.includes(OPERATOR)),
    barrel: messages.some((message) => message.includes(BARREL)),
  };
}

describe('operatorStripeConfig import restriction', () => {
  // Both restrictions apply.
  for (const filePath of [
    'server/src/app/layout.tsx',
    'server/src/app/msp/layout.tsx',
    'server/src/app/msp/MspLayoutClient.tsx',
    'server/src/app/msp/settings/page.tsx',
    'server/src/app/msp/settings/integrations/page.tsx',
  ]) {
    it(`rejects the operator and barrel imports in ${filePath}`, async () => {
      assert.deepEqual(await restrictions(filePath), { operator: true, barrel: true });
    });
  }

  for (const filePath of [
    'server/src/app/msp/dashboard/page.tsx',
    'server/src/lib/actions/probe.ts',
    'ee/server/src/lib/actions/probe.ts',
    'ee/server/src/lib/actions/payment-actions.ts',
  ]) {
    it(`rejects the operator import in ${filePath}`, async () => {
      assert.equal((await restrictions(filePath)).operator, true);
    });
  }

  for (const filePath of [
    'server/src/components/settings/probe.tsx',
    'server/src/components/layout/probe.tsx',
    'packages/clients/src/actions/probe.ts',
    'packages/billing/src/components/probe.tsx',
  ]) {
    it(`keeps the barrel restriction in ${filePath}`, async () => {
      assert.equal((await restrictions(filePath)).barrel, true);
    });
  }

  for (const filePath of [
    'ee/server/src/lib/actions/applianceLicenseActions.ts',
    'ee/server/src/lib/stripe/StripeService.ts',
    'ee/server/src/lib/applianceConsole/stripeBilling.ts',
  ]) {
    it(`allows the operator caller ${filePath}`, async () => {
      assert.equal((await restrictions(filePath)).operator, false);
    });
  }
});
