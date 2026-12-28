export async function renderScheduledReportPdf(html: string): Promise<Buffer> {
  const [{ browserPoolService }, { renderIsolatedHtmlToPdf }] = await Promise.all([
    import('@alga-psa/billing/services/browserPoolService'),
    import('@alga-psa/core/rendering/isolatedRendering'),
  ]);
  return renderIsolatedHtmlToPdf(browserPoolService, html, {
    format: 'A4',
    printBackground: true,
    margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
  });
}
