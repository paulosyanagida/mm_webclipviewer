/**
 * Chapter content preparation (REQ-DOC-03d / REQ-INGEST-03 / REQ-DUAL-02).
 *
 * Bridges the archive and the sanitizer: scans the raw chapter XHTML for
 * in-archive image references, inflates exactly those entries, mints one object
 * URL per image, and sanitizes with a resolver backed by that map. The caller
 * owns the returned object URLs and revokes them on chapter/item switch and
 * unmount — nothing here retains global state.
 */
import { resolveArchivePath } from '../../core/epub/epubPath';
import type { ZipArchive } from '../../core/epub/zipReader';
import { sanitizeChapterHtml } from './epubSanitize';

export interface PreparedChapter {
  /** Sanitized body HTML with in-archive images pointing at object URLs. */
  readonly html: string;
  /** Every object URL minted for this chapter — the caller must revoke all. */
  readonly objectUrls: readonly string[];
}

export interface PrepareChapterDeps {
  /** Injectable for tests — the browser default is URL.createObjectURL. */
  readonly createObjectUrl?: (blob: Blob) => string;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function extensionOf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx < 0 ? '' : path.slice(idx).toLowerCase();
}

function isExternalReference(ref: string): boolean {
  const trimmed = ref.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('file:') ||
    trimmed.startsWith('javascript:')
  );
}

/** Collects candidate in-archive image paths referenced by the raw chapter. */
export function collectChapterImagePaths(xhtml: string, baseDir: string): readonly string[] {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xhtml, 'text/html');
  } catch {
    return [];
  }
  const paths = new Set<string>();
  for (const img of Array.from(doc.querySelectorAll('img, image'))) {
    const raw = (img.getAttribute('src') ?? img.getAttribute('href') ?? '').split('#')[0] ?? '';
    if (!raw || isExternalReference(raw)) continue;
    const mime = MIME_BY_EXTENSION[extensionOf(raw)];
    if (!mime) continue;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Undecodable sequences resolve literally — they simply never match an entry.
    }
    paths.add(resolveArchivePath(baseDir, decoded));
  }
  return Array.from(paths);
}

/**
 * Prepares one chapter for rendering. Never throws: unreadable entries simply
 * produce no object URL, and the sanitizer drops any image it cannot resolve.
 */
export async function prepareChapterHtml(
  archive: ZipArchive,
  baseDir: string,
  xhtml: string,
  deps: PrepareChapterDeps = {},
): Promise<PreparedChapter> {
  const createObjectUrl = deps.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
  const imagePaths = collectChapterImagePaths(xhtml, baseDir);
  const objectUrlByPath = new Map<string, string>();
  const objectUrls: string[] = [];

  await Promise.all(
    imagePaths.map(async (path) => {
      const bytes = await archive.readFile(path).catch(() => null);
      if (!bytes || bytes.length === 0) return;
      const mime = MIME_BY_EXTENSION[extensionOf(path)] ?? 'application/octet-stream';
      // Copy into a fresh ArrayBuffer so the Blob never aliases the archive buffer.
      const copy = new Uint8Array(bytes);
      const url = createObjectUrl(new Blob([copy.buffer as ArrayBuffer], { type: mime }));
      objectUrlByPath.set(path, url);
      objectUrls.push(url);
    }),
  );

  const html = sanitizeChapterHtml(
    xhtml,
    baseDir,
    (archivePath) => objectUrlByPath.get(archivePath) ?? null,
  );
  return { html, objectUrls };
}
