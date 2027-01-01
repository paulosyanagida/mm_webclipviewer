/**
 * PDF advanced viewer surface (REQ-DOC-03d, Phase 4 Slice 4A).
 *
 * - Continuous vertical scroll over per-page slots whose layout height mirrors the
 *   page aspect ratio at the current zoom; only pages inside the visible window ± 1
 *   render to `<canvas>` — everything outside is released, so a 48-page document never
 *   accumulates bitmaps.
 * - Zoom (75–150%) re-flows every page width/height and re-renders the visible window;
 *   rectangular marker overlays are positioned in percentage coordinates, so they
 *   follow zoom changes with zero re-layout logic.
 * - Rectangular markers ride the backward-compatible `pdf-rect:` anchor string —
 *   created by dragging on a page (text intersecting the rect becomes the quote),
 *   rendered as translucent `--marker-<color>` overlays, clickable into the quotes tab.
 * - Markers without a usable rect anchor surface a compact banner; reassign mode turns
 *   the next drag into the new anchor for that marker instead of a creation.
 * - Every resource is released on unmount: render tasks are cancelled, canvases freed,
 *   and the shared pdf.js document is released back to the refcounted engine cache.
 */

import type { RenderTask } from 'pdfjs-dist';
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  encodePdfRectAnchor,
  isPdfRectAnchorUnresolved,
  type PdfRectAnchor,
  parsePdfRectAnchor,
} from '../core/pdf/pdfAnchor';
import {
  acquirePdfDocument,
  isPdfEngineSupported,
  type PdfDocumentLease,
} from '../core/pdf/pdfjsEngine';
import type { ClipItem, Marker, MarkerColor } from '../core/types/clip';
import { MARKER_COLORS } from '../core/types/clip';
import { COLOR_LABELS } from './LeftNav';

/** Normalized (0..1, top-left origin) text item geometry for quote extraction. */
interface PdfTextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface PageModel {
  /** Scale-1 (CSS pixel) viewport dimensions. */
  readonly width: number;
  readonly height: number;
}

interface DragState {
  readonly page: number;
  readonly startX: number;
  readonly startY: number;
  readonly curX: number;
  readonly curY: number;
}

interface PendingCreation {
  readonly rect: PdfRectAnchor;
  readonly quote: string;
}

export interface PdfViewerSurfaceProps {
  readonly item: ClipItem;
  readonly markers: readonly Marker[];
  /** Zoom percentage — one of 75 / 100 / 125 / 150. */
  readonly zoom: number;
  /** Ephemeral jump request: whenever `seq` changes the surface scrolls to `page`. */
  readonly jumpTarget: { readonly page: number; readonly seq: number } | null;
  /** Shared scroll-column ref — the floating page pill restores focus here. */
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly getOriginalBinary: (itemId: string) => Promise<Uint8Array | null>;
  /** Reports the visible-page cursor and total page count upward (pill / thumbnails). */
  readonly onViewportInfoChange: (currentPage: number, numPages: number) => void;
  readonly onCreateRectMarker: (input: {
    quote: string;
    color: MarkerColor;
    anchor: string;
  }) => void;
  readonly onFocusMarker: (markerId: string) => void;
  readonly onReassignAnchor: (markerId: string, anchor: string) => void;
}

const RENDER_BUFFER_PAGES = 1;
const MIN_DRAG_EXTENT = 0.005;

function normalizeRect(
  page: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): PdfRectAnchor | null {
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  const cx = Math.max(0, Math.min(1, x));
  const cy = Math.max(0, Math.min(1, y));
  const cw = Math.min(w, 1 - cx);
  const ch = Math.min(h, 1 - cy);
  if (cw < MIN_DRAG_EXTENT || ch < MIN_DRAG_EXTENT) return null;
  return { page, x: cx, y: cy, w: cw, h: ch };
}

/** Collects the text of every item whose normalized box intersects the rect, in reading order. */
export function extractQuoteFromRect(
  textItems: readonly PdfTextItem[],
  rect: PdfRectAnchor,
): string {
  const hits = textItems
    .filter(
      (t) =>
        t.x < rect.x + rect.w && t.x + t.w > rect.x && t.y < rect.y + rect.h && t.y + t.h > rect.y,
    )
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((t) => t.str);
  return hits.join('').trim();
}

export function PdfViewerSurface({
  item,
  markers,
  zoom,
  jumpTarget,
  scrollRef,
  getOriginalBinary,
  onViewportInfoChange,
  onCreateRectMarker,
  onFocusMarker,
  onReassignAnchor,
}: PdfViewerSurfaceProps) {
  const [engineDoc, setEngineDoc] = useState<PdfDocumentLease | null>(null);
  const [engineFailed, setEngineFailed] = useState(false);
  const [pageModels, setPageModels] = useState<readonly PageModel[]>([]);
  const [columnWidth, setColumnWidth] = useState(0);
  const [visibleRange, setVisibleRange] = useState<{ first: number; last: number }>({
    first: 1,
    last: 1,
  });
  const [renderedPages, setRenderedPages] = useState<ReadonlySet<number>>(new Set());
  const [textLayers, setTextLayers] = useState<ReadonlyMap<number, readonly PdfTextItem[]>>(
    new Map(),
  );
  const [drag, setDrag] = useState<DragState | null>(null);
  const [pendingCreation, setPendingCreation] = useState<PendingCreation | null>(null);
  const [reassignMarkerId, setReassignMarkerId] = useState<string | null>(null);

  const canvasRefs = useRef(new Map<number, HTMLCanvasElement>());
  const pageElsRef = useRef(new Map<number, HTMLElement>());
  const textItemsRef = useRef(new Map<number, readonly PdfTextItem[]>());
  // Pages with an in-flight pdf.js render — starting a second render on the same canvas
  // while one is active makes pdf.js throw, and a zoom change mid-render must re-queue
  // the page once the stale raster finishes rather than leaving the slot blank.
  const inFlightRendersRef = useRef(new Set<number>());
  // Live RenderTasks keyed by page with their width key — cancelled when the page
  // leaves the render window, when the width key changes (zoom/column), or on unmount,
  // so stale raster work never writes into a canvas about to be reused.
  const renderTasksRef = useRef(new Map<number, { task: RenderTask; widthKey: string }>());
  // Render attempts per page+width — a persistently failing page (corrupt content) must
  // not turn the completion nudge into an infinite retry loop.
  const renderAttemptsRef = useRef(new Map<string, number>());
  const [renderEpoch, bumpRenderEpoch] = useState(0);
  const rafRef = useRef<number | null>(null);
  const lastJumpSeqRef = useRef(0);

  const numPages = engineDoc?.numPages ?? 0;

  // --- Document lifecycle ---------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setEngineDoc(null);
    setEngineFailed(false);
    setPageModels([]);
    setRenderedPages(new Set());
    setTextLayers(new Map());
    textItemsRef.current.clear();
    canvasRefs.current.clear();

    if (!isPdfEngineSupported()) {
      setEngineFailed(true);
      return;
    }
    const handle = acquirePdfDocument(item.id, () => getOriginalBinary(item.id));
    let lease: PdfDocumentLease | null = null;
    void (async () => {
      const loaded = await handle.promise;
      if (cancelled) {
        loaded?.release();
        return;
      }
      if (!loaded) {
        setEngineFailed(true);
        return;
      }
      lease = loaded;
      // Capture scale-1 dimensions for every page up-front: layout heights must exist
      // even for pages that never render, so the scroll column reflects the full document.
      // A damaged page entry (getPage rejects after a successful parse) must drop the
      // lease and fall back to extracted text — never stick on the loading message.
      try {
        const models: PageModel[] = [];
        for (let p = 1; p <= loaded.numPages; p += 1) {
          const page = await loaded.doc.getPage(p);
          const vp = page.getViewport({ scale: 1 });
          models.push({ width: vp.width, height: vp.height });
          if (cancelled) return;
        }
        setEngineDoc(loaded);
        setPageModels(models);
      } catch {
        if (cancelled) return;
        lease?.release();
        lease = null;
        setEngineFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      handle.cancel();
      lease?.release();
    };
  }, [item.id, getOriginalBinary]);

  // The scroll element is shared across surfaces — a freshly mounted document always
  // starts at its top rather than inheriting the previous document's scroll depth.
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [scrollRef]);

  // --- Column width measurement ----------------------------------------------
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const measure = () => {
      const width = scroller.clientWidth - 48; // page horizontal padding allowance
      setColumnWidth((prev) => (Math.abs(prev - width) > 1 ? width : prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef]);

  /** CSS width of a rendered page at the current zoom (fit-width at 100%). */
  const pageCssWidth = useCallback(
    (pageIdx: number): number => {
      const model = pageModels[pageIdx];
      if (!model || columnWidth <= 0) return 0;
      return Math.max(120, Math.round(columnWidth * (zoom / 100)));
    },
    [columnWidth, pageModels, zoom],
  );

  const pageCssHeight = useCallback(
    (pageIdx: number): number => {
      const model = pageModels[pageIdx];
      if (!model) return 0;
      const width = pageCssWidth(pageIdx);
      return width > 0 ? Math.round((width * model.height) / model.width) : 0;
    },
    [pageCssWidth, pageModels],
  );

  // --- Visible window derivation + lazy rendering -----------------------------
  const recomputeVisibleWindow = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || pageModels.length === 0) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const midY = scrollerRect.top + scrollerRect.height / 2;
    let first = pageModels.length;
    let last = 1;
    let current = 1;
    for (let p = 1; p <= pageModels.length; p += 1) {
      const el = pageElsRef.current.get(p);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom >= scrollerRect.top && rect.top <= scrollerRect.bottom) {
        first = Math.min(first, p);
        last = Math.max(last, p);
      }
      if (rect.top <= midY && rect.bottom >= midY) current = p;
    }
    if (first > last) {
      first = 1;
      last = Math.min(2, pageModels.length);
    }
    setVisibleRange((prev) =>
      prev.first === first && prev.last === last ? prev : { first, last },
    );
    onViewportInfoChange(current, pageModels.length);
  }, [onViewportInfoChange, pageModels.length, scrollRef]);

  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      recomputeVisibleWindow();
    });
  }, [recomputeVisibleWindow]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      for (const [, entry] of renderTasksRef.current) entry.task.cancel();
      renderTasksRef.current.clear();
    };
  }, []);

  // Recompute when layout inputs change (document load, zoom, column width).
  // biome-ignore lint/correctness/useExhaustiveDependencies: zoom/columnWidth/pageModels are intentional invalidation inputs — they alter the measured element geometry, not the computation logic
  useEffect(() => {
    recomputeVisibleWindow();
  }, [recomputeVisibleWindow, zoom, columnWidth, pageModels]);

  // --- Render window management ------------------------------------------------
  // biome-ignore lint/correctness/useExhaustiveDependencies: zoom is an intentional invalidation input — pages must re-render at the new raster scale even though the windowing logic itself is scale-independent
  useEffect(() => {
    if (!engineDoc || pageModels.length === 0 || columnWidth <= 0) return;
    const first = Math.max(1, visibleRange.first - RENDER_BUFFER_PAGES);
    const last = Math.min(pageModels.length, visibleRange.last + RENDER_BUFFER_PAGES);

    // Release everything outside the render window — bitmap memory must never
    // accumulate over a long document (48-page regression contract).
    setRenderedPages((prev) => {
      const next = new Set<number>();
      for (const p of prev) {
        if (p >= first && p <= last) next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
    setTextLayers((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const key of next.keys()) {
        if (key < first || key > last) {
          next.delete(key);
          textItemsRef.current.delete(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const [p, canvas] of canvasRefs.current) {
      if (p < first || p > last) {
        // Release the bitmap but NEVER drop the refs entry — the canvas element stays
        // mounted, and deleting the entry would permanently orphan the page slot.
        // `renderedFor` must be cleared or the width-keyed repaint guard would skip
        // the repaint forever when the user scrolls back.
        renderTasksRef.current.get(p)?.task.cancel();
        renderTasksRef.current.delete(p);
        canvas.width = 0;
        canvas.height = 0;
        delete canvas.dataset.renderedFor;
      }
    }
    // Cancel in-flight renders that are now stale: outside the new window or painted
    // for a previous width key (zoom/column change). Surviving in-window same-width
    // tasks keep running — scroll shifts never restart healthy raster work.
    for (const [p, entry] of renderTasksRef.current) {
      const currentKey = `w${pageCssWidth(p - 1)}`;
      if (p < first || p > last || entry.widthKey !== currentKey) {
        entry.task.cancel();
        renderTasksRef.current.delete(p);
      }
    }

    let cancelled = false;
    void (async () => {
      for (let p = first; p <= last; p += 1) {
        if (cancelled) return;
        const model = pageModels[p - 1];
        const canvas = canvasRefs.current.get(p);
        if (!model || !canvas) continue;
        const cssWidth = pageCssWidth(p - 1);
        if (cssWidth <= 0) continue;
        // Width-keyed repaint guard: a canvas rendered at the current width is final
        // until zoom/column layout changes that width — window shifts alone never
        // trigger redundant raster work.
        if (canvas.dataset.renderedFor === `w${cssWidth}`) continue;
        if (inFlightRendersRef.current.has(p)) continue;
        const attemptKey = `${p}:w${cssWidth}`;
        if ((renderAttemptsRef.current.get(attemptKey) ?? 0) >= 3) continue;
        inFlightRendersRef.current.add(p);
        try {
          const page = await engineDoc.doc.getPage(p);
          if (cancelled) return;
          const cssScale = cssWidth / model.width;
          const pixelRatio = Math.min(globalThis.devicePixelRatio || 1, 2);
          const renderScale = cssScale * pixelRatio;
          const viewport = page.getViewport({ scale: renderScale });
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          const task = page.render({ canvas, viewport });
          renderTasksRef.current.set(p, { task, widthKey: `w${cssWidth}` });
          await task.promise;
          renderTasksRef.current.delete(p);
          if (cancelled) return;
          canvas.dataset.renderedFor = `w${cssWidth}`;
          renderAttemptsRef.current.delete(attemptKey);
          setRenderedPages((prev) => {
            if (prev.has(p)) return prev;
            const next = new Set(prev);
            next.add(p);
            return next;
          });
          // Text layer: normalized geometry drives both SR content and rect-intersection
          // quote extraction — visual fidelity is secondary to accessibility here.
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const scale1 = page.getViewport({ scale: 1 });
          const items: PdfTextItem[] = [];
          for (const raw of textContent.items) {
            if (!('str' in raw) || !raw.str.trim()) continue;
            const tx = raw.transform;
            const [vx, vy] = scale1.convertToViewportPoint(tx[4], tx[5]);
            const x = vx / scale1.width;
            const y = (vy - raw.height) / scale1.height;
            const w = raw.width / scale1.width;
            const h = raw.height / scale1.height;
            if (w > 0 && h > 0) items.push({ str: raw.str, x, y, w, h });
          }
          textItemsRef.current.set(p, items);
          setTextLayers((prev) => {
            const next = new Map(prev);
            next.set(p, items);
            return next;
          });
        } catch (err) {
          // RenderingCancelledException is the normal outcome of window/zoom-driven
          // cancellation — not a failure — so it never consumes retry budget.
          const isCancellation = err instanceof Error && err.name === 'RenderingCancelledException';
          if (!isCancellation) {
            renderAttemptsRef.current.set(
              attemptKey,
              (renderAttemptsRef.current.get(attemptKey) ?? 0) + 1,
            );
          }
          renderTasksRef.current.delete(p);
        } finally {
          inFlightRendersRef.current.delete(p);
          // Nudge the window pass: a render skipped because this page was in-flight
          // (e.g. zoom changed mid-raster) becomes eligible again once this settles.
          bumpRenderEpoch((epoch) => epoch + 1);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engineDoc, pageModels, columnWidth, visibleRange, pageCssWidth, zoom, renderEpoch]);

  // --- External jump requests ----------------------------------------------------
  useEffect(() => {
    if (!jumpTarget || jumpTarget.seq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpTarget.seq;
    const target = Math.max(1, Math.min(pageModels.length, jumpTarget.page));
    const el = pageElsRef.current.get(target);
    const scroller = scrollRef.current;
    if (el && scroller) {
      scroller.scrollTop = el.offsetTop - 8;
      recomputeVisibleWindow();
    }
  }, [jumpTarget, pageModels.length, scrollRef, recomputeVisibleWindow]);

  // --- Marker overlay + creation ---------------------------------------------------
  const markersByPage = useMemo(() => {
    const map = new Map<number, { marker: Marker; rect: PdfRectAnchor }[]>();
    for (const marker of markers) {
      const rect = parsePdfRectAnchor(marker.anchor ?? '');
      if (!rect) continue;
      const bucket = map.get(rect.page);
      const entry = { marker, rect };
      if (bucket) bucket.push(entry);
      else map.set(rect.page, [entry]);
    }
    return map;
  }, [markers]);

  const unresolvedMarkers = useMemo(() => {
    if (numPages <= 0) return [];
    return markers.filter((m) => isPdfRectAnchorUnresolved(m.anchor ?? '', numPages));
  }, [markers, numPages]);

  const normalizedPoint = (pageEl: HTMLElement, clientX: number, clientY: number) => {
    const bounds = pageEl.getBoundingClientRect();
    return {
      x: (clientX - bounds.left) / Math.max(1, bounds.width),
      y: (clientY - bounds.top) / Math.max(1, bounds.height),
    };
  };

  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;

  // Drag completion reads all mutable inputs through refs/state at fire time, so the
  // window-level listeners below can bind once per drag session. Completing outside
  // the originating page is legitimate: normalized coordinates beyond [0, 1] are
  // clamped inside normalizeRect (REQ-DOC-03d creation contract).
  const completeDragRef = useRef<(endX: number, endY: number) => void>(() => {});
  completeDragRef.current = (endX: number, endY: number) => {
    const finalDrag = dragRef.current;
    if (!finalDrag) return;
    setDrag(null);
    const page = finalDrag.page;
    const pageEl = pageElsRef.current.get(page);
    if (!pageEl) return;
    const rect = normalizeRect(page, finalDrag.startX, finalDrag.startY, endX, endY);
    if (!rect) return; // treated as a click, not a selection

    // Reassign mode: the drag becomes the new anchor for the banner-targeted marker
    // and never opens the creation toolbar (REQ-DOC-03d reassign contract).
    if (reassignMarkerId) {
      onReassignAnchor(reassignMarkerId, encodePdfRectAnchor(rect));
      setReassignMarkerId(null);
      return;
    }

    // Prefer an overlapping text-layer selection for the quote; otherwise extract the
    // text geometrically inside the rect, falling back to a page-scoped label.
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    let quote = '';
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const rangeText = selection.toString().trim();
      const anchorNode = selection.anchorNode;
      if (rangeText && anchorNode && pageEl.contains(anchorNode)) {
        quote = rangeText;
      }
    }
    if (!quote) {
      quote = extractQuoteFromRect(textItemsRef.current.get(page) ?? [], rect);
    }
    if (!quote) {
      quote = `p.${page} の選択領域`;
    }
    selection?.removeAllRanges();
    setPendingCreation({ rect, quote });
  };

  // While a drag is active, completion/cancellation is tracked at the window level:
  // releasing the pointer outside the page still completes (clamped), and a lost or
  // cancelled pointer never leaves the draft rectangle stuck on screen.
  const dragActive = drag !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: listeners intentionally bind once per drag session — mutable state is read through dragRef/completeDragRef at fire time
  useEffect(() => {
    if (!dragActive) return;
    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const pageEl = pageElsRef.current.get(cur.page);
      if (!pageEl) return;
      const pt = normalizedPoint(pageEl, e.clientX, e.clientY);
      setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : prev));
    };
    const onUp = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const pageEl = pageElsRef.current.get(cur.page);
      const pt = pageEl
        ? normalizedPoint(pageEl, e.clientX, e.clientY)
        : { x: cur.curX, y: cur.curY };
      completeDragRef.current(pt.x, pt.y);
    };
    const onCancel = () => setDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [dragActive]);

  // Escape dismisses the pending creation toolbar without committing.
  useEffect(() => {
    if (!pendingCreation) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPendingCreation(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingCreation]);

  const handlePagePointerDown = (page: number) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const pageEl = pageElsRef.current.get(page);
    if (!pageEl) return;
    const pt = normalizedPoint(pageEl, e.clientX, e.clientY);
    setPendingCreation(null);
    setDrag({ page, startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  };

  const commitCreation = (color: MarkerColor) => {
    if (!pendingCreation) return;
    onCreateRectMarker({
      quote: pendingCreation.quote,
      color,
      anchor: encodePdfRectAnchor(pendingCreation.rect),
    });
    setPendingCreation(null);
  };

  // --- Fallback surface (engine unavailable / original bytes missing) -------------
  if (engineFailed) {
    return (
      <div ref={scrollRef} className="vw-scroll vw-doc-scroll vw-pdf-scroll" tabIndex={-1}>
        <div className="vw-pdf-fallback" role="note">
          <p className="vw-pdf-fallback-note">
            PDF 原本を読み込めないため抽出テキストを表示しています
          </p>
        </div>
        <article className="vw-doc-article vw-pdf-fallback-body">
          <h1 id="doc-h1">{item.title}</h1>
          <p style={{ whiteSpace: 'pre-wrap' }}>{item.body}</p>
        </article>
      </div>
    );
  }

  if (!engineDoc || pageModels.length === 0) {
    return (
      <div ref={scrollRef} className="vw-scroll vw-doc-scroll vw-pdf-scroll" tabIndex={-1}>
        <div className="vw-pdf-loading" role="status">
          PDF を読み込んでいます…
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="vw-scroll vw-doc-scroll vw-pdf-scroll"
      tabIndex={-1}
      onScroll={handleScroll}
    >
      {unresolvedMarkers.length > 0 && !reassignMarkerId && (
        <div className="vw-pdf-anchor-banner" role="status">
          <span>{unresolvedMarkers.length} 件の引用で矩形アンカーが未指定です</span>
          <button
            type="button"
            className="vw-btn"
            onClick={() => {
              const first = unresolvedMarkers[0];
              if (first) setReassignMarkerId(first.id);
            }}
          >
            <span className="vw-control-label">再指定</span>
          </button>
        </div>
      )}
      {reassignMarkerId && (
        <div className="vw-pdf-anchor-banner is-armed" role="status">
          <span>ページ上をドラッグして引用の領域を指定してください</span>
          <button type="button" className="vw-btn" onClick={() => setReassignMarkerId(null)}>
            <span className="vw-control-label">キャンセル</span>
          </button>
        </div>
      )}
      <div className="vw-pdf-pages" style={{ width: pageCssWidth(0) || undefined }}>
        {pageModels.map((_model, idx) => {
          const page = idx + 1;
          const width = pageCssWidth(idx);
          const height = pageCssHeight(idx);
          const pageMarkers = markersByPage.get(page) ?? [];
          const layerItems = textLayers.get(page) ?? [];
          const isRendered = renderedPages.has(page);
          return (
            <section
              key={page}
              data-page={page}
              ref={(el) => {
                if (el) pageElsRef.current.set(page, el);
                else pageElsRef.current.delete(page);
              }}
              className="vw-pdf-page"
              style={{ width, height }}
              onPointerDown={handlePagePointerDown(page)}
            >
              <canvas
                ref={(el) => {
                  if (el) canvasRefs.current.set(page, el);
                  else canvasRefs.current.delete(page);
                }}
                className="vw-pdf-canvas"
                style={{ width, height, visibility: isRendered ? 'visible' : 'hidden' }}
              />
              {/* biome-ignore lint/a11y/useSemanticElements: role=group labels the text layer per page — fieldset/legend would impose unintended border/layout UA styles inside the page surface */}
              <div
                className="vw-pdf-text-layer"
                role="group"
                aria-label={`ページ ${page} のテキスト`}
              >
                {layerItems.map((t) => (
                  <span
                    key={`${t.x.toFixed(4)}-${t.y.toFixed(4)}-${t.str.slice(0, 12)}`}
                    style={{
                      left: `${t.x * 100}%`,
                      top: `${t.y * 100}%`,
                      width: `${t.w * 100}%`,
                      height: `${t.h * 100}%`,
                    }}
                  >
                    {t.str}
                  </span>
                ))}
              </div>
              <div className="vw-pdf-marker-layer">
                {pageMarkers.map(({ marker, rect }) => (
                  <button
                    key={marker.id}
                    type="button"
                    className={`vw-pdf-rect-marker swm-${marker.color}`}
                    aria-label={`引用マーカー: ${marker.quote.slice(0, 24)}`}
                    style={{
                      left: `${rect.x * 100}%`,
                      top: `${rect.y * 100}%`,
                      width: `${rect.w * 100}%`,
                      height: `${rect.h * 100}%`,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusMarker(marker.id);
                    }}
                  />
                ))}
                {drag && drag.page === page && (
                  <div
                    className="vw-pdf-drag-rect"
                    aria-hidden="true"
                    style={{
                      left: `${Math.min(drag.startX, drag.curX) * 100}%`,
                      top: `${Math.min(drag.startY, drag.curY) * 100}%`,
                      width: `${Math.abs(drag.curX - drag.startX) * 100}%`,
                      height: `${Math.abs(drag.curY - drag.startY) * 100}%`,
                    }}
                  />
                )}
              </div>
              {pendingCreation && pendingCreation.rect.page === page && (
                <div
                  className="vw-pdf-create-toolbar"
                  role="toolbar"
                  aria-label="矩形マーカーの色を選択"
                  style={
                    pendingCreation.rect.x > 0.5
                      ? {
                          right: `${(1 - Math.min(1, pendingCreation.rect.x + pendingCreation.rect.w)) * 100}%`,
                          top: `${Math.max(0, pendingCreation.rect.y - 0.06) * 100}%`,
                        }
                      : {
                          left: `${pendingCreation.rect.x * 100}%`,
                          top: `${Math.max(0, pendingCreation.rect.y - 0.06) * 100}%`,
                        }
                  }
                  onPointerDown={(e) => e.stopPropagation()}
                  onPointerUp={(e) => e.stopPropagation()}
                >
                  {MARKER_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      className="vw-swatch-btn"
                      aria-label={`${COLOR_LABELS[color]}でマーカー`}
                      title={`${COLOR_LABELS[color]}でマーカー`}
                      onClick={() => commitCreation(color)}
                    >
                      <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
                    </button>
                  ))}
                  <button
                    type="button"
                    className="vw-ib"
                    aria-label="マーカー作成をキャンセル"
                    title="キャンセル"
                    onClick={() => setPendingCreation(null)}
                  >
                    ×
                  </button>
                </div>
              )}
              <output
                className="vw-sheet-folio"
                aria-label={`ページ ${page} / ${pageModels.length}`}
              >
                {page} / {pageModels.length}
              </output>
            </section>
          );
        })}
      </div>
    </div>
  );
}
