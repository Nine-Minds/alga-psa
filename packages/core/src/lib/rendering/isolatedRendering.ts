import { addAbortSignal, type Readable } from 'node:stream';
import type { Browser, PDFOptions, Page, Viewport } from 'puppeteer';
import { JSDOM } from 'jsdom';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { fetchPublicBytes, type FetchPublicBytesOptions } from '../net/safeFetch';
import logger from '../logger';
import { awaitWithAbort } from '../net/awaitWithAbort';
import { RENDER_DOCUMENT_CSP } from './renderDocumentCsp';

export { RENDER_DOCUMENT_CSP } from './renderDocumentCsp';

/** These flags close Chromium's speculative connection path as well as page requests. */
export const ISOLATED_RENDERER_BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-features=IsolateOrigins',
  '--disable-site-isolation-trials',
  '--proxy-server=socks5://127.0.0.1:1',
  '--proxy-bypass-list=<-loopback>',
];

export interface IsolatedRenderingOptions {
  /**
   * 'inline' (default): fetch remote http(s) images ourselves through safeFetch and embed the bytes.
   * 'block': render without any remote asset at all.
   */
  remoteAssets?: 'inline' | 'block';
  /**
   * Resolve a remote asset URL to bytes. Defaults to safeFetch's public-only fetch.
   * Injectable so tests can assert the rewritten HTML without the network.
   */
  fetchAsset?: RenderAssetFetch;
  limits?: Partial<RenderAssetLimits>;
  signal?: AbortSignal;
  onAssetTimeout?: () => void;
  /** Continue a render whose template already acquired and accounted for images. */
  assetResolver?: RenderAssetResolver;
  /**
   * What becomes of an `<img>` whose picture cannot be embedded.
   * 'placeholder' (default): a grey box with the alt text, for mail and stored documents where the
   * reader should know a picture was there.
   * 'omit': the element is left out and the reason is logged, for documents sent to a client
   * (invoices, quotes), where a stray "Company logo" caption is worse than no logo.
   */
  unembeddableImages?: 'placeholder' | 'omit';
}

const PLACEHOLDER_STYLE =
  'display:inline-block;min-width:60px;min-height:30px;padding:4px;background:#e5e7eb;color:#6b7280;' +
  'font-size:12px;border:1px solid #d1d5db;box-sizing:border-box;';
// 1x1 transparent PNG used for blocked CSS url() references.
const TRANSPARENT_PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const REMOTE_URL = /^\s*https?:\/\//i;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'];
const STORED_IMAGE_TYPES = [...IMAGE_TYPES, 'image/svg+xml'];
const MIN_IMAGE_URI_PREFIX_LENGTH = 'data:image/png;base64,'.length;
const INLINE_IMAGE = /^data:image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml);base64,([a-z0-9+/]+={0,2})$/i;
export const MAX_RENDER_IMAGE_BYTES = 5 * 1024 * 1024;

/** Sniff the real format from the bytes (the stored mime type is not trusted). */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && /^GIF8[79]a/.test(bytes.subarray(0, 6).toString('latin1'))) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp' &&
    /^(avif|avis)$/.test(bytes.subarray(8, 12).toString('latin1'))) return 'image/avif';
  if (bytes.length >= 14 && bytes.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  const head = bytes.subarray(0, 1024).toString('utf8').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    // Inside an <img>, an SVG cannot run script or load resources; still refuse anything active.
    const whole = bytes.toString('utf8');
    if (/<script|<foreignObject|\son\w+\s*=|javascript:/i.test(whole)) {
      return null;
    }
    return 'image/svg+xml';
  }
  return null;
}

export function isValidatedInlineImage(src: string): boolean {
  if (src.length > 40 + 4 * Math.ceil(MAX_RENDER_IMAGE_BYTES / 3)) return false;
  const match = INLINE_IMAGE.exec(src);
  if (!match || match[2].length % 4 !== 0) return false;
  const [, imageType, payload] = match;
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  if (payload.length * 3 / 4 - padding > MAX_RENDER_IMAGE_BYTES) return false;
  const mime = imageType.toLowerCase();
  const sample = Buffer.from(mime === 'svg+xml' ? payload : payload.slice(0, 20), 'base64');
  return sniffImageMime(sample) === `image/${mime}`;
}

export interface RenderAssetLimits {
  maxAssets: number;
  maxTotalBytes: number;
  maxExpandedOutputBytes: number;
  totalTimeoutMs: number;
  perAssetTimeoutMs: number;
}

export const DEFAULT_RENDER_ASSET_LIMITS: Readonly<RenderAssetLimits> = Object.freeze({
  maxAssets: 64,
  maxTotalBytes: 16 * 1024 * 1024,
  maxExpandedOutputBytes: 16 * 1024 * 1024,
  totalTimeoutMs: 6000,
  perAssetTimeoutMs: 5000,
});

export type RenderAssetFetchOptions =
  Required<Pick<FetchPublicBytesOptions, 'signal' | 'maxBytes' | 'timeoutMs' | 'onDownload'>>;
export type RenderAssetFetch = (url: string, options: RenderAssetFetchOptions) =>
  Promise<{ bytes: Buffer; contentType: string } | null>;
export async function readBoundedRenderAsset(
  open: () => Promise<Readable>,
  limits: RenderAssetFetchOptions,
): Promise<Buffer | null> {
  const stream = await awaitWithAbort(limits.signal, open, (late) => late.destroy());
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    limits.signal.throwIfAborted();
    addAbortSignal(limits.signal, stream);
    const iterator = stream[Symbol.asyncIterator]();
    for (;;) {
      const { done, value } = await awaitWithAbort(limits.signal, () => iterator.next());
      limits.signal.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      limits.onDownload(bytes.length);
      size += bytes.length;
      if (size > limits.maxBytes) return null;
      chunks.push(bytes);
    }
  } finally {
    stream.destroy();
  }
}

export const fetchPublicRenderImage: RenderAssetFetch = async (url, options) => {
  const image = await fetchPublicBytes(url, { ...options, allowedContentTypes: IMAGE_TYPES });
  return sniffImageMime(image.bytes.subarray(0, 32)) === image.contentType ? image : null;
};

export type ResolvedAsset = {
  dataUri: string | null;
  reason?: string;
  limitReached?: boolean;
  /** Acquisition failed before an asset could be validated. No provider details. */
  acquisitionFailed?: boolean;
};
type AssetResolver = (url: string) => Promise<ResolvedAsset>;

/** Names the image in a log line without its query string, which can carry a token. */
function describeImageSource(src: string): string {
  const value = src.trim();
  return value.split(value.startsWith('data:') ? /[;,]/ : /[?#]/)[0].slice(0, 200);
}

function logOmittedImage(src: string, reason: string): void {
  logger.warn('[isolatedRendering] Image left out of the document', { src: describeImageSource(src), reason });
}

export interface RenderAssetResolver {
  (source: string): Promise<ResolvedAsset>;
  /** Prefetch behind an opaque source. Returns availability without exposing bytes. */
  stage(source: string, fetchAsset: RenderAssetFetch): Promise<boolean>;
  /** Transfer an already charged inclusion into the HTML; account for any additional uses. */
  forHtml(source: string): Promise<ResolvedAsset>;
  run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export async function withRenderAssetResolver<T>(
  opts: IsolatedRenderingOptions,
  visit: (resolve: RenderAssetResolver) => Promise<T>,
): Promise<T> {
  const limits = { ...DEFAULT_RENDER_ASSET_LIMITS, ...opts.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`Remote asset limit ${name} must be a positive safe integer`);
    }
  }
  const deadline = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const endsAt = performance.now() + limits.totalTimeoutMs;
  const timeOut = () => {
    if (deadline.signal.aborted) return;
    deadline.abort();
    opts.onAssetTimeout?.();
  };
  const checkDeadline = () => {
    if (performance.now() >= endsAt) timeOut();
  };
  const timer = setTimeout(timeOut, limits.totalTimeoutMs);
  const cache = new Map<string, ResolvedAsset>();
  const staged = new Set<string>();
  const prefetched = new Map<string, ResolvedAsset>();
  const inclusions = new Map<string, number>();
  const refused: ResolvedAsset = { dataUri: null, reason: 'render asset budget exhausted', limitReached: true };
  let downloaded = 0;
  let retained = 0;
  let encoded = 0;
  let outputExhausted = false;
  let pending = Promise.resolve();
  let closed = false;

  async function acquire(url: string, fetchAsset: RenderAssetFetch, trustedSource = false): Promise<ResolvedAsset> {
    checkDeadline();
    if (closed || signal.aborted || outputExhausted) return refused;
    const existing = cache.get(url);
    if (existing) return existing;
    if (staged.has(url)) return { dataUri: url };
    if (cache.size >= limits.maxAssets) return { dataUri: null, reason: 'render asset count exceeded', limitReached: true };
    let asset: ResolvedAsset = { dataUri: null, reason: 'unsupported image source' };
    const encodedRemaining = limits.maxExpandedOutputBytes - Math.max(retained, encoded);
    if (isValidatedInlineImage(url)) {
      if (url.length <= encodedRemaining) asset = { dataUri: url };
      else {
        outputExhausted = true;
        asset = refused;
      }
    } else if (trustedSource || (opts.remoteAssets !== 'block' && (REMOTE_URL.test(url) || url.startsWith('/api/documents/view/')))) {
      const rawRemaining = limits.maxTotalBytes - downloaded;
      const maxEncodableBytes = Math.floor((encodedRemaining - MIN_IMAGE_URI_PREFIX_LENGTH) / 4) * 3;
      const maxBytes = Math.min(rawRemaining, MAX_RENDER_IMAGE_BYTES, trustedSource ? MAX_RENDER_IMAGE_BYTES : maxEncodableBytes);
      if (maxBytes > 0 && encodedRemaining >= MIN_IMAGE_URI_PREFIX_LENGTH + 4) {
        const remaining = endsAt - performance.now();
        if (remaining <= 0) {
          timeOut();
          return refused;
        }
        // The render timer owns expiration when the remaining budget is
        // shorter. Round up the transport timeout so it cannot win by truncation.
        const timeoutMs = Math.min(limits.perAssetTimeoutMs, Math.ceil(remaining));
        const acquisition = remaining > limits.perAssetTimeoutMs ? new AbortController() : undefined;
        const assetSignal = acquisition ? AbortSignal.any([signal, acquisition.signal]) : signal;
        const assetTimer = acquisition && setTimeout(() => acquisition.abort(), timeoutMs);
        let observed = 0;
        try {
          const result = await awaitWithAbort(assetSignal, () => fetchAsset(url, {
            maxBytes,
            signal: assetSignal,
            timeoutMs,
            onDownload(bytes) {
              checkDeadline();
              assetSignal.throwIfAborted();
              observed += bytes;
              downloaded += bytes;
              if (observed > maxBytes) throw new Error('Render image byte limit exceeded');
            },
          }));
          checkDeadline();
          assetSignal.throwIfAborted();
          if (result) {
            // A derived representation can differ in size from the download.
            // Its length is a fallback only when the reader reported no bytes.
            downloaded += trustedSource && observed ? 0 : Math.max(0, result.bytes.length - observed);
            const mime = result.contentType.toLowerCase();
            const prefix = `data:${mime};base64,`;
            const length = prefix.length + 4 * Math.ceil(result.bytes.length / 3);
            if (downloaded > limits.maxTotalBytes || length > encodedRemaining) {
              asset = refused;
            } else if (result.bytes.length <= MAX_RENDER_IMAGE_BYTES && result.bytes.length > 0 &&
                       STORED_IMAGE_TYPES.includes(mime)) {
              asset = { dataUri: prefix + result.bytes.toString('base64') };
            }
          }
        } catch {
          asset = {
            dataUri: null,
            reason: 'image could not be fetched',
            acquisitionFailed: !assetSignal.aborted && observed <= maxBytes,
          };
        } finally {
          if (assetTimer) clearTimeout(assetTimer);
        }
      } else {
        asset = refused;
      }
    }
    checkDeadline();
    if (signal.aborted || closed) return refused;
    cache.set(url, asset);
    if (asset.dataUri) {
      retained += asset.dataUri.length;
      staged.add(asset.dataUri);
    }
    return asset;
  }

  // Serialize admission, including concurrent requests for the same source, so
  // each acquisition sees the remaining byte budgets and the completed cache.
  function enqueue(operation: () => Promise<ResolvedAsset>): Promise<ResolvedAsset> {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async function include(source: string, finalHtml: boolean): Promise<ResolvedAsset> {
    if (closed) return refused;
    const credits = inclusions.get(source) ?? 0;
    if (finalHtml && credits > 0) {
      inclusions.set(source, credits - 1);
      return { dataUri: source };
    }
    const asset = prefetched.get(source) ?? (staged.has(source)
      ? { dataUri: source } : await acquire(source, opts.fetchAsset ?? fetchPublicRenderImage));
    if (!asset.dataUri) return asset;
    if (encoded + asset.dataUri.length > limits.maxExpandedOutputBytes) {
      outputExhausted = true;
      return refused;
    }
    encoded += asset.dataUri.length;
    if (!finalHtml) inclusions.set(asset.dataUri, (inclusions.get(asset.dataUri) ?? 0) + 1);
    return asset;
  }

  const resolve: RenderAssetResolver = (src) => enqueue(() => include(src.trim(), false));
  resolve.stage = (source, fetchAsset) => enqueue(async () => {
    const asset = await acquire(source, fetchAsset, true);
    if (asset.dataUri) prefetched.set(source, asset);
    return asset;
  }).then((asset) => Boolean(asset.dataUri));
  resolve.forHtml = (src) => enqueue(() => include(src.trim(), true));
  resolve.run = (operation) => {
    checkDeadline();
    return awaitWithAbort(signal, () => operation(signal));
  };

  try {
    return await visit(resolve);
  } finally {
    closed = true;
    clearTimeout(timer);
    deadline.abort();
  }
}

async function replaceAsync(
  input: string,
  re: RegExp,
  fn: (match: RegExpExecArray) => Promise<string>
): Promise<string> {
  const matches = [...input.matchAll(re)] as RegExpExecArray[];
  const replacements: string[] = [];
  for (const match of matches) replacements.push(await fn(match));
  let out = '';
  let last = 0;
  matches.forEach((m, i) => {
    out += input.slice(last, m.index) + replacements[i];
    last = m.index! + m[0].length;
  });
  return out + input.slice(last);
}

async function resolveCssUrls(value: string, resolve: AssetResolver, mode: 'inline' | 'block'): Promise<string> {
  return replaceAsync(value, /url\(\s*(["']?)\s*((?:https?:\/\/|data:image\/)[^)"']*)\1\s*\)/gi, async (match) => {
    const url = match[2].trim();
    const dataUri = mode === 'inline' || /^data:/i.test(url) ? (await resolve(url)).dataUri : null;
    return `url("${dataUri ?? TRANSPARENT_PIXEL}")`;
  });
}

async function rewriteAssetCss(css: string, resolve: AssetResolver, mode: 'inline' | 'block', inline = false): Promise<string> {
  try {
    const root = postcss.parse(inline ? `.__render_policy__ { ${css} }` : css);
    root.walkAtRules((rule) => { if (isCssImportRule(rule)) rule.remove(); });
    const declarations: Array<{ value: string }> = [];
    root.walkDecls((declaration) => { declarations.push(declaration); });
    for (const declaration of declarations) {
      declaration.value = await resolveCssUrls(declaration.value, resolve, mode);
    }
    if (!inline) return root.toString();
    const rule = root.first;
    return rule?.type === 'rule' ? serializeInlineDeclarations(rule.nodes) : '';
  } catch {
    return '';
  }
}

/**
 * Rewrites remote http(s) image references from `<img src>` and parsed CSS declarations.
 * Text nodes and ordinary metadata attributes are never interpreted as CSS or resource URLs.
 * With 'inline' they become data: URIs (fetched via safeFetch); anything refused, failed or
 * non-image becomes a neutral placeholder. With 'block' all remote references are replaced.
 * Other remote-loading constructs (iframe/script/link/@import) are denied by request
 * interception in the browser; this function only decides what survives as an image.
 */
export async function resolveRemoteAssets(
  html: string,
  opts: IsolatedRenderingOptions = {}
): Promise<string> {
  const mode = opts.remoteAssets ?? 'inline';
  const rewrite = async (resolve: AssetResolver) => {
    const dom = new JSDOM(html);
    const document = dom.window.document;

    for (const image of Array.from(document.querySelectorAll('img[src]'))) {
      const src = image.getAttribute('src') ?? '';
      const asset: ResolvedAsset = mode === 'block' && !/^data:/i.test(src.trim())
        ? { dataUri: null, reason: 'remote images are disabled' }
        : await resolve(src.trim());
      if (asset.dataUri) {
        image.setAttribute('src', asset.dataUri);
      } else if (opts.unembeddableImages === 'omit' && !asset.limitReached) {
        logOmittedImage(src, asset.reason ?? 'unknown');
        image.remove();
      } else {
        const placeholder = document.createElement('span');
        placeholder.setAttribute('style', PLACEHOLDER_STYLE);
        placeholder.setAttribute('role', 'img');
        const alt = image.getAttribute('alt') ?? '';
        placeholder.setAttribute('aria-label', alt);
        placeholder.textContent = alt;
        image.replaceWith(placeholder);
      }
    }

    for (const image of Array.from(document.querySelectorAll('img[srcset]'))) {
      if (/https?:\/\//i.test(image.getAttribute('srcset') ?? '')) image.removeAttribute('srcset');
    }

    for (const element of document.querySelectorAll('[style]')) {
      element.setAttribute('style', await rewriteAssetCss(element.getAttribute('style') ?? '', resolve, mode, true));
    }

    for (const element of document.querySelectorAll('style')) {
      element.textContent = await rewriteAssetCss(element.textContent ?? '', resolve, mode);
    }

    return document.documentElement.outerHTML;
  };
  return opts.assetResolver
    ? rewrite(opts.assetResolver.forHtml)
    : withRenderAssetResolver(opts, (resolve) => rewrite(resolve.forHtml));
}

type CssValueNode = {
  type: string;
  value: string;
  quote?: string;
  nodes?: CssValueNode[];
};

function decodeCssEscapes(value: string): string {
  return value.replace(/\\([\da-f]{1,6})(?:\s)?|\\([^\r\n\f])/gi, (_match, hex: string | undefined, escaped: string | undefined) =>
    hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff)) : escaped ?? ''
  );
}

function cssResourceIsAllowed(url: string): boolean {
  const decoded = decodeCssEscapes(url).trim();
  return isValidatedInlineImage(decoded) || /^data:font\/(?:woff2?|ttf|otf);base64,/i.test(decoded);
}

function isCssImportRule(rule: { name: string; params: string }): boolean {
  // PostCSS currently stops rule.name at a backslash, leaving the escaped tail
  // of an at-rule identifier at the beginning of params (for example,
  // `@im\\70ort ...` becomes name=`im`, params=`\\70ort ...`). Reassemble
  // that identifier before applying the resource policy.
  const escapedIdentifierTail = rule.params.startsWith('\\')
    ? rule.params.match(/^(?:\\(?:[\da-f]{1,6}\s?|[^\r\n\f])|[-_a-z\d])+/i)?.[0] ?? ''
    : '';
  return decodeCssEscapes(`${rule.name}${escapedIdentifierTail}`).toLowerCase() === 'import';
}

function serializeInlineDeclarations(nodes: Array<{ toString(): string }> | undefined): string {
  return nodes?.map((node) => node.toString()).join('; ') ?? '';
}

function hasUnsupportedCssResource(value: string): boolean {
  // Comments are removed before tokenization because CSS comments may split an identifier.
  const parsed = valueParser(value.replace(/\/\*[\s\S]*?\*\//g, ''));
  let unsupported = false;

  parsed.walk((node: CssValueNode) => {
    if (node.type !== 'function') return;
    const functionName = decodeCssEscapes(node.value).toLowerCase();
    if (functionName === 'url') {
      const argument = (node.nodes ?? []).map((part) => part.value).join('').trim();
      if (!cssResourceIsAllowed(argument)) unsupported = true;
      return;
    }

    // CSS image-set() accepts URL strings as well as url() functions.
    if (functionName === 'image-set' || functionName === '-webkit-image-set') {
      for (const part of node.nodes ?? []) {
        if (part.type === 'string' && !cssResourceIsAllowed(part.value)) unsupported = true;
      }
    }
  });

  return unsupported;
}

function sanitizeStylesheet(css: string): string {
  try {
    const root = postcss.parse(css);
    root.walkAtRules((rule) => {
      if (isCssImportRule(rule) || hasUnsupportedCssResource(rule.params)) {
        rule.remove();
      }
    });
    root.walkDecls((declaration) => {
      if (hasUnsupportedCssResource(declaration.value)) declaration.remove();
    });
    return root.toString();
  } catch {
    return '';
  }
}

function sanitizeInlineStyle(style: string): string {
  const sanitized = sanitizeStylesheet(`.__render_policy__ { ${style} }`);
  const declarations = postcss.parse(sanitized).first;
  if (!declarations || declarations.type !== 'rule') return '';
  return serializeInlineDeclarations(declarations.nodes);
}

/**
 * Apply the rendering resource allowlist after server-side asset inlining.
 * Only data:image resources survive on image elements and in CSS; imports,
 * browser-fetched media, and all other resource schemes are removed.
 */
export function applyRenderingResourcePolicy(
  html: string,
  opts: Pick<IsolatedRenderingOptions, 'unembeddableImages'> = {}
): string {
  const dom = new JSDOM(html);
  const { document } = dom.window;

  if (opts.unembeddableImages === 'omit') {
    document.querySelectorAll('img').forEach((image) => {
      const src = image.getAttribute('src') ?? '';
      if (isValidatedInlineImage(src.trim())) return;
      logOmittedImage(src, 'not embedded in the document');
      image.remove();
    });
  }

  document.querySelectorAll('script, iframe, object, embed, link, base').forEach((element) => element.remove());
  document.querySelectorAll('meta[http-equiv="refresh" i]').forEach((element) => element.remove());

  document.querySelectorAll('*').forEach((element) => {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        element.removeAttribute(attribute.name);
        continue;
      }

      if (name === 'style') {
        const style = sanitizeInlineStyle(attribute.value);
        if (style) element.setAttribute('style', style);
        else element.removeAttribute('style');
        continue;
      }

      if (name === 'srcset' || name === 'poster' || name === 'data' || name === 'src') {
        const isAllowedImageSource = element.tagName.toLowerCase() === 'img' && name === 'src' &&
          isValidatedInlineImage(attribute.value.trim());
        if (!isAllowedImageSource) element.removeAttribute(attribute.name);
        continue;
      }

      if ((name === 'href' || name === 'xlink:href') && element.namespaceURI === 'http://www.w3.org/2000/svg') {
        const value = attribute.value.trim();
        if (!value.startsWith('#') && !isValidatedInlineImage(value)) element.removeAttribute(attribute.name);
      }
    }
  });

  document.querySelectorAll('style').forEach((element) => {
    element.textContent = sanitizeStylesheet(element.textContent ?? '').replace(/</g, '\\3c ');
  });

  return `<!DOCTYPE html>${document.documentElement.outerHTML}`;
}

/**
 * Prepare HTML for isolated rendering by fetching remote image assets through
 * safeFetch and embedding only validated image bytes before Chromium sees it.
 */
export async function prepareHtmlForIsolatedRendering(
  html: string,
  opts: IsolatedRenderingOptions = {}
): Promise<string> {
  const withInlineAssets = await resolveRemoteAssets(html, opts);
  return applyRenderingResourcePolicy(withInlineAssets, opts);
}

/** Apply the shared browser request boundary before setting page content. */
export async function configureIsolatedPage(page: Page): Promise<void> {
  await page.setJavaScriptEnabled(false);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = request.url();
    const inlineResource = (request.resourceType() === 'image' && isValidatedInlineImage(url)) ||
      (request.resourceType() === 'font' && /^data:font\/(?:woff2?|ttf|otf);base64,/i.test(url));
    if (inlineResource || url === 'about:blank') {
      void request.continue();
      return;
    }
    void request.abort('blockedbyclient');
  });
}

/**
 * Remove embedded images the browser could not decode (a damaged file, or a format such as HEIC),
 * which would otherwise print their alt text. Call after the page content has loaded.
 */
export async function omitUndecodableImages(page: Page): Promise<void> {
  const omitted = await page.evaluate(async () => {
    const types: string[] = [];
    for (const image of Array.from(document.images)) {
      if (image.naturalWidth > 0) continue;
      try {
        await image.decode();
      } catch {
        types.push(image.src.slice(0, 40).split(/[;,]/)[0]);
        image.remove();
      }
    }
    return types;
  });
  for (const type of omitted) logOmittedImage(type, 'the browser could not decode the image');
}

export interface IsolatedBrowserProvider {
  getBrowser(): Promise<Browser>;
  releaseBrowser(browser: Browser): Promise<void>;
}

interface IsolatedPageOptions extends IsolatedRenderingOptions {
  /** Allow DevTools-injected code to use DOM callbacks after safe markup has loaded under CSP. */
  trustedDevToolsScript?: boolean;
  viewport?: Viewport;
  mediaType?: 'print' | 'screen';
}

export async function withIsolatedRenderingPage<T>(
  provider: IsolatedBrowserProvider,
  html: string,
  render: (page: Page) => Promise<T>,
  options: IsolatedPageOptions = {},
): Promise<T> {
  const prepared = await prepareHtmlForIsolatedRendering(html, options);
  const restrictedHtml = prepared.replace(/<head(?:\s[^>]*)?>/i,
    (head) => `${head}<meta http-equiv="Content-Security-Policy" content="${RENDER_DOCUMENT_CSP}">`);
  const browser = await provider.getBrowser();
  try {
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      try {
        await configureIsolatedPage(page);
        if (options.viewport) await page.setViewport(options.viewport);
        if (options.mediaType) await page.emulateMediaType(options.mediaType);
        await page.setContent(restrictedHtml, { waitUntil: 'load', timeout: 10000 });
        if (options.trustedDevToolsScript) await page.setJavaScriptEnabled(true);
        if (options.unembeddableImages === 'omit') await omitUndecodableImages(page);
        return await render(page);
      } finally {
        await page.close().catch(() => undefined);
      }
    } finally {
      // Closing the private context also closes all its pages.
      try {
        await context.close();
      } catch (error) {
        logger.warn('[isolatedRendering] Failed to close rendering context', { error });
        await browser.close().catch(() => undefined);
      }
    }
  } finally {
    await provider.releaseBrowser(browser).catch((error) => {
      logger.warn('[isolatedRendering] Failed to release Chromium', { error });
    });
  }
}

export function renderIsolatedHtmlToPdf(
  provider: IsolatedBrowserProvider,
  html: string,
  printOptions: PDFOptions,
  options?: IsolatedRenderingOptions,
): Promise<Buffer> {
  return withIsolatedRenderingPage(provider, html, async (page) => Buffer.from(await page.pdf(printOptions)), options);
}
