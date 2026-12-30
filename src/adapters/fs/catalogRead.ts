/**
 * REQ-DUAL-03c / ADR-16 — `catalog.jsonl` (schema v1.1) reading for Workspace mode.
 *
 * The wire format is one snake_case JSON record per non-empty line, byte-identical to what
 * `webclip-core` writes. Corrupt lines never crash the whole read: they are skipped and
 * counted as diagnostics, matching the fail-soft resilience the desktop applies on load.
 */

import { formatSizeLabel } from '../../core/ingest/ingestLogic';
import type { BundleChild, ClipFormat, ClipItem } from '../../core/types/clip';

export interface CatalogRecordWire {
  readonly schema?: number;
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly format: string;
  readonly path: string;
  readonly file_stem: string;
  readonly saved_at: string;
  readonly updated_at: string;
  readonly size_bytes: number;
  readonly excerpt: string;
  readonly cover_url?: string;
  readonly cover_path?: string;
  readonly link_only?: boolean;
  readonly pages?: number;
  readonly duration_sec?: number;
  readonly dimensions?: string;
  readonly children?: readonly CatalogBundleChildWire[];
}

export interface CatalogBundleChildWire {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly file_rel_path: string;
  readonly saved_at: string;
  readonly updated_at: string;
  readonly size_bytes: number;
  readonly excerpt: string;
  readonly headings?: readonly string[];
}

export interface CatalogParseResult {
  readonly records: readonly CatalogRecordWire[];
  readonly skippedLines: number;
}

const VALID_FORMATS: ReadonlySet<string> = new Set([
  'html',
  'pdf',
  'image',
  'video',
  'epub',
  'bundle',
]);

/** Mirrors `webclip-core` `format_duration_sec` so wire labels stay identical across runtimes. */
export function formatDurationSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

/** Type-safe string extraction: scalar type garbage degrades to `undefined`, never throws. */
function strOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Validates one raw bundle child entry, returning a sanitized wire child or `null` when
 * required string fields are missing. `headings` adopts string elements only — a corrupt
 * child never crashes the connection nor poisons its valid siblings.
 */
function sanitizeBundleChild(raw: unknown): CatalogBundleChildWire | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== 'string' ||
    rec.id.length === 0 ||
    typeof rec.title !== 'string' ||
    typeof rec.file_rel_path !== 'string' ||
    rec.file_rel_path.length === 0
  ) {
    return null;
  }
  return {
    id: rec.id,
    title: rec.title,
    url: strOrUndefined(rec.url) ?? '',
    host: strOrUndefined(rec.host) ?? '',
    file_rel_path: rec.file_rel_path,
    saved_at: strOrUndefined(rec.saved_at) ?? '',
    updated_at: strOrUndefined(rec.updated_at) ?? '',
    size_bytes: numOrUndefined(rec.size_bytes) ?? 0,
    excerpt: strOrUndefined(rec.excerpt) ?? '',
    headings: Array.isArray(rec.headings)
      ? rec.headings.filter((h): h is string => typeof h === 'string')
      : [],
  };
}

/**
 * Sanitizes one parsed catalog record: scalar type garbage degrades to safe defaults,
 * a non-array `children` field is invalidated (the record itself survives — the bundle
 * simply has no readable children), and each array entry is validated individually.
 */
function sanitizeCatalogRecord(parsed: Record<string, unknown>): CatalogRecordWire {
  const children = Array.isArray(parsed.children)
    ? parsed.children
        .map((c) => sanitizeBundleChild(c))
        .filter((c): c is CatalogBundleChildWire => c !== null)
    : undefined;
  const coverUrl = strOrUndefined(parsed.cover_url);
  const coverPath = strOrUndefined(parsed.cover_path);
  const pages = numOrUndefined(parsed.pages);
  const durationSec = numOrUndefined(parsed.duration_sec);
  const dimensions = strOrUndefined(parsed.dimensions);
  return {
    ...(typeof parsed.schema === 'number' ? { schema: parsed.schema } : {}),
    id: parsed.id as string,
    title: parsed.title as string,
    url: strOrUndefined(parsed.url) ?? '',
    host: strOrUndefined(parsed.host) ?? '',
    format: strOrUndefined(parsed.format) ?? '',
    path: strOrUndefined(parsed.path) ?? '',
    file_stem: strOrUndefined(parsed.file_stem) ?? '',
    saved_at: strOrUndefined(parsed.saved_at) ?? '',
    updated_at: strOrUndefined(parsed.updated_at) ?? '',
    size_bytes: numOrUndefined(parsed.size_bytes) ?? 0,
    excerpt: strOrUndefined(parsed.excerpt) ?? '',
    ...(coverUrl !== undefined ? { cover_url: coverUrl } : {}),
    ...(coverPath !== undefined ? { cover_path: coverPath } : {}),
    ...(parsed.link_only === true ? { link_only: true } : {}),
    ...(pages !== undefined ? { pages } : {}),
    ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
    ...(children !== undefined ? { children } : {}),
  };
}

/** Parses `catalog.jsonl` line by line, skipping blank lines and unparseable records. */
export function parseCatalogJsonl(text: string): CatalogParseResult {
  const records: CatalogRecordWire[] = [];
  let skippedLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as Record<string, unknown>).id !== 'string' ||
        ((parsed as Record<string, unknown>).id as string).length === 0 ||
        typeof (parsed as Record<string, unknown>).title !== 'string'
      ) {
        skippedLines += 1;
        continue;
      }
      records.push(sanitizeCatalogRecord(parsed as Record<string, unknown>));
    } catch {
      skippedLines += 1;
    }
  }
  return { records, skippedLines };
}

/** Catalog ISO timestamps map to the UI wire format `YYYY-MM-DD` (first 10 chars). */
export function isoToWireDate(iso: string): string {
  return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : '';
}

/**
 * Normalizes the clip directory path to its canonical trailing-slash form. `webclip-core`
 * always writes it, but a hand-edited or corrupt catalog may drop it — every consumer
 * (`article.md` reads, companion paths, cover ownership checks) joins with simple string
 * concatenation, so the canonical form is enforced once here.
 */
export function normalizeClipDirPath(path: string): string {
  if (path.length === 0 || path.endsWith('/')) return path;
  return `${path}/`;
}

/**
 * Converts one catalog record into a `ClipItem` metadata shell. Mutable state
 * (collection/tags/unread/fav/trashedAt) is overlaid from `workspace-state.json` by the
 * caller; content (`body`, `originalHtml`) stays empty until lazy detail reads.
 */
export function wireToClipItem(
  rec: CatalogRecordWire,
  state?: {
    readonly collection?: string;
    readonly tags?: readonly string[];
    readonly unread?: boolean;
    readonly fav?: boolean;
    readonly trashedAt?: string | null;
  },
): ClipItem {
  const format = (VALID_FORMATS.has(rec.format) ? rec.format : 'html') as ClipFormat;
  return {
    id: rec.id,
    title: rec.title,
    host: rec.host ?? '',
    url: rec.url ?? '',
    format,
    saved: isoToWireDate(rec.saved_at),
    updated: isoToWireDate(rec.updated_at),
    collection: state?.collection ?? '未分類',
    tags: [...(state?.tags ?? [])],
    unread: state?.unread ?? true,
    fav: state?.fav ?? false,
    path: normalizeClipDirPath(rec.path ?? ''),
    fileStem: rec.file_stem ?? rec.id,
    excerpt: rec.excerpt ?? '',
    size: formatSizeLabel(rec.size_bytes ?? 0),
    body: '',
    ...(rec.cover_url !== undefined ? { coverUrl: rec.cover_url } : {}),
    ...(rec.cover_path !== undefined ? { coverPath: rec.cover_path } : {}),
    ...(rec.link_only === true ? { linkOnly: true } : {}),
    ...(rec.pages !== undefined ? { pages: rec.pages } : {}),
    ...(typeof rec.duration_sec === 'number'
      ? { duration: formatDurationSec(rec.duration_sec) }
      : {}),
    ...(typeof rec.dimensions === 'string' ? { dimensions: rec.dimensions } : {}),
    ...(typeof state?.trashedAt === 'string' && state.trashedAt
      ? { trashedAt: state.trashedAt }
      : {}),
  };
}

/** Converts catalog bundle children into UI `BundleChild` rows in stable input order. */
export function wireToBundleChildren(
  bundleId: string,
  children: readonly CatalogBundleChildWire[] | undefined,
): readonly BundleChild[] {
  return (children ?? []).map((child, index) => ({
    id: child.id,
    bundleId,
    sortOrder: index,
    title: child.title,
    url: child.url ?? '',
    host: child.host ?? '',
    fileRelPath: child.file_rel_path,
    excerpt: child.excerpt ?? '',
    headings: [...(child.headings ?? [])],
    saved: isoToWireDate(child.saved_at),
    updated: isoToWireDate(child.updated_at),
    sizeBytes: child.size_bytes ?? 0,
    unread: false,
    fav: false,
  }));
}
