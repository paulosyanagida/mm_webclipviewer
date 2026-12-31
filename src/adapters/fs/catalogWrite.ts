/**
 * REQ-DUAL-03c / ADR-16 — `catalog.jsonl` (schema v1.1) writing for Workspace mode.
 *
 * Byte-shape parity with `webclip-core` `write_catalog_jsonl_atomic`: serde_json emits
 * every struct field in declaration order with no `skip_serializing_if`, so absent
 * optionals serialize as explicit `null`, `link_only` is always present, and `children`
 * is always an array. TS objects are built in exactly that key order — `JSON.stringify`
 * preserves insertion order — and non-ASCII characters stay raw UTF-8 in both serializers.
 * One JSON record per line, each line terminated with `\n`.
 */
import type { CatalogBundleChildWire, CatalogRecordWire } from './catalogRead';

/** Serde declaration order — do not reorder (byte-shape parity with `webclip-core`). */
export function serializeCatalogRecord(rec: CatalogRecordWire): string {
  const ordered = {
    schema: rec.schema ?? 1,
    id: rec.id,
    title: rec.title,
    url: rec.url,
    host: rec.host,
    format: rec.format,
    path: rec.path,
    file_stem: rec.file_stem,
    saved_at: rec.saved_at,
    updated_at: rec.updated_at,
    size_bytes: rec.size_bytes,
    excerpt: rec.excerpt,
    cover_url: rec.cover_url ?? null,
    cover_path: rec.cover_path ?? null,
    link_only: rec.link_only === true,
    pages: rec.pages ?? null,
    duration_sec: rec.duration_sec ?? null,
    dimensions: rec.dimensions ?? null,
    children: (rec.children ?? []).map((child) => serializeChildObject(child)),
  };
  return JSON.stringify(ordered);
}

function serializeChildObject(child: CatalogBundleChildWire): Record<string, unknown> {
  return {
    id: child.id,
    title: child.title,
    url: child.url,
    host: child.host,
    file_rel_path: child.file_rel_path,
    saved_at: child.saved_at,
    updated_at: child.updated_at,
    size_bytes: child.size_bytes,
    excerpt: child.excerpt,
    headings: [...(child.headings ?? [])],
  };
}

/** Serializes the whole catalog — one record per line, trailing newline on every line. */
export function serializeCatalogJsonl(records: readonly CatalogRecordWire[]): string {
  return records.map((rec) => `${serializeCatalogRecord(rec)}\n`).join('');
}
