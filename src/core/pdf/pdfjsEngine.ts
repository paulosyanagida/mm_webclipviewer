/**
 * pdf.js engine bootstrap + per-item document cache (REQ-DOC-03d, REQ-DUAL-02).
 *
 * Single-HTML `file://` constraints drive every decision here:
 * - The pdf.js worker AND renderer worker sources are inlined as raw strings by Vite
 *   (`?raw`) and instantiated from `blob:` URLs at runtime, so the artifact never
 *   fetches any external or relative worker file (REQ-DUAL-02 zero network).
 * - v6 never evaluates JS embedded in PDFs, and no CMap/standard-font URL is
 *   configured: packed CMaps ride inside the inline worker, so parsing never
 *   issues network requests (system fonts cover non-embedded fallbacks).
 * - Environments without `Worker`/`URL.createObjectURL` (jsdom unit tests) degrade to
 *   `null` documents — callers render the extracted-text placeholder instead.
 *
 * Documents are cached per clip id with reference counting because two independent
 * component trees (the scrolling surface and the inspector thumbnail rail) share one
 * parsed document; `releasePdfDocument` destroys the loading task — which terminates
 * the worker — exactly when the last consumer detaches.
 */
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';

export interface PdfEngineDocument {
  readonly doc: PDFDocumentProxy;
  readonly numPages: number;
}

interface CacheEntry {
  readonly doc: PDFDocumentProxy;
  readonly loadingTask: PDFDocumentLoadingTask;
  refCount: number;
}

const documentCache = new Map<string, CacheEntry>();
const pendingLoads = new Map<string, Promise<PdfEngineDocument | null>>();

let configured = false;
let workerObjectUrl: string | null = null;
let rendererObjectUrl: string | null = null;

type PdfjsModule = typeof import('pdfjs-dist');

let pdfjsModulePromise: Promise<PdfjsModule> | null = null;

/** Lazy-loads the ~1.8 MB pdf.js bundle only when a PDF item is actually opened. */
function loadPdfjsModule(): Promise<PdfjsModule> {
  if (!pdfjsModulePromise) {
    pdfjsModulePromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?raw'),
      import('pdfjs-dist/build/pdf.renderer.min.mjs?raw'),
    ]).then(([pdfjs, workerRaw, rendererRaw]) => {
      configureWorkers(pdfjs, workerRaw.default, rendererRaw.default);
      return pdfjs;
    });
  }
  return pdfjsModulePromise;
}

function configureWorkers(pdfjs: PdfjsModule, workerRaw: string, rendererRaw: string): void {
  if (configured) return;
  if (typeof Blob === 'undefined' || typeof URL === 'undefined') return;
  if (typeof URL.createObjectURL !== 'function') return;
  workerObjectUrl = URL.createObjectURL(new Blob([workerRaw], { type: 'text/javascript' }));
  rendererObjectUrl = URL.createObjectURL(new Blob([rendererRaw], { type: 'text/javascript' }));
  pdfjs.GlobalWorkerOptions.workerSrc = workerObjectUrl;
  pdfjs.GlobalWorkerOptions.rendererSrc = rendererObjectUrl;
  configured = true;
}

/** True when this environment can spawn module workers from blob URLs. */
export function isPdfEngineSupported(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

/**
 * Acquires the parsed document for `itemId`, loading it through `loadBytes` on first
 * use. Concurrent acquires share one in-flight parse. Returns null when the engine is
 * unavailable, the bytes are missing, or parsing fails — callers must fall back.
 */
export async function acquirePdfDocument(
  itemId: string,
  loadBytes: () => Promise<Uint8Array | null>,
): Promise<PdfEngineDocument | null> {
  if (!isPdfEngineSupported()) return null;
  const cached = documentCache.get(itemId);
  if (cached) {
    cached.refCount += 1;
    return { doc: cached.doc, numPages: cached.doc.numPages };
  }
  const pending = pendingLoads.get(itemId);
  if (pending) {
    const shared = await pending;
    if (!shared) return null;
    // The pending load already accounts one reference; register this consumer too.
    const entry = documentCache.get(itemId);
    if (entry) entry.refCount += 1;
    return shared;
  }
  const loadPromise = (async (): Promise<PdfEngineDocument | null> => {
    try {
      const bytes = await loadBytes();
      if (!bytes || bytes.byteLength === 0) return null;
      const pdfjs = await loadPdfjsModule();
      const loadingTask = pdfjs.getDocument({
        data: bytes,
        // v6 never uses eval(); no cMapUrl/standardFontDataUrl is configured on purpose:
        // the inline worker carries packed CMaps, so parsing never issues a network
        // request (REQ-DUAL-02). System fonts cover non-embedded font fallbacks.
        useSystemFonts: true,
      });
      const doc = await loadingTask.promise;
      documentCache.set(itemId, { doc, loadingTask, refCount: 1 });
      return { doc, numPages: doc.numPages };
    } catch {
      return null;
    } finally {
      pendingLoads.delete(itemId);
    }
  })();
  pendingLoads.set(itemId, loadPromise);
  return loadPromise;
}

/**
 * Detaches one consumer. When the last consumer detaches, the loading task is
 * destroyed — terminating the worker — and the entry is dropped so a later acquire
 * re-parses cleanly (e.g. after the underlying file was externally replaced).
 */
export function releasePdfDocument(itemId: string): void {
  const entry = documentCache.get(itemId);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount > 0) return;
  documentCache.delete(itemId);
  void entry.loadingTask.destroy().catch(() => {
    // best-effort worker teardown — a failed destroy must never surface to the UI
  });
}

/** Test-only hook: drops every cached document (workers included). */
export function resetPdfEngineForTests(): void {
  for (const [id] of documentCache) {
    releasePdfDocument(id);
  }
  documentCache.clear();
  pendingLoads.clear();
}
