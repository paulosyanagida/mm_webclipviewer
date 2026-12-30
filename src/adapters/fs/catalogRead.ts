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

/** Parses `catalog.jsonl` line by line, skipping blank lines and unparseable records. */
export function parseCatalogJsonl(text: string): CatalogParseResult {
  const records: CatalogRecordWire[] = [];
  let skippedLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as CatalogRecordWire;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof parsed.id !== 'string' ||
        parsed.id.length === 0 ||
        typeof parsed.title !== 'string'
      ) {
        skippedLines += 1;
        continue;
      }
      records.push(parsed);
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
    path: rec.path ?? '',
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
