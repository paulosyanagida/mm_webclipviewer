import type { ClipFormat } from '../types/clip';

export const DEFAULT_MAX_IMPORT_BYTES = 100 * 1024 * 1024; // 100 MiB (REQ-INGEST-03)

/**
 * Normalizes a URL for duplicate detection (ADR-07), matching Rust
 * `webclip_core::state::normalize_canonical_url` byte-for-byte (verified against the
 * shared vectors in tests/fixtures/url-normalization-vectors.json):
 * - Lowercases scheme + authority
 * - Strips default ports (:443 for https, :80 for http)
 * - Strips `#fragment` before any further parsing, so a pathless fragment
 *   (`https://Example.COM:443#sec`) and its root-path form (`https://example.com/#sec`)
 *   converge
 * - Trims trailing `/` on non-root paths
 * - Canonicalizes an empty path to `/` (WHATWG serialization), so presence/absence of
 *   the root slash never splits a duplicate pair — including query-only URLs
 */
/**
 * ADR-07 duplicate detection applies to real web URLs only. The synthetic
 * `file:///local/<name>` key of local imports encodes nothing but the file name, so two
 * different files sharing a name must never merge (Slice 1F-1, mirrors webclip-core).
 */
export function isWebCanonicalUrl(canonicalUrl: string): boolean {
  return canonicalUrl.startsWith('https://') || canonicalUrl.startsWith('http://');
}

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
  const trimmedPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
  const normPath = trimmedPath === '' ? '/' : trimmedPath;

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
 * SVG active-content sanitization (REQ-INGEST-04, Slice 1B).
 * Mirrors `src-tauri/crates/webclip-core/src/svg.rs` exactly so the display payload and the
 * stored original converge on the same sanitized bytes. The scanner is XML-context aware:
 * CDATA sections, comments, and processing instructions are inert text preserved verbatim,
 * while real `<script>` / `<foreignObject>` elements, `on*` attributes, and `javascript:`
 * hrefs are removed.
 */

function isAsciiWsCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isNameCharCode(code: number): boolean {
  // XML Names may contain non-ASCII letters; every structural character the scanner cares
  // about is ASCII, so treating all non-ASCII code units as name characters keeps the tag
  // scan aligned with what an XML parser accepts (mirrors the Rust scanner).
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 95 ||
    code === 58 ||
    code === 46 ||
    code >= 0x80
  );
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

interface SvgAttr {
  spanStart: number;
  spanEnd: number;
  name: string;
  value: string | null;
}

interface SvgStartTag {
  nameLower: string;
  selfClosing: boolean;
  end: number;
  attrs: SvgAttr[];
}

function scanInertRegion(input: string, start: number, terminator: string): number {
  const pos = input.indexOf(terminator, start);
  return pos === -1 ? input.length : pos + terminator.length;
}

function scanStartTag(input: string, start: number): SvgStartTag | null {
  const len = input.length;
  let i = start + 1;
  const nameStart = i;
  while (i < len && isNameCharCode(input.charCodeAt(i))) i += 1;
  const name = input.slice(nameStart, i);
  if (name.length === 0) return null;
  const attrs: SvgAttr[] = [];
  for (;;) {
    const wsStart = i;
    while (i < len && isAsciiWsCode(input.charCodeAt(i))) i += 1;
    if (i >= len) return null;
    const ch = input.charCodeAt(i);
    if (ch === 62) {
      return { nameLower: name.toLowerCase(), selfClosing: false, end: i + 1, attrs };
    }
    if (ch === 47) {
      if (i + 1 < len && input.charCodeAt(i + 1) === 62) {
        return { nameLower: name.toLowerCase(), selfClosing: true, end: i + 2, attrs };
      }
      i += 1;
      continue;
    }
    const attrNameStart = i;
    while (i < len && isNameCharCode(input.charCodeAt(i))) i += 1;
    const attrName = input.slice(attrNameStart, i);
    if (attrName.length === 0) return null;
    let value: string | null = null;
    let j = i;
    while (j < len && isAsciiWsCode(input.charCodeAt(j))) j += 1;
    if (j < len && input.charCodeAt(j) === 61) {
      j += 1;
      while (j < len && isAsciiWsCode(input.charCodeAt(j))) j += 1;
      if (j < len && (input.charCodeAt(j) === 34 || input.charCodeAt(j) === 39)) {
        const quote = input.charCodeAt(j);
        const valStart = j + 1;
        let k = valStart;
        while (k < len && input.charCodeAt(k) !== quote) k += 1;
        if (k >= len) return null;
        value = input.slice(valStart, k);
        i = k + 1;
      } else {
        const valStart = j;
        let k = j;
        while (k < len && !isAsciiWsCode(input.charCodeAt(k)) && input.charCodeAt(k) !== 62) {
          k += 1;
        }
        value = input.slice(valStart, k);
        i = k;
      }
    }
    attrs.push({ spanStart: wsStart, spanEnd: i, name: attrName.toLowerCase(), value });
  }
}

function isEventHandlerAttr(nameLower: string): boolean {
  if (nameLower.length <= 2) return false;
  if (nameLower.charCodeAt(0) !== 111 || nameLower.charCodeAt(1) !== 110) return false;
  for (let i = 2; i < nameLower.length; i += 1) {
    if (!isAsciiAlphaCode(nameLower.charCodeAt(i))) return false;
  }
  return true;
}

function isJavascriptHref(nameLower: string, value: string): boolean {
  // Any namespace prefix can be bound to the XLink namespace, so every `*:href` form is
  // checked, not just the conventional `xlink` prefix (mirrors the Rust scanner).
  if (nameLower !== 'href' && !nameLower.endsWith(':href')) return false;
  // The XML parser decodes character references in attribute values before the scheme is
  // resolved, so the check must decode them too — output bytes stay verbatim regardless.
  const decoded = decodeXmlEntitiesForCheck(value);
  let start = 0;
  while (start < decoded.length && decoded.charCodeAt(start) <= 0x20) start += 1;
  return asciiLower(decoded.slice(start)).startsWith('javascript:');
}

/** ASCII-only lowercase, mirroring Rust `to_ascii_lowercase` exactly. */
function asciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Decodes XML numeric character references (`&#..;` / `&#x..;`) and the five predefined
 * entities for scheme checking only. Invalid or out-of-range code points are left as
 * their literal source text — never throwing — and unknown entities stay verbatim
 * (mirrors the Rust scanner byte-for-byte).
 */
function decodeXmlEntitiesForCheck(value: string): string {
  if (!value.includes('&')) return value;
  const len = value.length;
  let out = '';
  let i = 0;
  while (i < len) {
    if (value.charCodeAt(i) !== 38) {
      out += value[i];
      i += 1;
      continue;
    }
    // Entity bodies are short ASCII-only forms; scan the candidate while it is made of
    // alphanumerics or '#', then require the terminating ';'.
    let j = i + 1;
    while (
      j < len &&
      j - i <= 12 &&
      ((value.charCodeAt(j) >= 48 && value.charCodeAt(j) <= 57) ||
        (value.charCodeAt(j) >= 65 && value.charCodeAt(j) <= 90) ||
        (value.charCodeAt(j) >= 97 && value.charCodeAt(j) <= 122) ||
        value.charCodeAt(j) === 35)
    ) {
      j += 1;
    }
    if (j < len && value.charCodeAt(j) === 59 && j > i + 1) {
      const body = value.slice(i + 1, j);
      let decoded: string | null = null;
      if (body === 'amp') decoded = '&';
      else if (body === 'lt') decoded = '<';
      else if (body === 'gt') decoded = '>';
      else if (body === 'quot') decoded = '"';
      else if (body === 'apos') decoded = "'";
      else if (/^#[xX][0-9a-fA-F]+$/.test(body)) {
        const cp = Number.parseInt(body.slice(2), 16);
        if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) decoded = String.fromCodePoint(cp);
      } else if (/^#[0-9]+$/.test(body)) {
        const cp = Number.parseInt(body.slice(1), 10);
        if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) decoded = String.fromCodePoint(cp);
      }
      if (decoded !== null) {
        out += decoded;
        i = j + 1;
        continue;
      }
    }
    out += '&';
    i += 1;
  }
  return out;
}

function findCloseTagEnd(input: string, start: number, nameLower: string): number | null {
  const len = input.length;
  // Nested same-named opens must not end the dropped region at the inner close tag:
  // depth counts unmatched same-named starts (mirrors the Rust scanner).
  let depth = 0;
  let i = start;
  while (i < len) {
    if (input.charCodeAt(i) !== 60) {
      i += 1;
      continue;
    }
    if (input.startsWith('<![CDATA[', i)) {
      i = scanInertRegion(input, i + 9, ']]>');
      continue;
    }
    if (input.startsWith('<!--', i)) {
      i = scanInertRegion(input, i + 4, '-->');
      continue;
    }
    if (input.startsWith('<?', i)) {
      i = scanInertRegion(input, i + 2, '?>');
      continue;
    }
    if (i + 1 < len && input.charCodeAt(i + 1) === 47) {
      let j = i + 2;
      const closeNameStart = j;
      while (j < len && isNameCharCode(input.charCodeAt(j))) j += 1;
      const closeName = input.slice(closeNameStart, j).toLowerCase();
      let k = j;
      while (k < len && input.charCodeAt(k) !== 62) k += 1;
      const end = k < len ? k + 1 : len;
      if (closeName === nameLower) {
        if (depth === 0) return end;
        depth -= 1;
      }
      i = end;
      continue;
    }
    if (
      i + 1 < len &&
      (isAsciiAlphaCode(input.charCodeAt(i + 1)) ||
        input.charCodeAt(i + 1) === 95 ||
        input.charCodeAt(i + 1) >= 0x80)
    ) {
      const tag = scanStartTag(input, i);
      if (tag) {
        if (tag.nameLower === nameLower && !tag.selfClosing) {
          depth += 1;
        }
        i = tag.end;
        continue;
      }
    }
    i += 1;
  }
  return null;
}

/**
 * True for script/foreignObject element names, including namespace-prefixed forms like
 * `x:script` — a prefix bound to the SVG namespace still executes (mirrors the Rust scanner).
 */
function isActiveElementName(nameLower: string): boolean {
  return (
    nameLower === 'script' ||
    nameLower.endsWith(':script') ||
    nameLower === 'foreignobject' ||
    nameLower.endsWith(':foreignobject')
  );
}

function scanSvg(input: string): { output: string; dangers: number } {
  const len = input.length;
  let out = '';
  let dangers = 0;
  let i = 0;
  while (i < len) {
    if (input.startsWith('<![CDATA[', i)) {
      const end = scanInertRegion(input, i + 9, ']]>');
      out += input.slice(i, end);
      i = end;
      continue;
    }
    if (input.startsWith('<!--', i)) {
      const end = scanInertRegion(input, i + 4, '-->');
      out += input.slice(i, end);
      i = end;
      continue;
    }
    if (input.startsWith('<?', i)) {
      const end = scanInertRegion(input, i + 2, '?>');
      out += input.slice(i, end);
      i = end;
      continue;
    }
    if (input.startsWith('<!', i)) {
      const end = scanInertRegion(input, i + 2, '>');
      out += input.slice(i, end);
      i = end;
      continue;
    }
    if (input.charCodeAt(i) === 60 && i + 1 < len && input.charCodeAt(i + 1) === 47) {
      const end = scanInertRegion(input, i + 2, '>');
      out += input.slice(i, end);
      i = end;
      continue;
    }
    if (
      input.charCodeAt(i) === 60 &&
      i + 1 < len &&
      (isAsciiAlphaCode(input.charCodeAt(i + 1)) ||
        input.charCodeAt(i + 1) === 95 ||
        input.charCodeAt(i + 1) === 58 ||
        input.charCodeAt(i + 1) >= 0x80)
    ) {
      const tag = scanStartTag(input, i);
      if (tag === null) {
        out += '<';
        i += 1;
        continue;
      }
      const isActiveElement = isActiveElementName(tag.nameLower);
      if (isActiveElement) {
        dangers += 1;
        if (tag.selfClosing) {
          i = tag.end;
        } else {
          const closeEnd = findCloseTagEnd(input, tag.end, tag.nameLower);
          i = closeEnd === null ? len : closeEnd;
        }
        continue;
      }
      let rebuilt = '';
      let cursor = i;
      for (const attr of tag.attrs) {
        const remove =
          isEventHandlerAttr(attr.name) ||
          (attr.value !== null && isJavascriptHref(attr.name, attr.value));
        if (remove) {
          dangers += 1;
          rebuilt += input.slice(cursor, attr.spanStart);
          cursor = attr.spanEnd;
        }
      }
      rebuilt += input.slice(cursor, tag.end);
      out += rebuilt;
      i = tag.end;
      continue;
    }
    out += input[i];
    i += 1;
  }
  return { output: out, dangers };
}

/**
 * Strips active SVG content (`<script>`, `<foreignObject>`, inline `on*` handlers,
 * `javascript:` hrefs) before storing or displaying imported SVG clips (REQ-INGEST-04).
 * CDATA sections, comments, and processing instructions are inert text and preserved
 * verbatim; identical algorithm to the Rust-side scanner so re-sanitization is a no-op.
 */
export function sanitizeSvgContent(rawSvg: string): string {
  return scanSvg(rawSvg).output;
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

/**
 * RFC3339 seconds-precision UTC timestamp matching `webclip-core` `now_iso_timestamp`
 * byte-for-byte (`YYYY-MM-DDTHH:MM:SSZ` — no milliseconds).
 */
export function nowIsoSeconds(date?: Date): string {
  return (date ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Directory slug sanitization matching `webclip-core` `sanitize_slug` byte-for-byte:
 * ASCII alphanumerics lowercase, everything else collapses to single dashes, leading /
 * trailing dashes trimmed, 32-char cap, empty falls back to `clip`.
 */
export function sanitizeSlug(raw: string): string {
  let out = '';
  let prevDash = false;
  for (const ch of raw) {
    if (/^[a-zA-Z0-9]$/.test(ch)) {
      out += ch.toLowerCase();
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += '-';
      prevDash = true;
    }
    if (out.length >= 32) break;
  }
  const trimmed = out.replace(/^-+|-+$/g, '');
  return trimmed.length > 0 ? trimmed : 'clip';
}

/**
 * Original-binary file name matching `webclip-core` `original_file_name` byte-for-byte:
 * the extension comes from the import file name when present (ASCII alphanumerics only,
 * 12-char cap, lowercase) and otherwise falls back per format.
 */
export function originalFileName(format: ClipFormat, fileName?: string): string {
  let extFromName: string | null = null;
  if (fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot >= 0 && dot < fileName.length - 1) {
      const cleaned = fileName
        .slice(dot + 1)
        .replace(/[^a-zA-Z0-9]/g, '')
        .slice(0, 12)
        .toLowerCase();
      if (cleaned.length > 0) extFromName = cleaned;
    }
  }
  const fallback =
    format === 'html'
      ? 'html'
      : format === 'pdf'
        ? 'pdf'
        : format === 'image'
          ? 'png'
          : format === 'video'
            ? 'mp4'
            : format === 'epub'
              ? 'epub'
              : 'bin';
  return `original.${extFromName ?? fallback}`;
}
