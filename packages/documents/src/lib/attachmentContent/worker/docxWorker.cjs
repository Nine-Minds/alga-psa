'use strict';
// DOCX -> Markdown conversion, run in a child process with a heap ceiling (see ../producers/sandboxedProcess.ts).
// Plain CommonJS on purpose: it is loaded from disk by Node, so it works identically under vitest, tsx and the
// Next production build (which never bundles it), and `require` resolves mammoth/turndown from node_modules.
// Receives one message { input: { bytes } }; replies with exactly one: { ok: true, markdown, images } or { ok: false, message }.

async function convert(bytes) {
  const mammoth = require('mammoth');
  const api = mammoth.default || mammoth;
  let images = 0;
  const result = await api.convertToHtml(
    { buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
    {
      // Embedded pictures are dropped (counted for the label), never inlined as data: URIs.
      convertImage: api.images.imgElement(async () => {
        images += 1;
        return { src: '' };
      }),
    },
  );
  // LEVERAGE: pattern html-to-markdown — same turndown setup as producers/html.ts htmlToMarkdown({ dropImages }); that one is TS and cannot be loaded from a plain worker file.
  const mod = require('turndown');
  const TurndownService = mod.default || mod;
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  service.remove(['script', 'style', 'noscript', 'iframe', 'object', 'embed']);
  service.addRule('dropImages', { filter: 'img', replacement: () => '' });
  const markdown = String(service.turndown(String(result.value == null ? '' : result.value))).replace(/\n{3,}/g, '\n\n').trim();
  return { markdown, images };
}

process.once('message', ({ input }) => {
  convert(input.bytes).then(
    (out) => process.send({ ok: true, markdown: out.markdown, images: out.images }),
    (error) => process.send({ ok: false, message: error instanceof Error ? error.message : String(error) }),
  );
});
