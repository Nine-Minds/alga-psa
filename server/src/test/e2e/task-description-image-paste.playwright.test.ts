/** Run only with server/playwright.task-description.config.ts and an authorized isolated project fixture. */
import { test, expect, type Locator, type Page } from '@playwright/test';

async function pasteScreenshot(page: Page, editor: Locator) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 32; canvas.height = 24;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#6c3bdb'; context.fillRect(0, 0, 32, 24);
    const png = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await editor.focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
  const image = editor.locator('img[src*="/api/documents/"]').last();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
}

test('create, reopen and edit description images; comment paste remains usable', async ({ page }, info) => {
  const target = process.env.TASK_DESCRIPTION_TEST_URL;
  if (!target || process.env.TASK_DESCRIPTION_TEST_ISOLATED !== 'mc15' || new URL(target).port === '3000') {
    throw new Error('An explicitly authorized isolated mc15 URL is required');
  }
  const name = `Description paste mc15 ${Date.now()}`;
  try {
  await page.goto(target);
  await page.locator('[id^="add-task-"], [id^="sticky-add-task-button-"]').first().click();
  await page.getByPlaceholder('Enter task name...').fill(name);
  let editor = page.locator('#task-form [contenteditable="true"]').first();
  // Image-only creation must survive the empty-text check.
  await pasteScreenshot(page, editor);
  await page.locator('#save-button').click();
  await expect(page.locator('#task-form')).toHaveCount(0);
  await page.getByText(name, { exact: true }).first().click();
  editor = page.locator('#task-form [contenteditable="true"]').first();
  await expect(editor.locator('img[src*="/api/documents/"]')).toHaveCount(1);
  await expect.poll(() => editor.locator('img').first().evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
  // Use the real editor's keyboard path to surround an additional pasted image.
  await editor.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+End' : 'Control+End');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Before screenshot');
  await page.keyboard.press('Enter');
  await pasteScreenshot(page, editor);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.keyboard.type('After screenshot');
  await page.locator('#save-button').click();
  await expect(page.locator('#task-form')).toHaveCount(0);
  await page.reload();
  await page.getByText(name, { exact: true }).first().click();
  editor = page.locator('#task-form [contenteditable="true"]').first();
  await expect(editor.locator('img[src*="/api/documents/"]')).toHaveCount(2);
  // The newly inserted image is after the original image-only description.
  const before = editor.getByText('Before screenshot', { exact: true });
  const after = editor.getByText('After screenshot', { exact: true });
  const addedImage = editor.locator('img[src*="/api/documents/"]').nth(1);
  await expect.poll(() => addedImage.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
  expect((await before.boundingBox())!.y).toBeLessThan((await addedImage.boundingBox())!.y);
  expect((await addedImage.boundingBox())!.y).toBeLessThan((await after.boundingBox())!.y);
  await page.screenshot({ path: info.outputPath('description-reopened-mc15.png'), fullPage: true });
  await page.locator('#task-comments-add-button').click();
  const comment = page.locator('#task-comment-form-container [contenteditable="true"]');
  await pasteScreenshot(page, comment);
  await page.locator('#add-task-comment-button').click();
  await expect(comment).toHaveCount(0);
  await page.reload();
  await page.getByText(name, { exact: true }).first().click();
  const images = page.locator('#task-form img[src*="/api/documents/"]');
  await expect.poll(() => images.count()).toBeGreaterThanOrEqual(3);
  for (const image of await images.all()) await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
  await page.screenshot({ path: info.outputPath('comment-reopened-mc15.png'), fullPage: true });
  } finally {
    // Remove the task even when a paste or assertion fails. The isolated runtime
    // fixture teardown also reclaims its document storage and upload-session rows.
    await page.goto(target);
    const row = page.locator('[data-task-row-id]').filter({ hasText: name });
    if (await row.count()) {
      await row.locator('[id^="select-task-"]').click();
      await page.locator('#bulk-tasks-delete-button').click();
      await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(row).toHaveCount(0);
    }
  }
});
