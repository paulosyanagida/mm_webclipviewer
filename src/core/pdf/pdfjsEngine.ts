/**
 * pdf.js engine bootstrap + per-item document leases (REQ-DOC-03d, REQ-DUAL-02).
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
 * Documents are shared per clip id through an idempotent lease protocol because two
 * independent component trees (the scrolling surface and the inspector thumbnail
 * rail) share one parsed document, and React StrictMode replays effect mount/cleanup:
 * - `acquirePdfDocument` synchronously registers one reservation per consumer and
 *   returns a handle `{ promise, cancel() }`; consumers cancel the reservation on
 *   unmount while the parse is still pending.
 * - When the parse succeeds, the promise resolves to a lease `{ doc, numPages,
 *   release() }`; `release()` is idempotent and exactly one drop ever happens per
 *   consumer across `cancel()` + `release()` — double release is impossible.
 * - The worker is destroyed exactly when the LAST consumer drops. If every waiter
 *   cancels mid-parse, the loading task is destroyed immediately (or as soon as it
 *   exists) — a half-parsed document never leaks a worker, and a live parse is never
 *   shot down while other waiters still need it.
 */
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';

export interface PdfDocumentLease {
  readonly doc: PDFDocumentProxy;
  readonly numPages: number;
  /** Idempotent — every call after the first is a no-op. */
  readonly release: () => void;
}

export interface PdfAcquireHandle {
  /** Resolves to the shared document lease, or null when unavailable/failed/cancelled-out. */
  readonly promise: Promise<PdfDocumentLease | null>;
  /** Drops this consumer's reservation. Idempotent and mutually exclusive with lease release. */
  readonly cancel: () => void;
}

interface EngineEntry {
  refCount: number;
  doc: PDFDocumentProxy | null;
  loadingTask: PDFDocumentLoadingTask | null;
  taskDestroyed: boolean;
  promise: Promise<PDFDocumentProxy | null>;
}

const entries = new Map<string, EngineEntry>();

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

type InjectedDocumentLoader = () => { readonly loadingTask: PDFDocumentLoadingTask } | null;

let documentLoaderOverride: InjectedDocumentLoader | null = null;

/**
 * Test-only injection point: replaces the pdf.js `getDocument` call with a
 * deterministic factory so lease accounting can be unit-tested without workers.
 */
export function __setPdfDocumentLoaderForTests(loader: InjectedDocumentLoader | null): void {
  documentLoaderOverride = loader;
}

function destroyTaskOnce(entry: EngineEntry): void {
  if (!entry.loadingTask || entry.taskDestroyed) return;
  entry.taskDestroyed = true;
  void entry.loadingTask.destroy().catch(() => {
    // best-effort worker teardown — a failed destroy must never surface to the UI
  });
}

function evictEntry(itemId: string, entry: EngineEntry): void {
  if (entries.get(itemId) === entry) entries.delete(itemId);
}

function startLoad(itemId: string, loadBytes: () => Promise<Uint8Array | null>): EngineEntry {
  const entry: EngineEntry = {
    refCount: 0,
    doc: null,
    loadingTask: null,
    taskDestroyed: false,
    promise: Promise.resolve(null),
  };
  entry.promise = (async () => {
    try {
      const bytes = await loadBytes();
      if (!bytes || bytes.byteLength === 0) return null;
      if (documentLoaderOverride) {
        const injected = documentLoaderOverride();
        if (!injected) return null;
        entry.loadingTask = injected.loadingTask;
      } else {
        const pdfjs = await loadPdfjsModule();
        entry.loadingTask = pdfjs.getDocument({
          data: bytes,
          // v6 never uses eval(); no cMapUrl/standardFontDataUrl is configured on purpose:
          // the inline worker carries packed CMaps, so parsing never issues a network
          // request (REQ-DUAL-02). System fonts cover non-embedded font fallbacks.
          useSystemFonts: true,
        });
      }
      const doc = await entry.loadingTask.promise;
      if (entry.refCount <= 0) {
        // Every waiter cancelled mid-parse: recycle the worker rather than caching a
        // document nobody is waiting for. Waiters resolve null via the shared promise.
        destroyTaskOnce(entry);
        return null;
      }
      entry.doc = doc;
      return doc;
    } catch {
      // Parse/loader failure: reclaim the worker and evict so a later open retries fresh.
      destroyTaskOnce(entry);
      return null;
    } finally {
      // A null settlement means no consumer will ever hold a lease on this entry —
      // drop it from the cache immediately so retries are not pinned to the corpse.
      if (!entry.doc) evictEntry(itemId, entry);
    }
  })();
  return entry;
}

/**
 * Acquires one reservation on the shared document for `itemId`, loading it through
 * `loadBytes` on first use. The reservation is counted synchronously, so concurrent
 * consumers (surface + thumbnail rail, StrictMode remounts) always share one parse.
 * Consumers MUST call `handle.cancel()` on unmount while pending, and `lease.release()`
 * once the lease is handed out — the two paths are mutually exclusive and idempotent.
 */
export function acquirePdfDocument(
  itemId: string,
  loadBytes: () => Promise<Uint8Array | null>,
): PdfAcquireHandle {
  if (!documentLoaderOverride && !isPdfEngineSupported()) {
    return { promise: Promise.resolve(null), cancel: () => {} };
  }
  let entry = entries.get(itemId);
  if (!entry || (!entry.doc && entry.refCount <= 0)) {
    entry = startLoad(itemId, loadBytes);
    entries.set(itemId, entry);
  }
  const shared = entry;
  shared.refCount += 1;

  let dropped = false;
  const dropOnce = () => {
    if (dropped) return;
    dropped = true;
    shared.refCount -= 1;
    if (shared.refCount <= 0) {
      evictEntry(itemId, shared);
      destroyTaskOnce(shared);
    }
  };

  const promise = shared.promise.then((doc) => {
    if (!doc) {
      // Failed/cancelled-out parse — the reservation evaporates with it.
      dropOnce();
      return null;
    }
    const lease: PdfDocumentLease = {
      doc,
      numPages: doc.numPages,
      release: () => dropOnce(),
    };
    return lease;
  });

  return { promise, cancel: dropOnce };
}

/** Test-only hook: drops every cached document (workers included). */
export function resetPdfEngineForTests(): void {
  for (const [id, entry] of entries) {
    destroyTaskOnce(entry);
    entries.delete(id);
  }
  entries.clear();
}
