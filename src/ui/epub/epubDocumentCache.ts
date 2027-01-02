/**
 * Shared EPUB document loader cache (Slice 4B).
 *
 * The viewer surface and the inspector outline both need the parsed package of the
 * same book — parsing twice would duplicate the original-binary read and the XML
 * work. Parses are pure and the archive handle is read-only, so a tiny FIFO cache
 * keyed by item id PLUS a content fingerprint is sufficient; no refcounting is required (unlike the pdf.js
 * engine, nothing here owns a worker). Capacity is deliberately small so memory
 * pressure from large books stays bounded.
 */
import type { EpubPackage } from '../../core/epub/epubPath';
import { openZipArchive, type ZipArchive } from '../../core/epub/zipReader';
import { parseEpubPackage } from './epubParser';

export interface LoadedEpub {
  readonly pkg: EpubPackage;
  readonly archive: ZipArchive;
}

export type LoadEpubResult =
  { readonly ok: true; readonly document: LoadedEpub } | { readonly ok: false };

const CACHE_CAPACITY = 2;
const cache = new Map<string, Promise<LoadEpubResult>>();

/**
 * FNV-1a over the whole byte string — fast, deterministic, dependency-free. The
 * cache key includes it (plus the byte length) so a book replaced under the same
 * item id — workspace switch, re-import, corruption repair — can never resolve to
 * the stale parse of the previous bytes.
 */
function contentHash(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hash ^= bytes[i] ?? 0;
    // 32-bit FNV prime multiply, kept in uint32 range.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

async function load(bytes: Uint8Array): Promise<LoadEpubResult> {
  try {
    const zipResult = await openZipArchive(bytes);
    if (!zipResult.ok) return { ok: false };
    const pkg = await parseEpubPackage(zipResult.archive);
    if (!pkg) return { ok: false };
    return { ok: true, document: { pkg, archive: zipResult.archive } };
  } catch {
    // Corrupt or hostile bytes must never throw into the UI — fallback is the contract.
    return { ok: false };
  }
}

/** Loads (or reuses) the parsed EPUB for one item. Never throws. */
export function loadEpubDocument(itemId: string, bytes: Uint8Array): Promise<LoadEpubResult> {
  const key = `${itemId}:${bytes.byteLength}:${contentHash(bytes)}`;
  const cached = cache.get(key);
  if (cached) return cached;
  // Evict every stale entry for this item id — the book was replaced and the old
  // parse must never be served again, whatever the fingerprint collision policy.
  for (const existing of Array.from(cache.keys())) {
    if (existing.startsWith(`${itemId}:`) && existing !== key) cache.delete(existing);
  }
  const promise = load(bytes);
  cache.set(key, promise);
  if (cache.size > CACHE_CAPACITY) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return promise;
}

/** Test hook — drops every cached parse. */
export function clearEpubDocumentCacheForTests(): void {
  cache.clear();
}
