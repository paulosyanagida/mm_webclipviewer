/**
 * Shared EPUB document loader cache (Slice 4B).
 *
 * The viewer surface and the inspector outline both need the parsed package of the
 * same book — parsing twice would duplicate the original-binary read and the XML
 * work. Parses are pure and the archive handle is read-only, so a tiny FIFO cache
 * keyed by item id is sufficient; no refcounting is required (unlike the pdf.js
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
  const cached = cache.get(itemId);
  if (cached) return cached;
  const promise = load(bytes);
  cache.set(itemId, promise);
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
