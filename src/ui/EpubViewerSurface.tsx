/**
 * EPUB chapter reading surface (REQ-DOC-03d / REQ-DOC-04 / REQ-INGEST-03, Slice 4B).
 *
 * One chapter at a time in `reading/*` typography, fed by the zero-dependency EPUB
 * core layer: `zipReader` → `epubParser` → `epubContent` (sanitize + in-archive image
 * object URLs). Everything hostile is neutralized before it reaches the DOM and every
 * object URL is revoked with a generation guard, so a fast chapter/item switch never
 * leaks. Corrupt books and missing originals degrade to extracted text + placeholder
 * (never a stuck loader, never a crash).
 *
 * Marker model: text selection → 12-color toolbar → deterministic `epubcfi(...)`
 * anchor → inline `--marker-<color>` highlight. Highlights wrap single text nodes
 * only — the CFI scheme deliberately addresses one text node — so `surroundContents`
 * never fails, and the DOM is normalized back to pristine before any new CFI
 * measurement so positions never drift across highlight mutations.
 */
import {
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { isEpubCfiAnchor, parseEpubCfi } from '../core/epub/epubCfi';
import { prepareChapterHtml } from './epub/epubContent';
import { cfiFromTextPosition, resolveEpubCfiTextPosition } from './epub/epubCfiDom';
import { loadEpubDocument } from './epub/epubDocumentCache';
import { type ClipItem, MARKER_COLORS, type Marker, type MarkerColor } from '../core/types/clip';
import { COLOR_LABELS } from './LeftNav';

export interface EpubJumpTarget {
  readonly chapter: number;
  readonly seq: number;
  readonly fragment?: string | null;
  readonly focusMarkerId?: string | null;
}

export interface EpubViewerSurfaceProps {
  readonly item: ClipItem;
  readonly markers: readonly Marker[];
  readonly jumpTarget: EpubJumpTarget | null;
  /** `.vw-doc-scroll` host element — focus target for keyboard commits. */
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly getOriginalBinary: (itemId: string) => Promise<Uint8Array | null>;
  /** Reports the visible chapter upward so the pill and outline stay in sync. */
  readonly onChapterInfoChange: (currentChapter: number, totalChapters: number) => void;
  readonly onCreateCfiMarker: (input: {
    quote: string;
    color: MarkerColor;
    anchor: string;
  }) => void;
  readonly onFocusMarker: (markerId: string) => void;
  readonly onReassignAnchor: (markerId: string, anchor: string) => void;
}

interface PendingCreation {
  readonly cfi: string;
  readonly quote: string;
  /** Viewport-independent position inside the scroll container (px). */
  readonly top: number;
  readonly left: number;
  /** True when the toolbar must flip to right-aligned so it never clips offscreen. */
  readonly flipRight: boolean;
}

/** Removes highlight wrappers and merges text nodes back to the pristine structure. */
function unwrapHighlights(article: HTMLElement): void {
  for (const span of Array.from(article.querySelectorAll('span.vw-epub-hl'))) {
    const parent = span.parentNode;
    if (!parent) continue;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
  }
  article.normalize();
}

export function EpubViewerSurface({
  item,
  markers,
  jumpTarget,
  scrollRef,
  getOriginalBinary,
  onChapterInfoChange,
  onCreateCfiMarker,
  onFocusMarker,
  onReassignAnchor,
}: EpubViewerSurfaceProps) {
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'fallback'>('loading');
  const [chapters, setChapters] = useState<
    readonly { index: number; href: string; title: string }[]
  >([]);
  const [currentChapter, setCurrentChapterState] = useState(1);
  const [chapterHtml, setChapterHtml] = useState<string | null>(null);
  const [pendingCreation, setPendingCreation] = useState<PendingCreation | null>(null);
  const [reassignMarkerId, setReassignMarkerId] = useState<string | null>(null);
  // Resolution failures are detected on the pristine DOM inside the highlight pass
  // (never during render, never against the mutated/highlighted structure).
  const [unresolvableIds, setUnresolvableIds] = useState<readonly string[]>([]);

  const archiveRef = useRef<import('../core/epub/zipReader').ZipArchive | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const lastJumpSeqRef = useRef(0);
  // Blob lifecycle: every prepared chapter mints object URLs under a new generation;
  // a completion arriving after the generation advanced revokes its own URLs at once,
  // and only the live generation's URLs survive to be revoked by the next switch or
  // the unmount pass — no ordering of the async race can leak.
  const generationRef = useRef(0);
  const liveObjectUrlsRef = useRef<readonly string[]>([]);
  const pendingScrollRef = useRef<{ fragment?: string | null; focusMarkerId?: string | null }>({});
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;

  // ---- Document load ----------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setLoadState('loading');
    setChapters([]);
    setChapterHtml(null);
    archiveRef.current = null;
    void (async () => {
      const bytes = await getOriginalBinary(item.id);
      if (cancelled) return;
      if (!bytes || bytes.length === 0) {
        setLoadState('fallback');
        return;
      }
      const result = await loadEpubDocument(item.id, bytes);
      if (cancelled) return;
      if (!result.ok) {
        setLoadState('fallback');
        return;
      }
      archiveRef.current = result.document.archive;
      setChapters(result.document.pkg.chapters.map((c) => ({ ...c })));
      setLoadState('ready');
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id, getOriginalBinary]);

  // ---- Chapter content preparation (sanitize + images) -------------------------
  useEffect(() => {
    const archive = archiveRef.current;
    if (loadState !== 'ready' || !archive || chapters.length === 0) return;
    const chapter = chapters[currentChapter - 1];
    if (!chapter) return;
    const generation = ++generationRef.current;
    const baseDir = chapter.href.includes('/')
      ? chapter.href.slice(0, chapter.href.lastIndexOf('/'))
      : '';
    void (async () => {
      const xhtml = (await archive.readTextFile(chapter.href)) ?? '';
      const prepared = await prepareChapterHtml(archive, baseDir, xhtml);
      if (generationRef.current !== generation) {
        // Orphaned completion — revoke everything it minted immediately.
        for (const url of prepared.objectUrls) URL.revokeObjectURL(url);
        return;
      }
      for (const url of liveObjectUrlsRef.current) URL.revokeObjectURL(url);
      liveObjectUrlsRef.current = prepared.objectUrls;
      setChapterHtml(prepared.html);
    })();
  }, [loadState, chapters, currentChapter]);

  // Unmount revoke — the last generation standing must never outlive the surface.
  useEffect(() => {
    return () => {
      for (const url of liveObjectUrlsRef.current) URL.revokeObjectURL(url);
      liveObjectUrlsRef.current = [];
    };
  }, []);

  // ---- Chapter reporting -------------------------------------------------------
  useEffect(() => {
    if (loadState === 'ready' && chapters.length > 0) {
      onChapterInfoChange(currentChapter, chapters.length);
    }
  }, [loadState, currentChapter, chapters.length, onChapterInfoChange]);

  /** Scrolls the pending fragment / focused marker into view after render. */
  const performPendingScroll = useCallback(() => {
    const pending = pendingScrollRef.current;
    const article = articleRef.current;
    if (!article) return;
    if (pending.focusMarkerId) {
      const el = article.querySelector(`[data-marker-id="${pending.focusMarkerId}"]`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center' });
        pendingScrollRef.current = {};
        return;
      }
    }
    if (pending.fragment) {
      const escaped =
        typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(pending.fragment) : pending.fragment;
      const el = article.querySelector(`#${escaped}`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'start' });
        pendingScrollRef.current = {};
        return;
      }
    }
    if (pending.fragment !== undefined || pending.focusMarkerId !== undefined) {
      // Every dispatched jump lands at the top of the chapter unless a fragment or
      // focused marker claimed the scroll position above (REQ-DOC-04 contract).
      if (typeof scrollRef.current?.scrollTo === 'function') {
        scrollRef.current.scrollTo({ top: 0 });
      }
      pendingScrollRef.current = {};
    }
  }, [scrollRef]);

  // ---- Jump handling ------------------------------------------------------------
  useEffect(() => {
    if (!jumpTarget || jumpTarget.seq === lastJumpSeqRef.current) return;
    if (loadState !== 'ready' || chapters.length === 0) return;
    lastJumpSeqRef.current = jumpTarget.seq;
    const target = Math.max(1, Math.min(chapters.length, jumpTarget.chapter));
    pendingScrollRef.current = {
      fragment: jumpTarget.fragment ?? null,
      focusMarkerId: jumpTarget.focusMarkerId ?? null,
    };
    if (target !== currentChapter) {
      setCurrentChapterState(target);
      setChapterHtml(null); // loading gate — never flash the previous chapter
    } else {
      // Same chapter: no re-render will occur, so the scroll pass must run directly.
      if (typeof scrollRef.current?.scrollTo === 'function') {
        scrollRef.current.scrollTo({ top: 0 });
      }
      requestAnimationFrame(() => performPendingScroll());
    }
  }, [jumpTarget, loadState, chapters.length, currentChapter, performPendingScroll, scrollRef]);

  // ---- Highlight application (post-render, pristine DOM) ------------------------
  useLayoutEffect(() => {
    const article = articleRef.current;
    if (!article || chapterHtml === null || loadState !== 'ready') return;
    const chapterIndex = currentChapter - 1;

    interface WrapTarget {
      readonly marker: Marker;
      readonly textNode: Text;
      readonly start: number;
      readonly end: number;
    }
    const targets: WrapTarget[] = [];
    const failedIds: string[] = [];
    for (const marker of markers) {
      const parsed = parseEpubCfi(marker.anchor);
      if (!parsed || parsed.chapterIndex !== chapterIndex) continue;
      const resolved = resolveEpubCfiTextPosition(article, marker.anchor);
      if (!resolved) {
        failedIds.push(marker.id);
        continue;
      }
      targets.push({
        marker,
        textNode: resolved.textNode,
        start: resolved.startOffset,
        end: resolved.endOffset,
      });
    }
    setUnresolvableIds((prev) => {
      if (prev.length === failedIds.length && prev.every((id, i) => id === failedIds[i]))
        return prev;
      return failedIds;
    });

    // Same-node wraps run start-descending: an earlier wrap splits the node after the
    // later ranges, so every offset stays valid against the original node object.
    const byNode = new Map<Text, WrapTarget[]>();
    for (const t of targets) {
      const list = byNode.get(t.textNode) ?? [];
      list.push(t);
      byNode.set(t.textNode, list);
    }
    for (const list of byNode.values()) {
      list.sort((a, b) => b.start - a.start);
      for (const t of list) {
        try {
          const range = document.createRange();
          range.setStart(t.textNode, t.start);
          range.setEnd(t.textNode, t.end);
          const span = document.createElement('span');
          span.className = `vw-epub-hl c-${t.marker.color}`;
          span.dataset.markerId = t.marker.id;
          range.surroundContents(span);
        } catch {
          // A degraded edition can invalidate individual ranges — skip, never crash.
        }
      }
    }

    performPendingScroll();
  }, [chapterHtml, markers, currentChapter, loadState, performPendingScroll]);

  // ---- Selection → CFI toolbar ---------------------------------------------------
  const inspectSelection = useCallback(() => {
    const article = articleRef.current;
    if (!article || typeof window === 'undefined') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setPendingCreation(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setPendingCreation(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) {
      setPendingCreation(null);
      return;
    }
    if (range.startContainer.nodeType !== Node.TEXT_NODE) {
      // Element-level selection starts (rare for in-text drags) are not addressable
      // by the single-text-node CFI subset — ignore rather than mis-anchor.
      return;
    }

    // Measure against the PRISTINE structure — highlight mutations must never leak
    // into fresh CFI positions.
    unwrapHighlights(article);
    const textNode = range.startContainer as Text;
    const start = range.startOffset;
    const end = range.endContainer === textNode ? range.endOffset : textNode.data.length;
    if (end <= start) return;
    const cfi = cfiFromTextPosition(article, textNode, start, end, currentChapter - 1);
    if (!cfi) return;

    if (reassignMarkerId) {
      onReassignAnchor(reassignMarkerId, cfi);
      setReassignMarkerId(null);
      sel.removeAllRanges();
      return;
    }

    // Position the toolbar near the selection end, inside the scroll container.
    const scroller = scrollRef.current;
    const rect = range.getBoundingClientRect();
    const hostRect = scroller?.getBoundingClientRect();
    const top = rect.bottom - (hostRect?.top ?? 0) + (scroller?.scrollTop ?? 0) + 6;
    const left = rect.left - (hostRect?.left ?? 0) + (scroller?.scrollLeft ?? 0);
    const flipRight = hostRect ? rect.left + 320 > hostRect.right : false;
    setPendingCreation({ cfi, quote: text, top, left, flipRight });
  }, [currentChapter, reassignMarkerId, onReassignAnchor, scrollRef]);

  const handleArticleMouseUp = useCallback(
    (_e: ReactMouseEvent) => {
      // The selection is final at mouseup; inspect on the next tick so the browser
      // has committed the selection object.
      window.setTimeout(inspectSelection, 0);
    },
    [inspectSelection],
  );

  // Escape closes the creation toolbar.
  useEffect(() => {
    if (!pendingCreation) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPendingCreation(null);
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [pendingCreation]);

  const commitCreation = useCallback(
    (color: MarkerColor) => {
      if (!pendingCreation) return;
      onCreateCfiMarker({ quote: pendingCreation.quote, color, anchor: pendingCreation.cfi });
      setPendingCreation(null);
      window.getSelection()?.removeAllRanges();
    },
    [pendingCreation, onCreateCfiMarker],
  );

  // ---- Unresolved-anchor bookkeeping ----------------------------------------------
  const unresolvedMarkers = markers.filter((m) => {
    if (!isEpubCfiAnchor(m.anchor)) return true;
    const parsed = parseEpubCfi(m.anchor);
    if (!parsed) return true;
    if (parsed.chapterIndex >= chapters.length) return true;
    // Degraded-edition failures detected on the pristine DOM by the highlight pass.
    if (unresolvableIds.includes(m.id)) return true;
    return false;
  });

  // ---- Render ----------------------------------------------------------------------
  if (loadState === 'fallback') {
    return (
      <div ref={scrollRef} className="vw-scroll vw-doc-scroll vw-epub-scroll" tabIndex={-1}>
        <div className="vw-epub-fallback" role="note">
          <p className="vw-epub-fallback-note">
            EPUB 原本を読み込めないため抽出テキストを表示しています
          </p>
        </div>
        <article className="vw-doc-article vw-epub-fallback-body">
          <h1 id="doc-h1">{item.title}</h1>
          <p style={{ whiteSpace: 'pre-wrap' }}>{item.body}</p>
        </article>
      </div>
    );
  }

  if (loadState === 'loading' || chapters.length === 0) {
    return (
      <div ref={scrollRef} className="vw-scroll vw-doc-scroll vw-epub-scroll" tabIndex={-1}>
        <div className="vw-epub-loading" role="status">
          EPUB を読み込んでいます…
        </div>
      </div>
    );
  }

  const chapter = chapters[currentChapter - 1];
  const totalChapters = chapters.length;

  return (
    <div ref={scrollRef} className="vw-scroll vw-doc-scroll vw-epub-scroll" tabIndex={-1}>
      {unresolvedMarkers.length > 0 && !reassignMarkerId && (
        <div className="vw-epub-anchor-banner" role="status">
          <span>{unresolvedMarkers.length} 件の引用でアンカーが未指定です</span>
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
        <div className="vw-epub-anchor-banner is-armed" role="status">
          <span>章内のテキストを選択して引用の位置を指定してください</span>
          <button type="button" className="vw-btn" onClick={() => setReassignMarkerId(null)}>
            <span className="vw-control-label">キャンセル</span>
          </button>
        </div>
      )}
      {chapterHtml === null ? (
        <div className="vw-epub-loading" role="status">
          章を読み込んでいます…
        </div>
      ) : (
        // biome-ignore lint/a11y/useKeyWithClickEvents: click targets are highlight spans inside sanitized generated content, not the article itself — keyboard users reach the same quotes through the fully keyboard-operable quotes tab.
        <article
          ref={articleRef}
          className="vw-epub-page"
          aria-label={`${chapter?.title ?? ''}（${currentChapter} / ${totalChapters} 章）`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: REQ-DOC-03d — the reading surface must be keyboard-focusable so scroll keys and screen-reader navigation can land on the chapter itself.
          tabIndex={0}
          onMouseUp={handleArticleMouseUp}
          onClick={(e) => {
            // Highlight clicks focus the quotes-tab entry. React synthetic events bubble
            // out of the sanitized innerHTML content — no manual listener lifecycle.
            const hl = (e.target as Element | null)?.closest?.('.vw-epub-hl') as HTMLElement | null;
            const markerId = hl?.dataset?.markerId;
            if (markerId) onFocusMarker(markerId);
          }}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: the EPUB core layer sanitizes upstream — DOMPurify active-content stripping plus a deterministic zero-network pass (REQ-INGEST-03/REQ-DUAL-02) — before anything reaches this sink.
          dangerouslySetInnerHTML={{ __html: chapterHtml }}
        />
      )}
      {pendingCreation && (
        <div
          className="vw-epub-create-toolbar"
          role="toolbar"
          aria-label="マーカーの色を選択"
          style={
            pendingCreation.flipRight
              ? { top: pendingCreation.top, right: 8 }
              : { top: pendingCreation.top, left: Math.max(0, pendingCreation.left) }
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
    </div>
  );
}
