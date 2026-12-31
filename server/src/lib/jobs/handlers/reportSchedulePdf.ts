import type { BrowserContext, Page } from 'puppeteer';

export async function renderScheduledReportPdf(html: string): Promise<Buffer> {
  const [{ browserPoolService }, { configureIsolatedPage, prepareHtmlForIsolatedRendering }] = await Promise.all([
    import('@alga-psa/billing/services/browserPoolService'),
    import('@alga-psa/core/rendering/isolatedRendering'),
  ]);
  const isolatedHtml = await prepareHtmlForIsolatedRendering(html);
  const browser = await browserPoolService.getBrowser();
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  try {
    // A fresh context per render: pooled browsers must never carry a document's
    // cookies, cache or storage from one tenant's report into another's.
    context = await browser.createBrowserContext();
    page = await context.newPage();
    await configureIsolatedPage(page);
    await page.setContent(isolatedHtml, { waitUntil: 'load' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
    });
    return Buffer.from(pdf);
  } finally {
    if (page) await page.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
    await browserPoolService.releaseBrowser(browser).catch(() => undefined);
  }
}
