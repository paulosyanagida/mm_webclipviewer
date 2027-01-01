/**
 * Preview-style single-column page thumbnail rail (REQ-DOC-03d outline-tab integration).
 *
 * Shares the refcounted pdf.js document with the scrolling surface (no double parse),
 * renders thumbnails lazily as rows enter the inspector scrollport, highlights the
 * current page with `aria-current="page"`, and jumps the surface on click.
 */
import { useEffect, useRef, useState } from 'react';
import {
  acquirePdfDocument,
  isPdfEngineSupported,
  type PdfDocumentLease,
} from '../core/pdf/pdfjsEngine';

export interface PdfThumbnailRailProps {
  readonly itemId: string;
  readonly currentPage: number;
  readonly getOriginalBinary: (itemId: string) => Promise<Uint8Array | null>;
  readonly onJumpToPage: (page: number) => void;
}

const THUMB_WIDTH = 132;
const RENDER_CHUNK = 6;

export function PdfThumbnailRail({
  itemId,
  currentPage,
  getOriginalBinary,
  onJumpToPage,
}: PdfThumbnailRailProps) {
  const [numPages, setNumPages] = useState(0);
  const [aspects, setAspects] = useState<readonly number[]>([]);
  const canvasRefs = useRef(new Map<number, HTMLCanvasElement>());
  const renderedRef = useRef(new Set<number>());
  const rowRefs = useRef(new Map<number, HTMLElement>());
  const docRef = useRef<{ numPages: number; doc: import('pdfjs-dist').PDFDocumentProxy } | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    setNumPages(0);
    setAspects([]);
    renderedRef.current.clear();
    canvasRefs.current.clear();
    docRef.current = null;
    if (!isPdfEngineSupported()) return;
    const handle = acquirePdfDocument(itemId, () => getOriginalBinary(itemId));
    let lease: PdfDocumentLease | null = null;
    void (async () => {
      const loaded = await handle.promise;
      if (cancelled) {
        loaded?.release();
        return;
      }
      if (!loaded) return;
      lease = loaded;
      docRef.current = loaded;
      // A damaged page entry must degrade to an empty rail without an unhandled
      // rejection — the surface shows the extracted-text fallback in parallel.
      try {
        const ratios: number[] = [];
        for (let p = 1; p <= loaded.numPages; p += 1) {
          const page = await loaded.doc.getPage(p);
          const vp = page.getViewport({ scale: 1 });
          ratios.push(vp.height / vp.width);
          if (cancelled) return;
        }
        setNumPages(loaded.numPages);
        setAspects(ratios);
      } catch {
        if (cancelled) return;
        docRef.current = null;
        lease?.release();
        lease = null;
      }
    })();
    return () => {
      cancelled = true;
      handle.cancel();
      lease?.release();
    };
  }, [itemId, getOriginalBinary]);

  // Lazy thumbnail painting: rows already mounted paint in small chunks when they
  // enter the scrollport (IntersectionObserver) — with an idle-chunk fallback that
  // covers environments without IO. Painted bitmaps are tiny, so painted rows are
  // retained for the session (unlike the full-resolution surface canvases).
  useEffect(() => {
    if (!docRef.current || numPages === 0) return;
    const engine = docRef.current;
    let cancelled = false;

    const paintPage = async (p: number) => {
      if (cancelled || renderedRef.current.has(p)) return;
      const canvas = canvasRefs.current.get(p);
      const aspect = aspects[p - 1];
      if (!canvas || !aspect || !engine) return;
      renderedRef.current.add(p);
      try {
        const page = await engine.doc.getPage(p);
        if (cancelled) return;
        const scale1 = page.getViewport({ scale: 1 });
        const scale = THUMB_WIDTH / scale1.width;
        const viewport = page.getViewport({ scale });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        await page.render({ canvas, viewport }).promise;
      } catch {
        renderedRef.current.delete(p);
      }
    };

    const paintVisibleRows = () => {
      const rows = [...rowRefs.current.entries()].sort((a, b) => a[0] - b[0]);
      let painted = 0;
      for (const [p, el] of rows) {
        if (painted >= RENDER_CHUNK) break;
        if (renderedRef.current.has(p)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom < -200 || rect.top > (globalThis.innerHeight ?? 800) + 200) continue;
        painted += 1;
        void paintPage(p);
      }
    };

    // Initial paint pass + scroll-driven passes on the rail container.
    const frame = window.requestAnimationFrame(paintVisibleRows);
    const rail = rowRefs.current.get(1)?.closest('.vw-scroll');
    const onScroll = () => paintVisibleRows();
    rail?.addEventListener('scroll', onScroll, { passive: true });

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const page = Number((entry.target as HTMLElement).dataset.thumbPage ?? '0');
            if (page > 0) void paintPage(page);
          }
        },
        { root: rail ?? null, rootMargin: '120px' },
      );
      for (const el of rowRefs.current.values()) observer.observe(el);
    }

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      rail?.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [numPages, aspects]);

  if (numPages === 0) return null;

  return (
    <div className="vw-pdf-thumbs">
      {Array.from({ length: numPages }, (_, i) => {
        const page = i + 1;
        const aspect = aspects[i] ?? 1.3;
        const isCurrent = page === currentPage;
        return (
          <button
            key={page}
            type="button"
            data-thumb-page={page}
            ref={(el) => {
              if (el) rowRefs.current.set(page, el);
              else rowRefs.current.delete(page);
            }}
            className={`vw-pdf-thumb-row${isCurrent ? ' is-current' : ''}`}
            aria-current={isCurrent ? 'page' : undefined}
            aria-label={`ページ ${page} へ移動`}
            onClick={() => onJumpToPage(page)}
          >
            <span className="vw-pdf-thumb-frame" style={{ aspectRatio: `1 / ${aspect}` }}>
              <canvas
                ref={(el) => {
                  if (el) canvasRefs.current.set(page, el);
                  else canvasRefs.current.delete(page);
                }}
                className="vw-pdf-thumb-canvas"
              />
            </span>
            <span className="vw-pdf-thumb-num">{page}</span>
          </button>
        );
      })}
    </div>
  );
}
