/**
 * Strict EPUB chapter sanitization (REQ-INGEST-03 / REQ-DUAL-02).
 *
 * Two passes: DOMPurify removes active content (scripts, event handlers, javascript:
 * URLs, dangerous elements), then a deterministic DOM pass enforces the zero-network
 * contract — every element's URL-bearing attributes are whitelisted per kind:
 * only PNG/JPEG/WebP/GIF images (HTML img and SVG image alike) resolve to object
 * URLs inside the archive, SVG use keeps same-document fragments only, anchors
 * keep relative/fragment hrefs, and all external/data:/file:/javascript: values
 * are removed everywhere else.
 */
import DOMPurify from 'dompurify';
import { resolveArchivePath } from '../../core/epub/epubPath';

const FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'form',
  'style',
  'link',
  'base',
  'meta',
  'foreignObject',
  'video',
  'audio',
  'source',
  'track',
  'input',
  'button',
  'select',
  'textarea',
];

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function isExternalUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('file:')
  );
}

function imageExtension(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx < 0 ? '' : path.slice(idx).toLowerCase();
}

/**
 * Sanitizes one chapter document. `resolveImage` maps an archive-internal absolute
 * path to a displayable URL (object URL) or null when unavailable — images whose
 * path cannot resolve are dropped entirely.
 */
export function sanitizeChapterHtml(
  xhtml: string,
  chapterBaseDir: string,
  resolveImage: (archivePath: string) => string | null,
): string {
  // Extract the body content first — head matter (style/title/meta) never passes through.
  let bodyHtml = xhtml;
  try {
    const doc = new DOMParser().parseFromString(xhtml, 'text/html');
    bodyHtml = doc.body?.innerHTML ?? '';
  } catch {
    bodyHtml = '';
  }

  // DOMPurify's default URI policy already drops dangerous schemes (javascript:,
  // data:text/html, vbscript:) while keeping relative references; pass 2 then
  // enforces the zero-external-network contract deterministically.
  // `use` is not in DOMPurify's default allowlist — pass it through so the
  // deterministic pass 2 (not blind deletion) can enforce the fragment-only rule.
  const pass1 = DOMPurify.sanitize(bodyHtml, {
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: ['srcset', 'style', 'formaction', 'xlink:href'],
    ADD_TAGS: ['use'],
  });

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(`<body>${pass1}</body>`, 'text/html');
  } catch {
    return '';
  }

  // --- Pass 2: deterministic URL enforcement ---------------------------------
  // Every element is scanned; URL-bearing attributes are strictly whitelisted by
  // element kind. Only the blob: URLs minted by the resolver survive — everything
  // external, protocol-relative, data:, file: or javascript: is removed.
  const URL_ATTRIBUTES = [
    'href',
    'xlink:href',
    'src',
    'poster',
    'background',
    'data',
    'action',
    'formaction',
    'cite',
    'longdesc',
    'ping',
    'srcset',
  ];
  const hasExternalScheme = (value: string): boolean =>
    isExternalUrl(value) || value.trim().toLowerCase().startsWith('javascript:');
  const stripUrlAttributesExcept = (el: Element, keep: readonly string[]) => {
    for (const attr of URL_ATTRIBUTES) {
      if (keep.includes(attr)) continue;
      el.removeAttribute(attr);
    }
  };

  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const tag = el.localName;

    if (tag === 'img') {
      // HTML images: in-archive + allowed extension + resolver success, or removal.
      const rawSrc = el.getAttribute('src') ?? '';
      let resolved: string | null = null;
      if (rawSrc && !hasExternalScheme(rawSrc)) {
        const { path } = splitFragmentless(rawSrc);
        const archivePath = decodeSafely(resolveArchivePath(chapterBaseDir, path));
        if (IMAGE_EXTENSIONS.has(imageExtension(archivePath))) {
          resolved = resolveImage(archivePath);
        }
      }
      if (!resolved) {
        el.remove();
        continue;
      }
      stripUrlAttributesExcept(el, []);
      el.setAttribute('src', resolved);
      continue;
    }

    if (tag === 'image') {
      // SVG images reference paint via href (SVG2) — never src. Same in-archive rule.
      const rawHref = el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '';
      let resolved: string | null = null;
      if (rawHref && !hasExternalScheme(rawHref)) {
        const { path } = splitFragmentless(rawHref);
        const archivePath = decodeSafely(resolveArchivePath(chapterBaseDir, path));
        if (IMAGE_EXTENSIONS.has(imageExtension(archivePath))) {
          resolved = resolveImage(archivePath);
        }
      }
      if (!resolved) {
        el.remove();
        continue;
      }
      stripUrlAttributesExcept(el, []);
      el.setAttribute('href', resolved);
      continue;
    }

    if (tag === 'use') {
      // SVG use: same-document fragment references only — anything else is a
      // network vector (or a smuggled external sprite) and the attribute is dropped.
      for (const attr of ['href', 'xlink:href']) {
        const value = el.getAttribute(attr);
        if (value !== null && !value.trim().startsWith('#')) {
          el.removeAttribute(attr);
        }
      }
      stripUrlAttributesExcept(el, ['href']);
      continue;
    }

    if (tag === 'a') {
      // Anchors: relative in-archive paths and fragments survive for chapter jumps;
      // external schemes are stripped so links become inert text. `ping` is a
      // network beacon by design — stripped unconditionally whatever its value.
      const href = el.getAttribute('href');
      if (href !== null && hasExternalScheme(href)) {
        el.removeAttribute('href');
      }
      el.removeAttribute('ping');
      stripUrlAttributesExcept(el, ['href']);
      continue;
    }

    // Every other element — HTML or SVG (feImage, animate, …): all URL-bearing
    // attributes are stripped wholesale. None of them is load-bearing in a local
    // reading surface (media/embed elements are already forbidden in pass 1), so
    // blanket removal is the strictest correct policy — no external fetch can
    // survive on any element.
    stripUrlAttributesExcept(el, []);
  }

  // No element may retain a srcset/style attribute — belt-and-braces after pass 1.
  for (const el of Array.from(doc.querySelectorAll('[srcset]'))) el.removeAttribute('srcset');
  for (const el of Array.from(doc.querySelectorAll('[style]'))) el.removeAttribute('style');

  return doc.body?.innerHTML ?? '';
}

function splitFragmentless(ref: string): { path: string } {
  const idx = ref.indexOf('#');
  return { path: idx < 0 ? ref : ref.slice(0, idx) };
}

function decodeSafely(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
