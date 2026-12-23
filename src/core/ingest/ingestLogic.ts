import type { ClipFormat } from '../types/clip';

export const DEFAULT_MAX_IMPORT_BYTES = 100 * 1024 * 1024; // 100 MiB (REQ-INGEST-03)

/**
 * Normalizes a URL for duplicate detection (ADR-07), matching Rust
 * `webclip_core::state::normalize_canonical_url` byte-for-byte:
 * - Lowercases scheme + authority
 * - Strips default ports (:443 for https, :80 for http)
 * - Strips `#fragment`
 * - Trims trailing `/` on non-root paths
 */
export function normalizeCanonicalUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withoutFrag = trimmed.split('#')[0] ?? trimmed;
  const schemeSep = withoutFrag.indexOf('://');
  if (schemeSep < 0) return withoutFrag;

  const scheme = withoutFrag.slice(0, schemeSep).toLowerCase();
  const rest = withoutFrag.slice(schemeSep + 3);
  const authorityMatch = rest.match(/[/?]/);
  const authorityEnd = authorityMatch?.index ?? rest.length;
  const authorityRaw = rest.slice(0, authorityEnd);
  const pathAndQuery = rest.slice(authorityEnd);

  let authority = authorityRaw.toLowerCase();
  if (
    (scheme === 'https' && authority.endsWith(':443')) ||
    (scheme === 'http' && authority.endsWith(':80'))
  ) {
    authority = authority.slice(0, authority.lastIndexOf(':'));
  }

  const qIdx = pathAndQuery.indexOf('?');
  const rawPath = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
  const query = qIdx >= 0 ? pathAndQuery.slice(qIdx + 1) : '';
  const normPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;

  return query
    ? `${scheme}://${authority}${normPath}?${query}`
    : `${scheme}://${authority}${normPath}`;
}

/**
 * Extracts host name from an HTTP/HTTPS URL safely without throwing on malformed URLs.
 */
export function extractHostFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Detects ClipFormat from file name extension or MIME type (REQ-INGEST-01).
 */
export function detectFormatFromFileName(fileName: string, mimeType = ''): ClipFormat {
  const lower = fileName.trim().toLowerCase();
  const mime = mimeType.trim().toLowerCase();
  if (lower.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
  if (lower.endsWith('.epub') || mime === 'application/epub+zip') return 'epub';
  if (/\.(png|jpe?g|webp|gif|svg|avif)$/.test(lower) || mime.startsWith('image/')) {
    return 'image';
  }
  if (/\.(mp4|webm|mov|m4v)$/.test(lower) || mime.startsWith('video/')) {
    return 'video';
  }
  return 'html';
}

/**
 * Detects ClipFormat hint from a URL string (e.g., PDF link or YouTube/Vimeo video link).
 */
export function detectFormatFromUrl(rawUrl: string): ClipFormat {
  const lower = rawUrl.trim().toLowerCase();
  if (/\.pdf(?:[?#]|$)/.test(lower)) return 'pdf';
  if (/\.epub(?:[?#]|$)/.test(lower)) return 'epub';
  if (/\.(png|jpe?g|webp|gif|svg)(?:[?#]|$)/.test(lower)) return 'image';
  if (/(youtube\.com\/watch|youtu\.be\/|vimeo\.com\/)/.test(lower)) return 'video';
  return 'html';
}

/**
 * Strips active SVG content (`<script>`, `<foreignObject>`, inline `on*` handlers,
 * `javascript:` hrefs) before storing or displaying imported SVG clips (REQ-INGEST-04).
 */
export function sanitizeSvgContent(rawSvg: string): string {
  return rawSvg
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|[^\s>]*javascript:[^\s>]*)/gi,
      '',
    );
}

/**
 * Formats byte size into human-readable UI string matching Rust `format_size_bytes`.
 */
export function formatSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.round(bytes)} B`;
}

/**
 * Validates file size against the configurable import warning threshold (REQ-INGEST-03).
 */
export function checkImportSizeWarning(
  sizeBytes: number,
  maxSizeMb = 100,
): { readonly exceedsLimit: boolean; readonly warning: string | null } {
  const limitBytes = Math.max(1, maxSizeMb) * 1024 * 1024;
  if (sizeBytes <= limitBytes) {
    return { exceedsLimit: false, warning: null };
  }
  return {
    exceedsLimit: true,
    warning: `ファイルサイズ（${formatSizeLabel(sizeBytes)}）が上限（${maxSizeMb} MB）を超えています。リンクのみ保存へ退避できます。`,
  };
}

/**
 * Builds an immutable conflict backup filename (`<stem>_note.conflict-<stamp>.md`, ADR-09).
 */
export function buildConflictBackupFileName(fileStem: string, nowIso?: string): string {
  const safeStem = fileStem.trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'clip';
  const stamp = (nowIso ?? new Date().toISOString()).replace(/[:.]/g, '-');
  return `${safeStem}_note.conflict-${stamp}.md`;
}

/**
 * Extracts a clean plain-text excerpt from HTML or Markdown body text.
 */
export function buildExcerpt(text: string, maxLen = 140): string {
  const plain = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#>*`[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trimEnd()}…`;
}
