/**
 * Strict EPUB chapter sanitization (REQ-INGEST-03 / REQ-DUAL-02).
 *
 * Two passes: DOMPurify removes active content (scripts, event handlers, javascript:
 * URLs, dangerous elements), then a deterministic DOM pass enforces the zero-network
 * contract — every remaining URL is either dropped or resolved inside the archive
 * through the caller's resolver. Only PNG/JPEG/WebP/GIF images resolve; everything
 * else (media, documents, external anything) is removed.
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
  const pass1 = DOMPurify.sanitize(bodyHtml, {
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: ['srcset', 'style', 'formaction', 'xlink:href'],
  });

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(`<body>${pass1}</body>`, 'text/html');
  } catch {
    return '';
  }

  // --- Pass 2: deterministic URL enforcement ---------------------------------
  // Images: in-archive + allowed extension + resolver success, or removal.
  for (const img of Array.from(doc.querySelectorAll('img, image'))) {
    const rawSrc = img.getAttribute('src') ?? img.getAttribute('href') ?? '';
    if (!rawSrc || isExternalUrl(rawSrc)) {
      img.remove();
      continue;
    }
    const { path } = splitFragmentless(rawSrc);
    const archivePath = decodeSafely(resolveArchivePath(chapterBaseDir, path));
    if (!IMAGE_EXTENSIONS.has(imageExtension(archivePath))) {
      img.remove();
      continue;
    }
    const resolved = resolveImage(archivePath);
    if (!resolved) {
      img.remove();
      continue;
    }
    img.setAttribute('src', resolved);
    img.removeAttribute('srcset');
    img.removeAttribute('href');
  }

  // Anchors: strip every external/unsafe href — links become inert text rather than
  // navigation vectors. In-archive and fragment navigation stays for chapter jumps.
  for (const anchor of Array.from(doc.querySelectorAll('a'))) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    if (isExternalUrl(href) || href.trim().toLowerCase().startsWith('javascript:')) {
      anchor.removeAttribute('href');
    }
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
