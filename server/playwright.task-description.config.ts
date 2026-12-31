import { defineConfig } from '@playwright/test';

const target = process.env.TASK_DESCRIPTION_TEST_URL;
if (!target) throw new Error('TASK_DESCRIPTION_TEST_URL must explicitly identify an authorized isolated project page');
const url = new URL(target);
if (url.port === '3000') throw new Error('Port 3000 is the operator environment and is forbidden');
if (process.env.TASK_DESCRIPTION_TEST_ISOLATED !== 'mc15') throw new Error('Set TASK_DESCRIPTION_TEST_ISOLATED=mc15 only for an authorized isolated runtime');
if (!process.env.TASK_DESCRIPTION_TEST_STORAGE_STATE) throw new Error('Provide isolated authenticated storage state');

export default defineConfig({
  testDir: './src/test/e2e',
  testMatch: 'task-description-image-paste.playwright.test.ts',
  outputDir: '../test-results/task-description-mc15',
  workers: 1,
  retries: 0,
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: url.origin,
    storageState: process.env.TASK_DESCRIPTION_TEST_STORAGE_STATE,
    permissions: ['clipboard-read', 'clipboard-write'],
    screenshot: 'only-on-failure',
  },
});
