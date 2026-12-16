import puppeteer, { type Browser } from 'puppeteer';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { fetchPublicBytes } from '@alga-psa/core/net/safeFetch';
import {
  createAssetBudget,
  createExpandedOutputBudget,
  mapWithConcurrency,
  validateRemoteAssetLimits,
  type RemoteAssetLimits,
} from './remoteAssetBudget';
import {
  configureIsolatedPage,
  ISOLATED_RENDERER_BROWSER_ARGS,
  applyRenderingResourcePolicy,
  type IsolatedRenderingOptions,
} from '@alga-psa/core/rendering/isolatedRendering';

export {
  applyRenderingResourcePolicy,
  configureIsolatedPage,
  ISOLATED_RENDERER_BROWSER_ARGS,
} from '@alga-psa/core/rendering/isolatedRendering';

export type RenderContent =
  | { kind: 'text'; text: string }
  | { kind: 'rich-html'; html: string }
  | { kind: 'file-placeholder'; fileName: string; fileType: string; fileSize: string; icon: string };

export interface RenderHtmlToPngOptions extends Omit<IsolatedRenderingOptions, 'fetchAsset'> {
  width?: number;
  height?: number;
  /** Maximum work, downloaded bytes, and expanded output used to inline remote assets. */
  limits?: Partial<RemoteAssetLimits>;
  /** Optional test seam; the default fetch is safeFetch. */
  fetchAsset?: (url: string, options?: { timeoutMs: number }) => Promise<{ bytes: Buffer; contentType: string }>;
}

const purifier = createDOMPurify(new JSDOM('').window);
const FAILURE_PLACEHOLDER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

async function fallbackPlaceholder(): Promise<Buffer> {
  try {
    const sharpModule = await import('sharp');
    const sharp = (sharpModule as any).default ?? sharpModule;
    return await sharp(Buffer.from('<svg width="400" height="300"><rect width="100%" height="100%" fill="#e5e7eb"/><text x="20" y="150" fill="#4b5563" font-size="16">Preview unavailable</text></svg>'))
      .png()
      .toBuffer();
  } catch {
    return Buffer.from(FAILURE_PLACEHOLDER);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toHtml(content: RenderContent): string {
  if (content.kind === 'text') {
    return `<pre>${escapeHtml(content.text)}</pre>`;
  }
  if (content.kind === 'rich-html') {
    return purifier.sanitize(content.html, { USE_PROFILES: { html: true } });
  }

  return `<div style="font-family: sans-serif; padding: 20px; text-align: center; background: #f9f9f9; width: 100%; height: 100%;">
    <div style="font-size: 64px; margin-bottom: 15px;">${escapeHtml(content.icon)}</div>
    <div style="background: #607d8b; color: white; padding: 10px; margin-bottom: 15px;"><strong>${escapeHtml(content.fileType)}</strong></div>
    <div style="font-size: 14px; color: #333; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 10px;">${escapeHtml(content.fileName)}</div>
    <div style="font-size: 12px; color: #666;">${escapeHtml(content.fileSize)}</div>
    <div style="margin-top: 15px; font-size: 12px; color: #999;">Preview not available. Download to view.</div>
  </div>`;
}
function isSandboxUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no usable sandbox|failed to move to new namespace|namespace.*operation not permitted/i.test(message);
}

const PLACEHOLDER_STYLE =
  'display:inline-block;min-width:60px;min-height:30px;padding:4px;background:#e5e7eb;color:#6b7280;' +
  'font-size:12px;border:1px solid #d1d5db;box-sizing:border-box;';
// 1x1 transparent PNG used for blocked CSS url() references.
const TRANSPARENT_PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const REMOTE_URL = /^\s*https?:\/\//i;
const MAX_PLACEHOLDER_ALT_LENGTH = 128;

interface ResolvedImage {
  bytes: Buffer;
  contentType: string;
  dataUri?: string;
}

interface RemoteAssetReference {
  index: number;
  end: number;
  kind: 'img' | 'css';
  url: string;
  srcAttributeStart?: number;
  srcAttributeEnd?: number;
  nestedCss?: RemoteAssetReference[];
  /** CSS only: the quote to emit around a rewritten url(), per the container's HTML context. */
  cssQuote?: CssUrlQuote;
}

/**
 * A url() inside a double-quoted style attribute must quote with `&quot;` (a raw `"` would end
 * the attribute); inside a <style> element the text is raw, so it must use a literal `"`.
 */
type CssUrlQuote = '"' | '&quot;';

interface CssContainer {
  start: number;
  end: number;
}

/**
 * Finds the container holding [start, end) in a sorted, non-overlapping container list.
 * Queries must arrive in ascending `start` order; `cursor` carries the sweep position so a whole
 * document is classified in linear time.
 */
function containsRange(containers: CssContainer[], cursor: { at: number }, start: number, end: number): boolean {
  while (cursor.at < containers.length && containers[cursor.at].end < end) cursor.at += 1;
  const container = containers[cursor.at];
  return container !== undefined && start >= container.start && end <= container.end;
}

interface TextReplacement {
  index: number;
  end: number;
  value: string;
}

function decodeAttr(s: string): string {
  return s.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&#x27;/gi, "'");
}
function getAttr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decodeAttr(m[1] ?? m[2] ?? '') : undefined;
}

function getAttrRange(tag: string, name: string): { value: string; start: number; end: number } | undefined {
  const m = new RegExp(`\\s(${name}\\s*=\\s*)(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  if (!m) return undefined;
  const start = m.index + m[0].indexOf(m[1]);
  return { value: decodeAttr(m[2] ?? m[3] ?? ''), start, end: m.index + m[0].length };
}

async function resolveAssets(
  opts: RenderHtmlToPngOptions,
  orderedUrls: string[],
  limits: RemoteAssetLimits
): Promise<Map<string, ResolvedImage | null>> {
  const budget = createAssetBudget(limits);
  let skippedByBytes = 0;
  let chargeQueue = Promise.resolve();
  const fetchAsset = (url: string) => opts.fetchAsset
    ? opts.fetchAsset(url, { timeoutMs: limits.perAssetTimeoutMs })
    : fetchPublicBytes(url, { timeoutMs: limits.perAssetTimeoutMs });
  const results = await mapWithConcurrency(orderedUrls, limits.concurrency, async (url, index) => {
    if (!budget.admit(index)) return null;

    // Each worker holds at most one downloaded result while earlier positions commit first.
    // This preserves source-order byte decisions without buffering the whole document's payloads.
    const previousCharge = chargeQueue;
    let releaseCharge!: () => void;
    chargeQueue = new Promise<void>((resolveCharge) => { releaseCharge = resolveCharge; });
    const result = await Promise.resolve()
      .then(() => fetchAsset(url))
      .catch(() => null);
    await previousCharge;
    try {
      if (!result || !/^image\//i.test(result.contentType)) return null;
      if (!budget.charge(result.bytes.length)) {
        skippedByBytes += 1;
        return null;
      }
      return { bytes: result.bytes, contentType: result.contentType };
    } finally {
      releaseCharge();
    }
  });

  const skippedByCount = Math.max(0, orderedUrls.length - budget.admitted);
  if (skippedByCount || skippedByBytes) {
    console.warn('[renderHtmlToPng] remote asset budget exhausted', {
      considered: orderedUrls.length,
      admitted: budget.admitted,
      skipped: skippedByCount + skippedByBytes,
      skippedByCount,
      skippedByBytes,
      spentBytes: budget.spentBytes,
      maxTotalBytes: limits.maxTotalBytes,
    });
  }
  return new Map(orderedUrls.map((url, index) => [url, results[index]]));
}

function collectRemoteAssetReferences(html: string): RemoteAssetReference[] {
  const imageReferences: RemoteAssetReference[] = [];
  const cssReferences: RemoteAssetReference[] = [];
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const src = getAttrRange(match[0], 'src');
    if (src !== undefined && REMOTE_URL.test(src.value)) {
      imageReferences.push({
        index: match.index!,
        end: match.index! + match[0].length,
        kind: 'img',
        url: src.value.trim(),
        srcAttributeStart: match.index! + src.start,
        srcAttributeEnd: match.index! + src.end,
        nestedCss: [],
      });
    }
  }
  // Each list comes from one global regex scan, so it is sorted and non-overlapping; url() matches
  // are also ascending, so one cursor per list classifies every reference in a single sweep.
  const toContainer = (match: RegExpMatchArray): CssContainer => ({ start: match.index!, end: match.index! + match[0].length });
  const styleElements = [...html.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi)].map(toContainer);
  const styleAttributeTags = [...html.matchAll(/<[^>]+\bstyle\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>/gi)].map(toContainer);
  const styleElementCursor = { at: 0 };
  const styleAttributeCursor = { at: 0 };
  for (const match of html.matchAll(/url\(\s*(["']?)\s*(https?:\/\/[^)"']*)\1\s*\)/gi)) {
    const start = match.index!;
    const end = start + match[0].length;
    // A <style> element's body is raw text even if it looks like a tag, so it wins over an attribute match.
    const inStyleElement = containsRange(styleElements, styleElementCursor, start, end);
    const inStyleAttribute = containsRange(styleAttributeTags, styleAttributeCursor, start, end);
    if (!inStyleElement && !inStyleAttribute) continue;
    cssReferences.push({
      index: start,
      end,
      kind: 'css',
      url: decodeAttr(match[2]).trim(),
      cssQuote: inStyleElement ? '"' : '&quot;',
    });
  }

  const references = [...imageReferences];
  let imageIndex = 0;
  for (const cssReference of cssReferences) {
    while (imageIndex < imageReferences.length && imageReferences[imageIndex].end <= cssReference.index) {
      imageIndex += 1;
    }
    const candidateImage = imageReferences[imageIndex];
    const overlapsSrcAttribute = candidateImage !== undefined &&
      cssReference.index < candidateImage.srcAttributeEnd! &&
      cssReference.end > candidateImage.srcAttributeStart!;
    const parentImage = !overlapsSrcAttribute && candidateImage !== undefined &&
      cssReference.index >= candidateImage.index &&
      cssReference.end <= candidateImage.end
      ? candidateImage
      : undefined;
    if (parentImage) parentImage.nestedCss!.push(cssReference);
    else if (!overlapsSrcAttribute) references.push(cssReference);
  }
  references.sort((a, b) => a.index - b.index);
  const nonOverlappingReferences: RemoteAssetReference[] = [];
  let overlappingImageIndex = 0;
  for (const reference of references) {
    while (
      overlappingImageIndex < imageReferences.length &&
      imageReferences[overlappingImageIndex].end <= reference.index
    ) {
      overlappingImageIndex += 1;
    }
    const overlappingImage = imageReferences[overlappingImageIndex];
    if (
      reference.kind === 'css' &&
      overlappingImage !== undefined &&
      reference.end > overlappingImage.index
    ) {
      continue;
    }
    nonOverlappingReferences.push(reference);
  }
  return nonOverlappingReferences;
}

function getOrderedAssetUrls(references: RemoteAssetReference[]): string[] {
  const orderedReferences = references.flatMap((reference) => {
    if (reference.kind === 'css') return [reference];
    return [
      ...reference.nestedCss!,
      { index: reference.srcAttributeStart!, end: reference.srcAttributeEnd!, kind: 'img' as const, url: reference.url },
    ].sort((a, b) => a.index - b.index);
  });
  return [...new Set(orderedReferences.map(({ url }) => url))];
}

function dataUriByteLength(image: ResolvedImage): number {
  const prefix = `data:${image.contentType};base64,`;
  const base64Length = 4 * Math.ceil(image.bytes.length / 3);
  return Buffer.byteLength(prefix) + base64Length;
}

function getDataUri(image: ResolvedImage): string {
  return image.dataUri ??= `data:${image.contentType};base64,${image.bytes.toString('base64')}`;
}

function applyTextReplacements(input: string, replacements: TextReplacement[]): string {
  let output = '';
  let last = 0;
  for (const replacement of replacements.sort((a, b) => a.index - b.index)) {
    if (replacement.index < last || replacement.end < replacement.index) {
      throw new Error('Remote asset replacement ranges must not overlap');
    }
    output += input.slice(last, replacement.index) + replacement.value;
    last = replacement.end;
  }
  return output + input.slice(last);
}

function imagePlaceholder(tag: string): string {
  const alt = (getAttr(tag, 'alt') ?? '').slice(0, MAX_PLACEHOLDER_ALT_LENGTH);
  return `<span style="${PLACEHOLDER_STYLE}" role="img" aria-label="${escapeHtml(alt)}">${escapeHtml(alt)}</span>`;
}

/**
 * Rewrites remote http(s) image references in `html`: `<img src>` and CSS `url(...)`.
 * With 'inline' they become data: URIs (fetched via safeFetch); anything refused, failed or
 * non-image becomes a neutral placeholder. With 'block' all remote references are replaced.
 * Other remote-loading constructs (iframe/script/link/@import) are dropped by request
 * interception in the browser; this function only decides what survives as an image.
 */
export async function resolveRemoteAssets(
  html: string,
  opts: Pick<RenderHtmlToPngOptions, 'remoteAssets' | 'fetchAsset' | 'limits'> = {}
): Promise<string> {
  const mode = opts.remoteAssets ?? 'inline';
  const limits = validateRemoteAssetLimits(opts.limits);
  const references = collectRemoteAssetReferences(html);
  const orderedUrls = getOrderedAssetUrls(references);
  const resolvedAssets = mode === 'inline'
    ? await resolveAssets(opts, orderedUrls, limits)
    : new Map<string, ResolvedImage | null>();
  const outputBudget = createExpandedOutputBudget(limits.maxExpandedOutputBytes);
  let skippedByOutput = 0;
  const consideredReferences = references.reduce(
    (count, reference) => count + 1 + (reference.nestedCss?.length ?? 0),
    0
  );
  let out = '';
  let last = 0;

  for (const reference of references) {
    out += html.slice(last, reference.index);
    if (reference.kind === 'img') {
      const tag = html.slice(reference.index, reference.end);
      const image = resolvedAssets.get(reference.url);
      if (!image) {
        out += imagePlaceholder(tag);
      } else {
        const nestedCss = reference.nestedCss ?? [];
        const events = [
          ...nestedCss.map((css) => ({ ...css, eventKind: 'css' as const })),
          {
            index: reference.srcAttributeStart!,
            end: reference.srcAttributeEnd!,
            url: reference.url,
            eventKind: 'img' as const,
          },
        ].sort((a, b) => a.index - b.index);
        const replacements: TextReplacement[] = [];
        const reserved: number[] = [];
        let sourceFits = false;

        for (const event of events) {
          const eventImage = resolvedAssets.get(event.url);
          const byteLength = eventImage ? dataUriByteLength(eventImage) : 0;
          const fits = eventImage !== null && eventImage !== undefined && outputBudget.reserve(byteLength);
          if (event.eventKind === 'img') {
            if (!fits) {
              skippedByOutput += 1;
              for (const bytes of reserved) outputBudget.release(bytes);
              reserved.length = 0;
              break;
            }
            sourceFits = true;
            reserved.push(byteLength);
            replacements.push({
              index: event.index - reference.index,
              end: event.end - reference.index,
              value: `src="${getDataUri(eventImage)}"`,
            });
          } else if (fits) {
            reserved.push(byteLength);
            replacements.push({
              index: event.index - reference.index,
              end: event.end - reference.index,
              value: `url(&quot;${getDataUri(eventImage)}&quot;)`,
            });
          } else {
            if (eventImage) skippedByOutput += 1;
            replacements.push({
              index: event.index - reference.index,
              end: event.end - reference.index,
              value: `url(&quot;${TRANSPARENT_PIXEL}&quot;)`,
            });
          }
        }

        out += sourceFits ? applyTextReplacements(tag, replacements) : imagePlaceholder(tag);
      }
    } else {
      const image = resolvedAssets.get(reference.url);
      const quote = reference.cssQuote ?? '"';
      if (image && outputBudget.reserve(dataUriByteLength(image))) {
        out += `url(${quote}${getDataUri(image)}${quote})`;
      } else {
        if (image) skippedByOutput += 1;
        out += `url(${quote}${TRANSPARENT_PIXEL}${quote})`;
      }
    }
    last = reference.end;
  }
  out += html.slice(last);

  // srcset can also load remote images; drop it when it references remote URLs.
  out = out.replace(/(<img\b[^>]*?)\s(?:srcset)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '$1');

  if (skippedByOutput) {
    console.warn('[renderHtmlToPng] expanded remote asset output budget exhausted', {
      considered: consideredReferences,
      skippedByOutput,
      spentExpandedOutputBytes: outputBudget.spentBytes,
      maxExpandedOutputBytes: limits.maxExpandedOutputBytes,
    });
  }

  return out;
}


async function launchBrowser(): Promise<Browser> {
  // Retain the shared network-isolation flags while preferring Chromium's sandbox
  // whenever this runtime supports it. The pooled PDF renderer uses the exported
  // argument list directly for root/container compatibility.
  const args = ISOLATED_RENDERER_BROWSER_ARGS.filter(
    (argument) => argument !== '--no-sandbox' && argument !== '--disable-setuid-sandbox'
  );
  const launchOptions: any = {
    headless: true,
    args,
    timeout: 10000,
  };

  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  // Chromium cannot sandbox as root. Otherwise try Chromium's sandbox first, then use
  // no-sandbox only for its explicit "no usable sandbox" failure (common in restricted
  // containers without user namespaces). Request denial remains the security boundary.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return puppeteer.launch({
      ...launchOptions,
      args: [...args, '--no-sandbox', '--disable-setuid-sandbox'],
    });
  }

  try {
    return await puppeteer.launch(launchOptions);
  } catch (error) {
    if (!isSandboxUnavailable(error)) throw error;
    console.warn('[renderHtmlToPng] Chromium sandbox is unavailable in this runtime; retrying with network isolation only.');
    return puppeteer.launch({
      ...launchOptions,
      args: [...args, '--no-sandbox', '--disable-setuid-sandbox'],
    });
  }
}

/**
 * Renders HTML to a PNG using headless Chromium with the network closed:
 * JavaScript is disabled and every request except data:/blob:/about: is aborted, so
 * caller-controlled HTML cannot make the server issue requests (SSRF) or read responses back.
 * Remote images are fetched by us through safeFetch and inlined (see resolveRemoteAssets).
 */
export async function renderHtmlToPng(content: RenderContent, opts: RenderHtmlToPngOptions = {}): Promise<Buffer> {
  const width = opts.width ?? 400;
  const height = opts.height ?? 300;
  let browser: Browser | undefined;
  try {
    // Escape structured values and sanitize all supported rich HTML before resolving image URLs.
    const sanitizedHtml = toHtml(content);
    const resolvedHtml = await resolveRemoteAssets(sanitizedHtml, opts);
    const safeHtml = applyRenderingResourcePolicy(resolvedHtml);
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width, height });

    await configureIsolatedPage(page);

    const styledHtml = `
        <style>
          body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji"; font-size: 14px; line-height: 1.4; padding: 15px; border: 1px solid #e0e0e0; box-sizing: border-box; overflow: hidden; height: ${height}px; background-color: #ffffff; }
          pre { white-space: pre-wrap; word-wrap: break-word; font-family: monospace; }
          h1, h2, h3, h4, h5, h6 { margin-top: 0; margin-bottom: 0.5em; }
          p { margin-top: 0; margin-bottom: 1em; }
          table { border-collapse: collapse; width: 100%; margin-bottom: 1em; }
          th, td { border: 1px solid #ccc; padding: 8px; text-align: left; }
          ul, ol { padding-left: 20px; margin-top: 0; margin-bottom: 1em; }
          img { max-width: 100%; height: auto; }
          /* Basic styling for BlockNote generated HTML */
          .bn-editor table { width: 100%; border-collapse: collapse; }
          .bn-editor th, .bn-editor td { border: 1px solid #ddd; padding: 8px; }
        </style>
        <div>${safeHtml}</div>
      `;
    await page.setContent(styledHtml, { waitUntil: 'domcontentloaded', timeout: 5000 });
    // Puppeteer's default screenshot encoding is a Uint8Array. Keep that byte type
    // explicit through the timeout wrapper so it cannot widen to unknown.
    const screenshotBytes: Promise<Uint8Array> = page.screenshot({ type: 'png' });
    const imageBytes = await withTimeout<Uint8Array>(screenshotBytes, 10000, 'Chromium screenshot');

    return Buffer.from(imageBytes);
  } catch (error) {
    console.error('[renderHtmlToPng] Preview rendering failed; returning placeholder image:', error);
    return await fallbackPlaceholder();
  } finally {
    if (browser) {
      try {
        await withTimeout(browser.close(), 2000, 'Chromium close');
      } catch {
        browser.process()?.kill('SIGKILL');
      }
    }
  }
}
