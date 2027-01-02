import {
  Fragment,
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  parseDocumentBlocks,
  parseInlineMarkdown,
  type RenderedDocBlock,
  splitTextByMarkers,
} from '../core/markdown/renderMarkdown';
import { isScrolledToEnd } from '../core/reading/autoRead';
import {
  buildDesktopClipProtocolUrl,
  buildIsolatedHtmlSrcdoc,
  resolveImageDisplaySrc,
} from '../core/security/htmlIsolation';
import {
  type BundleChild,
  type ClipItem,
  type DocViewMode,
  type InspectorTab,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
  type RuntimeCapabilities,
  type ThemeMode,
} from '../core/types/clip';
import { ActionSheet, type ActionSheetItem } from './ActionSheet';
import { EpubViewerSurface } from './EpubViewerSurface';
import { FloatingPagePill, type FloatingPagePillHandle } from './FloatingPagePill';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ExternalLinkIcon,
  FolderIcon,
  InfoIcon,
  LinkIcon,
  MaximizeIcon,
  MinimizeIcon,
  MinusIcon,
  MoreHorizontalIcon,
  NoteIcon,
  OutlineIcon,
  PlayIcon,
  PlusIcon,
  QuoteIcon,
  RestoreIcon,
  SplitIcon,
  StarIcon,
  TrashIcon,
  UndoIcon,
} from './icons';
import { COLOR_LABELS } from './LeftNav';
import { PdfViewerSurface } from './PdfViewerSurface';
import { useDocStageInteractions } from './useDocStageInteractions';

const PRIMARY_PICKER_COLORS: readonly MarkerColor[] = ['yellow', 'teal', 'purple', 'blue'];

export interface DocViewerPaneProps {
  readonly item: ClipItem | null;
  readonly markers: readonly Marker[];
  readonly originalHtml: string | null;
  readonly bundleChildren: readonly BundleChild[];
  readonly activeBundleChildId: string | null;
  readonly docViewMode: DocViewMode;
  readonly inspectorTab: InspectorTab | null;
  readonly imageZoom: number;
  readonly theme: ThemeMode;
  readonly capabilities: RuntimeCapabilities | null;
  readonly isWide: boolean;
  readonly isNarrow: boolean;
  /**
   * ADR-06: scroll-end automatic read marking. Presence of the callback means the
   * trigger is enabled (`autoMarkRead && autoMarkReadOnScrollEnd`); the callback
   * itself re-validates every fire-time gate inside the controller, so this prop
   * is purely the scroll-end SENSOR.
   */
  readonly onAutoReadScrollEnd?: ((itemId: string) => void) | undefined;
  readonly isFullscreenDoc: boolean;
  readonly undoCount: number;
  readonly onBackToList: () => void;
  readonly onSetDocViewMode: (mode: DocViewMode) => void;
  readonly onToggleInspectorTab: (tab: InspectorTab) => void;
  readonly onAdjustImageZoom: (delta: number) => void;
  readonly onResetImageZoom: () => void;
  readonly onSelectBundleChild: (childId: string) => void;
  readonly onToggleFav: () => void;
  readonly onToggleRead: () => void;
  readonly onTrashItem: (itemId: string) => void;
  readonly onRestoreItem: (itemId: string) => void;
  readonly onRequestPurgeItem: (itemId: string) => void;
  readonly onToggleFullscreenDoc: () => void;
  readonly onFocusMarker: (markerId: string) => void;
  readonly onCreateMarkerFromSelection: (quote: string, color: MarkerColor) => void;
  /** PDF rect-marker creation (REQ-DOC-03d): quote + normalized pdf-rect anchor + color. */
  readonly onCreatePdfRectMarker: (input: {
    quote: string;
    color: MarkerColor;
    anchor: string;
  }) => void;
  /** Reassigns a PDF marker anchor from the unresolved-banner flow. */
  readonly onReassignPdfAnchor: (markerId: string, anchor: string) => void;
  readonly getOriginalBinary: (itemId: string) => Promise<Uint8Array | null>;
  readonly pdfCurrentPage: number;
  readonly pdfJumpTarget: { readonly page: number; readonly seq: number } | null;
  readonly onPdfCurrentPageChange: (page: number) => void;
  readonly onJumpToPdfPage: (page: number) => void;
  /** EPUB chapter state (Slice 4B, REQ-DOC-04). */
  readonly epubCurrentChapter: number;
  readonly epubJumpTarget: {
    readonly chapter: number;
    readonly seq: number;
    readonly fragment?: string | null;
    readonly focusMarkerId?: string | null;
  } | null;
  readonly onEpubCurrentChapterChange: (chapter: number) => void;
  readonly onJumpToEpubChapter: (chapter: number) => void;
  readonly onUndo: () => void;
  readonly onCopyUrl: (url: string) => void;
  readonly onRevealInFinder?: (itemId: string) => void;
  // Nested right inspector rendered below the full-width top bar (mm_2.0_ui `.doc-workspace`).
  readonly inspectorSlot?: ReactNode;
  /**
   * Cross-article navigation context (REQ-DOC-05): adjacent items in the list
   * ordering feed the edge-arrow tooltips and the swipe boundary-peek titles.
   */
  readonly articleNav: {
    readonly hasPrev: boolean;
    readonly hasNext: boolean;
    readonly prevTitle: string | null;
    readonly nextTitle: string | null;
  };
  /** Moves the selection to the previous/next article in the list ordering. */
  readonly onNavigateArticle: (dir: 'prev' | 'next') => void;
  /** Narrow inspector BottomSheet open — suppresses HUD and horizontal swipe. */
  readonly narrowSheetOpen: boolean;
}

interface SelectionPopover {
  readonly text: string;
  readonly showAllColors: boolean;
}

function renderHighlightedText(
  text: string,
  markers: readonly Marker[],
  onFocusMarker: (markerId: string) => void,
) {
  const segments = splitTextByMarkers(text, markers);
  return segments.map((seg, idx) => {
    const key = `${idx}-${seg.markerId ?? 'plain'}`;
    if (seg.markerId && seg.markerColor) {
      const markerId = seg.markerId;
      return (
        <mark key={key} className={`vw-mark c-${seg.markerColor}`} data-marker-id={markerId}>
          <button
            type="button"
            className="vw-mark-btn"
            aria-label={`引用を開く: ${seg.text.slice(0, 24)}`}
            onClick={() => onFocusMarker(markerId)}
          >
            {seg.text}
          </button>
        </mark>
      );
    }
    return <Fragment key={key}>{seg.text}</Fragment>;
  });
}

function renderInlineContent(
  text: string,
  markers: readonly Marker[],
  onFocusMarker: (markerId: string) => void,
) {
  const tokens = parseInlineMarkdown(text);
  return tokens.map((tok, idx) => {
    const key = `${idx}-${tok.kind}`;
    switch (tok.kind) {
      case 'bold':
        return <strong key={key}>{renderHighlightedText(tok.text, markers, onFocusMarker)}</strong>;
      case 'italic':
        return <em key={key}>{renderHighlightedText(tok.text, markers, onFocusMarker)}</em>;
      case 'code':
        return <code key={key}>{tok.text}</code>;
      case 'link':
        return (
          <a key={key} href={tok.href} target="_blank" rel="noopener noreferrer">
            {tok.text}
          </a>
        );
      default:
        return (
          <Fragment key={key}>{renderHighlightedText(tok.text, markers, onFocusMarker)}</Fragment>
        );
    }
  });
}

function keyedStrings(
  prefix: string,
  lines: readonly string[],
): readonly { key: string; text: string }[] {
  const counts = new Map<string, number>();
  return lines.map((text) => {
    const n = (counts.get(text) ?? 0) + 1;
    counts.set(text, n);
    return { key: `${prefix}-${text.slice(0, 24)}-${n}`, text };
  });
}

function renderBlock(
  block: RenderedDocBlock,
  key: string,
  markers: readonly Marker[],
  onFocusMarker: (markerId: string) => void,
) {
  switch (block.kind) {
    case 'heading':
      return block.level === 2 ? (
        <h2 key={key} id={block.id}>
          {renderInlineContent(block.text, markers, onFocusMarker)}
        </h2>
      ) : (
        <h3 key={key} id={block.id}>
          {renderInlineContent(block.text, markers, onFocusMarker)}
        </h3>
      );
    case 'bullet_list':
      return (
        <ul key={key}>
          {keyedStrings(`${key}-li`, block.items).map((entry) => (
            <li key={entry.key}>{renderInlineContent(entry.text, markers, onFocusMarker)}</li>
          ))}
        </ul>
      );
    case 'callout':
      return (
        <aside key={key} className={`vw-callout is-${block.calloutType.toLowerCase()}`}>
          <div className="vw-callout-title">
            <span className="vw-callout-badge">{block.calloutType}</span>
            {block.title && <span>{block.title}</span>}
          </div>
          {block.lines.length > 0 && (
            <div className="vw-callout-body">
              {keyedStrings(`${key}-cl`, block.lines).map((entry) => (
                <p key={entry.key}>{renderInlineContent(entry.text, markers, onFocusMarker)}</p>
              ))}
            </div>
          )}
        </aside>
      );
    case 'blockquote':
      return (
        <blockquote key={key} className="vw-doc-blockquote">
          {keyedStrings(`${key}-bq`, block.lines).map((entry) => (
            <p key={entry.key}>{renderInlineContent(entry.text, markers, onFocusMarker)}</p>
          ))}
        </blockquote>
      );
    case 'code':
      return (
        <pre key={key} className="vw-doc-code">
          <code data-lang={block.lang || undefined}>{block.content}</code>
        </pre>
      );
    case 'paragraph':
      return <p key={key}>{renderInlineContent(block.text, markers, onFocusMarker)}</p>;
    default: {
      const exhaustive: never = block;
      return exhaustive;
    }
  }
}

/**
 * Full-canvas Document Viewer supporting HTML/MD/Split isolation, Image zoom, Video link stage,
 * live 12-color `<mark>` highlighting, and selection-to-marker popover (REQ-DOC-01..03c).
 */
function DocViewerPaneImpl({
  item,
  markers,
  originalHtml,
  bundleChildren,
  activeBundleChildId,
  docViewMode,
  inspectorTab,
  imageZoom,
  theme,
  capabilities,
  isWide,
  isNarrow,
  onAutoReadScrollEnd,
  isFullscreenDoc,
  undoCount,
  onBackToList,
  onSetDocViewMode,
  onToggleInspectorTab,
  onAdjustImageZoom,
  onResetImageZoom,
  onSelectBundleChild,
  onToggleFav,
  onToggleRead,
  onTrashItem,
  onRestoreItem,
  onRequestPurgeItem,
  onToggleFullscreenDoc,
  onFocusMarker,
  onCreateMarkerFromSelection,
  onCreatePdfRectMarker,
  onReassignPdfAnchor,
  getOriginalBinary,
  pdfCurrentPage,
  pdfJumpTarget,
  onPdfCurrentPageChange,
  onJumpToPdfPage,
  epubCurrentChapter,
  epubJumpTarget,
  onEpubCurrentChapterChange,
  onJumpToEpubChapter,
  onUndo,
  onCopyUrl,
  onRevealInFinder,
  inspectorSlot,
  articleNav,
  onNavigateArticle,
  narrowSheetOpen,
}: DocViewerPaneProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [docActionSheetOpen, setDocActionSheetOpen] = useState(false);
  const [selectionPopover, setSelectionPopover] = useState<SelectionPopover | null>(null);
  const [pdfZoom, setPdfZoom] = useState(100);
  const [pdfNumPages, setPdfNumPages] = useState(1);
  const [epubNumChapters, setEpubNumChapters] = useState(1);
  const moreRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const docScrollRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<FloatingPagePillHandle>(null);
  const programmaticJumpUntilRef = useRef(0);

  const contextKey = `${item?.id ?? ''}:${docViewMode}`;
  const prevContextKeyRef = useRef(contextKey);
  if (prevContextKeyRef.current !== contextKey) {
    prevContextKeyRef.current = contextKey;
    if (moreOpen) setMoreOpen(false);
    if (docActionSheetOpen) setDocActionSheetOpen(false);
    if (selectionPopover) setSelectionPopover(null);
    if (pdfZoom !== 100) setPdfZoom(100);
    if (pdfNumPages !== 1) setPdfNumPages(1);
    if (epubNumChapters !== 1) setEpubNumChapters(1);
  }

  const [menuAlignStart, setMenuAlignStart] = useState(false);
  useLayoutEffect(() => {
    if (!moreOpen) {
      setMenuAlignStart(false);
      return;
    }
    const menu = moreRef.current?.querySelector<HTMLElement>('.vw-menu');
    if (!menu) return;
    if (menu.getBoundingClientRect().left < 0) {
      setMenuAlignStart(true);
    }
  }, [moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const isBundle = item?.format === 'bundle' && bundleChildren.length > 0;
  const isPdf = item?.format === 'pdf';
  const isEpub = item?.format === 'epub';
  const activeBundleIdx = useMemo(() => {
    if (!isBundle) return 0;
    const idx = bundleChildren.findIndex((c) => c.id === activeBundleChildId);
    return Math.max(idx, 0);
  }, [activeBundleChildId, bundleChildren, isBundle]);
  const activeBundleChild = isBundle ? (bundleChildren[activeBundleIdx] ?? null) : null;

  const blocks = useMemo(() => (item ? parseDocumentBlocks(item.body) : []), [item]);
  const bundleSheetBlocks = useMemo(
    () =>
      isBundle
        ? bundleChildren.map((child) => ({
            child,
            blocks: parseDocumentBlocks(child.body || child.excerpt, `sheet-${child.id}-h`),
          }))
        : [],
    [bundleChildren, isBundle],
  );

  const effectiveHtml = isBundle
    ? (activeBundleChild?.originalHtml ?? originalHtml ?? '')
    : (originalHtml ?? '');

  // Narrow viewports never enter Split (REQ-SHELL-05b): the effective mode
  // drives both the rendered body and the segmented control so they can never disagree.
  const effectiveDocViewMode: DocViewMode =
    isNarrow && docViewMode === 'split' ? 'md' : docViewMode;

  const srcdoc = useMemo(() => {
    if (!item || (effectiveDocViewMode !== 'html' && effectiveDocViewMode !== 'split')) return '';
    return buildIsolatedHtmlSrcdoc(effectiveHtml, theme);
  }, [effectiveDocViewMode, effectiveHtml, item, theme]);

  const isHtmlCapable = item?.format === 'html' || item?.format === 'bundle';
  const showOutlineTab = item?.format !== 'image' && item?.format !== 'video';

  // Desktop uses isolated `webclip-clip://` protocol when backed by local clip files
  const useDesktopProtocol =
    capabilities?.runtime === 'tauri' &&
    Boolean(item?.path) &&
    !item?.originalHtml &&
    !activeBundleChild?.originalHtml;

  const pokePill = () => pillRef.current?.poke();

  // ADR-06 scroll-end sensor — viewport/chapter positions are reported upward by
  // the PDF/EPUB surfaces; `{ total: 0 }` means "not yet reported" and must never
  // count as final, otherwise the first page of a long document could fire early.
  const pdfViewportInfoRef = useRef({ current: 0, total: 0 });
  const epubChapterInfoRef = useRef({ current: 0, total: 0 });

  const handleEpubChapterInfo = (currentChapter: number, totalChapters: number) => {
    epubChapterInfoRef.current = { current: currentChapter, total: totalChapters };
    setEpubNumChapters((prev) => (prev === totalChapters ? prev : totalChapters));
    onEpubCurrentChapterChange(currentChapter);
    // Chapter interaction keeps the pill alive for coarse-pointer users (REQ-DOC-04).
    pokePill();
  };

  const handlePdfViewportInfo = (currentPage: number, totalPages: number) => {
    pdfViewportInfoRef.current = { current: currentPage, total: totalPages };
    setPdfNumPages((prev) => (prev === totalPages ? prev : totalPages));
    onPdfCurrentPageChange(currentPage);
    // Scroll interaction counts as pill activity — touch/coarse-pointer users never
    // hover, so scrolling is what keeps the pill safely visible for them (REQ-DOC-04).
    pokePill();
  };

  const jumpToBundlePage = (oneBasedPage: number, restoreScrollFocus = false) => {
    if (!isBundle || bundleChildren.length === 0) return;
    const clampedIdx = Math.max(0, Math.min(bundleChildren.length - 1, oneBasedPage - 1));
    const target = bundleChildren[clampedIdx];
    if (!target) return;
    programmaticJumpUntilRef.current = performance.now() + 300;
    onSelectBundleChild(target.id);
    const sheetEl = document.getElementById(`sheet-${target.id}`);
    if (sheetEl && typeof sheetEl.scrollIntoView === 'function') {
      sheetEl.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
    if (restoreScrollFocus) {
      docScrollRef.current?.focus({ preventScroll: true });
    }
  };

  const handleDocScroll = () => {
    if (!isBundle || !docScrollRef.current) return;
    if (performance.now() < programmaticJumpUntilRef.current) return;
    const scroller = docScrollRef.current;
    if (scroller.scrollHeight <= scroller.clientHeight + 2) return;
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
      const last = bundleChildren[bundleChildren.length - 1];
      if (last && last.id !== activeBundleChild?.id) {
        onSelectBundleChild(last.id);
      }
      return;
    }
    const containerTop = scroller.getBoundingClientRect().top;
    const sheets = scroller.querySelectorAll<HTMLElement>('.vw-bundle-sheet');
    let bestId: string | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const el of sheets) {
      const dist = Math.abs(el.getBoundingClientRect().top - containerTop);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = el.dataset.childId ?? null;
      }
    }
    if (bestId && bestId !== activeBundleChild?.id) {
      onSelectBundleChild(bestId);
    }
  };

  const inspectSelection = () => {
    if (!articleRef.current || typeof window === 'undefined') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPopover(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionPopover(null);
      return;
    }
    const anchorInside = sel.anchorNode && articleRef.current.contains(sel.anchorNode);
    const focusInside = sel.focusNode && articleRef.current.contains(sel.focusNode);
    if (!anchorInside || !focusInside) {
      setSelectionPopover(null);
      return;
    }
    setSelectionPopover({ text, showAllColors: false });
  };

  const applySelectionMarker = (color: MarkerColor) => {
    if (!selectionPopover) return;
    const text = selectionPopover.text;
    setSelectionPopover(null);
    window.getSelection()?.removeAllRanges();
    onCreateMarkerFromSelection(text, color);
  };

  const renderMarkdownSurface = () => {
    if (!item) return null;
    const paletteColors = selectionPopover?.showAllColors ? MARKER_COLORS : PRIMARY_PICKER_COLORS;

    return (
      <div
        ref={docScrollRef}
        className="vw-scroll vw-doc-md-pane doc-scroll"
        tabIndex={-1}
        onScroll={handleDocScroll}
      >
        {selectionPopover && (
          <div className="vw-sel-popover" role="toolbar" aria-label="選択範囲にマーカーを付ける">
            {paletteColors.map((color) => (
              <button
                key={color}
                type="button"
                className="vw-swatch-btn"
                aria-label={`${COLOR_LABELS[color]}でマーカー`}
                title={`${COLOR_LABELS[color]}でマーカー`}
                onClick={() => applySelectionMarker(color)}
              >
                <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
              </button>
            ))}
            {!selectionPopover.showAllColors && (
              <button
                type="button"
                className="vw-ib"
                aria-label="全12色を展開"
                title="全12色を展開"
                onClick={() =>
                  setSelectionPopover((prev) => (prev ? { ...prev, showAllColors: true } : null))
                }
              >
                <PlusIcon size={11} />
              </button>
            )}
          </div>
        )}
        <article
          ref={articleRef}
          className={`vw-doc-article${isBundle ? ' is-bundle' : ''}`}
          onMouseUp={inspectSelection}
          onKeyUp={inspectSelection}
        >
          {isBundle ? (
            bundleSheetBlocks.map((sheet, idx) => (
              <Fragment key={sheet.child.id}>
                <section
                  id={`sheet-${sheet.child.id}`}
                  data-child-id={sheet.child.id}
                  data-sheet-index={idx}
                  className={`vw-bundle-sheet${sheet.child.id === activeBundleChild?.id ? ' is-active-sheet' : ''}`}
                >
                  {idx === 0 ? (
                    <h1 id="doc-h1">{sheet.child.title}</h1>
                  ) : (
                    <h2 className="vw-sheet-h1">{sheet.child.title}</h2>
                  )}
                  {sheet.blocks.map((block, bIdx) =>
                    renderBlock(
                      block,
                      `${sheet.child.id}-${block.kind}-${bIdx}`,
                      markers,
                      onFocusMarker,
                    ),
                  )}
                  <output
                    className="vw-sheet-folio"
                    aria-label={`ページ ${idx + 1} / ${bundleSheetBlocks.length}`}
                  >
                    {idx + 1} / {bundleSheetBlocks.length}
                  </output>
                </section>
                {idx < bundleSheetBlocks.length - 1 && (
                  <hr className="sheet-pagebreak vw-sheet-pagebreak" role="doc-pagebreak" />
                )}
              </Fragment>
            ))
          ) : (
            <>
              <h1 id="doc-h1">{item.title}</h1>
              {blocks.map((block, idx) =>
                renderBlock(block, `${item.id}-${block.kind}-${idx}`, markers, onFocusMarker),
              )}
            </>
          )}
        </article>
      </div>
    );
  };

  const renderIsolatedHtmlFrame = () => {
    if (!item) return null;
    // REQ-DOC-05 narrow touch bridging: taps inside the `sandbox=""` iframe never
    // bubble to the host stage, so the HUD toggle and edge swipes would be
    // unreachable. Transparent 18px edge gutters overlay ONLY the outermost strips
    // (center scrolling/selection stay inside the iframe) and forward touch to the
    // stage listeners as ordinary host-dom events. The sandbox attribute itself is
    // never weakened (REQ-INGEST-03).
    const gutters = isNarrow ? (
      <>
        <div className="vw-edge-gutter is-left" aria-hidden="true" />
        <div className="vw-edge-gutter is-right" aria-hidden="true" />
      </>
    ) : null;
    if (useDesktopProtocol) {
      return (
        <>
          <iframe
            className="vw-html-frame"
            title="元 HTML（隔離表示）"
            sandbox=""
            referrerPolicy="no-referrer"
            src={buildDesktopClipProtocolUrl(item.id, 'original.html')}
          />
          {gutters}
        </>
      );
    }
    return (
      <>
        <iframe
          className="vw-html-frame"
          title="元 HTML（隔離表示）"
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={srcdoc}
        />
        {gutters}
      </>
    );
  };

  const renderImageSurface = () => {
    if (!item) return null;
    // REQ-DOC-03c (Slice 1F-1): locally imported images resolve through the Desktop
    // `webclip-clip://` protocol via their registered coverPath; remote coverUrl images
    // and the placeholder fallback are unchanged.
    const imageSrc = resolveImageDisplaySrc(item, capabilities?.runtime);
    return (
      <div className="vw-scroll vw-image-stage" ref={docScrollRef}>
        <div className="vw-image-canvas" style={{ width: `${imageZoom}%` }} data-zoom={imageZoom}>
          {imageSrc ? (
            <img src={imageSrc} alt={item.title} className="vw-image-media" />
          ) : (
            <div className="vw-image-placeholder">
              <span>{item.title}</span>
              {item.dimensions && <span className="vw-mono-muted">{item.dimensions}</span>}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderVideoSurface = () => {
    if (!item) return null;
    return (
      <div className="vw-scroll vw-video-stage">
        <div className="vw-video-card">
          <div className="vw-video-poster">
            <span className="vw-video-play" aria-hidden="true">
              <PlayIcon size={22} />
            </span>
            {item.duration && <span className="vw-video-duration">{item.duration}</span>}
          </div>
          <div className="vw-video-meta">
            <h1 id="doc-h1" className="vw-video-title">
              {item.title}
            </h1>
            <div className="vw-video-sub">
              {item.host && <span>{item.host}</span>}
              {item.duration && <span>{item.duration}</span>}
            </div>
            {item.excerpt && <p className="vw-video-excerpt">{item.excerpt}</p>}
            {/^https?:\/\//i.test(item.url) && (
              <a
                className="vw-btn vw-video-open"
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLinkIcon size={13} />
                <span className="vw-control-label">元の動画を開く</span>
              </a>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderBody = () => {
    if (!item) {
      return (
        <div className="vw-empty">
          <p>表示する記事がありません</p>
        </div>
      );
    }
    if (item.format === 'image') return renderImageSurface();
    if (item.format === 'video') return renderVideoSurface();
    if (item.format === 'pdf') {
      return (
        <PdfViewerSurface
          key={item.id}
          item={item}
          markers={markers}
          zoom={pdfZoom}
          jumpTarget={pdfJumpTarget}
          scrollRef={docScrollRef}
          getOriginalBinary={getOriginalBinary}
          onViewportInfoChange={handlePdfViewportInfo}
          onCreateRectMarker={onCreatePdfRectMarker}
          onFocusMarker={onFocusMarker}
          onReassignAnchor={onReassignPdfAnchor}
        />
      );
    }
    if (item.format === 'epub') {
      return (
        <EpubViewerSurface
          key={item.id}
          item={item}
          markers={markers}
          jumpTarget={epubJumpTarget}
          scrollRef={docScrollRef}
          getOriginalBinary={getOriginalBinary}
          onChapterInfoChange={handleEpubChapterInfo}
          onCreateCfiMarker={onCreatePdfRectMarker}
          onFocusMarker={onFocusMarker}
          onReassignAnchor={onReassignPdfAnchor}
          onJumpToChapter={onJumpToEpubChapter}
        />
      );
    }
    if (isHtmlCapable && effectiveDocViewMode === 'html') {
      // The wrap doubles as the stage scroller reference: it never scrolls itself
      // (the iframe document scrolls internally, invisible to the host), but the
      // swipe layer needs a translation target for rubber-band/intra-slide frames
      // and a stable element for measurements. Split mode keeps the ref on the
      // markdown `.vw-scroll` — only one surface may own it at a time.
      return (
        <div className="vw-doc-html-wrap" ref={docScrollRef}>
          {renderIsolatedHtmlFrame()}
        </div>
      );
    }
    if (isHtmlCapable && effectiveDocViewMode === 'split') {
      return (
        <div className="vw-doc-split">
          <div className="vw-doc-split-left">{renderIsolatedHtmlFrame()}</div>
          <div className="vw-doc-split-right">{renderMarkdownSurface()}</div>
        </div>
      );
    }
    return renderMarkdownSurface();
  };

  // Narrow ActionSheet rows mirror the wide `.vw-menu` popover exactly (REQ-SHELL-05b).
  const buildDocActionItems = (): ActionSheetItem[] => {
    if (!item) return [];
    const rows: ActionSheetItem[] = [
      {
        id: 'copy-url',
        label: 'URL をコピー',
        icon: <LinkIcon size={15} />,
        onSelect: () => onCopyUrl(item.url),
      },
    ];
    if (capabilities?.canRevealInFileManager && item.path && onRevealInFinder) {
      rows.push({
        id: 'reveal',
        label: 'Finder で表示',
        icon: <FolderIcon size={15} />,
        onSelect: () => onRevealInFinder(item.id),
      });
    }
    if (item.trashedAt) {
      rows.push({
        id: 'restore',
        label: 'ゴミ箱から復元',
        icon: <RestoreIcon size={15} />,
        onSelect: () => onRestoreItem(item.id),
      });
      rows.push({
        id: 'purge',
        label: '完全削除',
        icon: <TrashIcon size={15} />,
        danger: true,
        onSelect: () => onRequestPurgeItem(item.id),
      });
    } else {
      rows.push({
        id: 'trash',
        label: '削除（ゴミ箱へ移動）',
        icon: <TrashIcon size={15} />,
        danger: true,
        onSelect: () => onTrashItem(item.id),
      });
    }
    return rows;
  };

  // ── REQ-DOC-05: swipe paging context per format ─────────────────────────
  const turnPage = (dir: 'prev' | 'next') => {
    const delta = dir === 'next' ? 1 : -1;
    if (isBundle) {
      jumpToBundlePage(activeBundleIdx + 1 + delta);
    } else if (isPdf) {
      const next = pdfCurrentPage + delta;
      if (next >= 1 && next <= pdfNumPages) onJumpToPdfPage(next);
    } else if (isEpub) {
      const next = epubCurrentChapter + delta;
      if (next >= 1 && next <= epubNumChapters) onJumpToEpubChapter(next);
    }
  };

  const multiPage =
    (isBundle && bundleChildren.length > 1) ||
    (isPdf === true && pdfNumPages > 1) ||
    (isEpub === true && epubNumChapters > 1);
  const hasPrevPage = isBundle
    ? activeBundleIdx > 0
    : isPdf
      ? pdfCurrentPage > 1
      : isEpub
        ? epubCurrentChapter > 1
        : false;
  const hasNextPage = isBundle
    ? activeBundleIdx < bundleChildren.length - 1
    : isPdf
      ? pdfCurrentPage < pdfNumPages
      : isEpub
        ? epubCurrentChapter < epubNumChapters
        : false;

  const { stageRef, hudOpen, swipeAnimClass } = useDocStageInteractions({
    isNarrow,
    narrowSheetOpen,
    paging: { multiPage, hasPrevPage, hasNextPage, turnPage },
    articles: {
      hasPrev: articleNav.hasPrev,
      hasNext: articleNav.hasNext,
      prevTitle: articleNav.prevTitle,
      nextTitle: articleNav.nextTitle,
      navigate: onNavigateArticle,
    },
    scrollRef: docScrollRef,
    enabled: Boolean(item),
  });

  // ADR-06 scroll-end sensor. The listener attaches to the STABLE stage wrapper in
  // the capture phase — scroll events do not bubble, but they do propagate downward
  // during capture, so surface swaps (markdown ↔ html ↔ pdf ↔ epub ↔ image) never
  // orphan the listener. The final-page gate confines multi-page formats to their
  // last page/chapter; short non-scrollable documents can never misfire because
  // `isScrolledToEnd` demands genuine scroll slack.
  // Security boundary (REQ-INGEST-03): original-HTML view renders inside a
  // sandbox="" isolated iframe whose internal scrolling is unreachable from this
  // document by design — no sensor may ever be attached inside it. For that surface
  // the dwell-time trigger (autoMarkReadDelaySec) carries automatic read marking;
  // Split / Markdown / PDF / EPUB surfaces run both triggers.
  useEffect(() => {
    if (!onAutoReadScrollEnd || !item) return;
    const stage = stageRef.current;
    if (!stage) return;
    const itemId = item.id;
    const itemFormat = item.format;
    const onScrollCapture = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLElement)) return;
      if (
        !isScrolledToEnd({
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          thresholdPx: 24,
        })
      )
        return;
      if (isBundle) {
        const last = bundleChildren[bundleChildren.length - 1];
        if (last && activeBundleChild?.id !== last.id) return;
      } else if (itemFormat === 'pdf') {
        const v = pdfViewportInfoRef.current;
        if (!(v.total >= 1 && v.current >= v.total)) return;
      } else if (itemFormat === 'epub') {
        const v = epubChapterInfoRef.current;
        if (!(v.total >= 1 && v.current >= v.total)) return;
      }
      onAutoReadScrollEnd(itemId);
    };
    stage.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
    return () => stage.removeEventListener('scroll', onScrollCapture, { capture: true });
  }, [onAutoReadScrollEnd, item, isBundle, bundleChildren, activeBundleChild, stageRef]);

  // Reset multi-page position knowledge on article switch — a stale "last page"
  // report from the previous article must never satisfy the gate for the next one.
  const autoReadPositionItemRef = useRef<string | null>(null);
  useEffect(() => {
    const currentId = item?.id ?? null;
    if (autoReadPositionItemRef.current === currentId) return;
    autoReadPositionItemRef.current = currentId;
    pdfViewportInfoRef.current = { current: 0, total: 0 };
    epubChapterInfoRef.current = { current: 0, total: 0 };
  }, [item]);

  // Edge arrows render in single-document contexts only (REQ-DOC-05):
  // wide fullscreen reader or narrow single-column detail.
  const showEdgeNav = Boolean(item) && (isFullscreenDoc || isNarrow);
  const prevTip = articleNav.hasPrev
    ? `前の記事：${articleNav.prevTitle ?? ''}（k / Alt+←）`
    : '前の記事なし';
  const nextTip = articleNav.hasNext
    ? `次の記事：${articleNav.nextTitle ?? ''}（j / Alt+→）`
    : '次の記事なし';

  return (
    <section
      className="vw-pane vw-doc-pane"
      aria-label="本文"
      onMouseMove={isBundle || isPdf || isEpub ? pokePill : undefined}
    >
      <div className="vw-doc-topbar" role="toolbar" aria-label="文書操作">
        {isNarrow && (
          <button
            type="button"
            className="vw-back-btn"
            aria-label="一覧に戻る"
            onClick={onBackToList}
          >
            <ArrowLeftIcon size={13} />
            <span className="vw-control-label">一覧</span>
          </button>
        )}

        {/* Format-specific left controls ONLY (REQ-DOC-02) — mm_2.0_ui `.seg` segmented control */}
        {item && isHtmlCapable && (
          <fieldset className="vw-doc-mode-seg" aria-label="表示モード">
            <button
              type="button"
              className="vw-doc-mode-seg-btn"
              aria-pressed={effectiveDocViewMode === 'html'}
              aria-label="元 HTML 表示"
              title="元 HTML 表示"
              onClick={() => {
                if (effectiveDocViewMode !== 'html') onSetDocViewMode('html');
              }}
            >
              <span className="vw-control-label">HTML</span>
            </button>
            <button
              type="button"
              className="vw-doc-mode-seg-btn"
              aria-pressed={effectiveDocViewMode === 'md'}
              aria-label="Markdown 表示"
              title="Markdown 表示"
              onClick={() => {
                if (effectiveDocViewMode !== 'md') onSetDocViewMode('md');
              }}
            >
              <span className="vw-control-label">MD</span>
            </button>
            {!isNarrow && (
              <button
                type="button"
                className="vw-doc-mode-seg-btn"
                aria-pressed={effectiveDocViewMode === 'split'}
                aria-label="並行表示（元 HTML と Markdown）"
                title="並行表示（元 HTML と Markdown）"
                onClick={() => {
                  if (effectiveDocViewMode !== 'split') onSetDocViewMode('split');
                }}
              >
                <SplitIcon size={13} />
              </button>
            )}
          </fieldset>
        )}

        {item?.format === 'pdf' && (
          <fieldset className="vw-zoom-group" aria-label="PDF ズーム">
            <button
              type="button"
              className="vw-ib"
              aria-label="縮小"
              title="縮小"
              disabled={pdfZoom <= 75}
              onClick={() => setPdfZoom((z) => Math.max(75, z - 25))}
            >
              <MinusIcon size={12} />
            </button>
            <button
              type="button"
              className="vw-zoom-val"
              aria-label="ズームを100%に戻す"
              title="ズームを100%に戻す"
              onClick={() => setPdfZoom(100)}
            >
              <span className="vw-control-label">{pdfZoom}%</span>
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-label="拡大"
              title="拡大"
              disabled={pdfZoom >= 150}
              onClick={() => setPdfZoom((z) => Math.min(150, z + 25))}
            >
              <PlusIcon size={12} />
            </button>
          </fieldset>
        )}

        {item?.format === 'image' && (
          <fieldset className="vw-zoom-group" aria-label="画像ズーム">
            <button
              type="button"
              className="vw-ib"
              aria-label="縮小"
              title="縮小"
              disabled={imageZoom <= 50}
              onClick={() => onAdjustImageZoom(-25)}
            >
              <MinusIcon size={12} />
            </button>
            <button
              type="button"
              className="vw-zoom-val"
              aria-label="ズームを100%に戻す"
              title="ズームを100%に戻す"
              onClick={onResetImageZoom}
            >
              <span className="vw-control-label">{imageZoom}%</span>
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-label="拡大"
              title="拡大"
              disabled={imageZoom >= 200}
              onClick={() => onAdjustImageZoom(25)}
            >
              <PlusIcon size={12} />
            </button>
          </fieldset>
        )}

        <span className="vw-spacer" />

        {undoCount > 0 && (
          <button
            type="button"
            className="vw-ib"
            aria-label="元に戻す（Z）"
            title="元に戻す（Z）"
            onClick={onUndo}
          >
            <UndoIcon size={13} />
          </button>
        )}

        {item && (
          <>
            <button
              type="button"
              className="vw-ib is-fav"
              aria-pressed={item.fav}
              aria-label="お気に入り"
              title="お気に入り（f）"
              onClick={onToggleFav}
            >
              <StarIcon filled={item.fav} />
            </button>
            <button
              type="button"
              className="vw-ib is-read"
              aria-pressed={!item.unread}
              aria-label="既読を切り替え"
              title={item.unread ? '既読にする（e）' : '未読に戻す（e）'}
              onClick={onToggleRead}
            >
              <CheckIcon />
            </button>

            <span className="vw-tb-div" aria-hidden="true" />

            {/* Nested 5-tab Inspector toggles (REQ-DOC-02, REQ-INSP-01..05) */}
            <button
              type="button"
              className="vw-ib"
              aria-pressed={inspectorTab === 'info'}
              aria-label="情報タブ"
              title="情報"
              onClick={() => onToggleInspectorTab('info')}
            >
              <InfoIcon size={13} />
            </button>
            {showOutlineTab && (
              <button
                type="button"
                className="vw-ib"
                aria-pressed={inspectorTab === 'outline'}
                aria-label="アウトラインタブ"
                title="アウトライン"
                onClick={() => onToggleInspectorTab('outline')}
              >
                <OutlineIcon size={13} />
              </button>
            )}
            <button
              type="button"
              className="vw-ib"
              aria-pressed={inspectorTab === 'quotes'}
              aria-label="引用タブ"
              title="引用（12色マーカー）"
              onClick={() => onToggleInspectorTab('quotes')}
            >
              <QuoteIcon size={13} />
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-pressed={inspectorTab === 'note'}
              aria-label="メモタブ"
              title="メモ（m）"
              onClick={() => onToggleInspectorTab('note')}
            >
              <NoteIcon size={13} />
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-pressed={inspectorTab === 'links'}
              aria-label="リンクタブ"
              title="リンク"
              onClick={() => onToggleInspectorTab('links')}
            >
              <LinkIcon size={13} />
            </button>

            <span className="vw-tb-div" aria-hidden="true" />

            <div className="vw-menu-anchor" ref={moreRef}>
              <button
                type="button"
                className="vw-ib"
                aria-haspopup={isNarrow ? 'dialog' : 'menu'}
                aria-expanded={isNarrow ? docActionSheetOpen : moreOpen}
                aria-label="その他の文書操作"
                title="その他の文書操作"
                onClick={() => {
                  // REQ-SHELL-05b: narrow viewports present document operations as
                  // an ActionSheet; wide/medium keep the anchored popover menu.
                  if (isNarrow) setDocActionSheetOpen(true);
                  else setMoreOpen((v) => !v);
                }}
              >
                <MoreHorizontalIcon size={13} />
              </button>
              {moreOpen && !isNarrow && (
                <div
                  className={`vw-menu${menuAlignStart ? ' is-align-start' : ''}`}
                  role="menu"
                  aria-label="文書メニュー"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      onCopyUrl(item.url);
                      setMoreOpen(false);
                    }}
                  >
                    <span className="vw-control-label">URL をコピー</span>
                  </button>
                  {capabilities?.canRevealInFileManager && item.path && onRevealInFinder && (
                    <button
                      type="button"
                      role="menuitem"
                      className="vw-menu-row"
                      onClick={() => {
                        onRevealInFinder(item.id);
                        setMoreOpen(false);
                      }}
                    >
                      <span className="vw-control-label">Finder で表示</span>
                    </button>
                  )}
                  <hr className="vw-menu-sep" />
                  {item.trashedAt ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="vw-menu-row"
                        onClick={() => {
                          onRestoreItem(item.id);
                          setMoreOpen(false);
                        }}
                      >
                        <RestoreIcon size={12} />
                        <span className="vw-control-label">ゴミ箱から復元</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="vw-menu-row is-danger"
                        onClick={() => {
                          onRequestPurgeItem(item.id);
                          setMoreOpen(false);
                        }}
                      >
                        <TrashIcon size={12} />
                        <span className="vw-control-label">完全削除</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="vw-menu-row is-danger"
                      onClick={() => {
                        onTrashItem(item.id);
                        setMoreOpen(false);
                      }}
                    >
                      <TrashIcon size={12} />
                      <span className="vw-control-label">削除（ゴミ箱へ移動）</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {isWide && (
          <button
            type="button"
            className="vw-ib"
            aria-pressed={isFullscreenDoc}
            aria-label={isFullscreenDoc ? '全画面を解除' : '本文を全画面表示'}
            title={isFullscreenDoc ? '全画面を解除' : '本文を全画面表示'}
            onClick={onToggleFullscreenDoc}
          >
            {isFullscreenDoc ? <MinimizeIcon size={13} /> : <MaximizeIcon size={13} />}
          </button>
        )}
      </div>

      {item?.trashedAt && (
        <div className="vw-trash-banner" role="status">
          <span>
            このクリップはゴミ箱に入っています（引用・メモ・実ファイルは保持されています）
          </span>
          <div className="vw-trash-banner-actions">
            <button type="button" className="vw-btn" onClick={() => onRestoreItem(item.id)}>
              <span className="vw-control-label">復元</span>
            </button>
            <button
              type="button"
              className="vw-btn is-danger"
              onClick={() => onRequestPurgeItem(item.id)}
            >
              <span className="vw-control-label">完全削除</span>
            </button>
          </div>
        </div>
      )}

      <div className="vw-doc-workspace">
        <div
          ref={stageRef}
          className={`vw-doc-stage-wrap${hudOpen ? ' hud-open' : ''}${swipeAnimClass ? ` ${swipeAnimClass}` : ''}`}
        >
          {renderBody()}

          {showEdgeNav && (
            <>
              <button
                type="button"
                className="vw-edge-nav is-prev"
                aria-label={prevTip}
                title={prevTip}
                disabled={!articleNav.hasPrev}
                onClick={() => onNavigateArticle('prev')}
              >
                <ArrowLeftIcon size={15} />
              </button>
              <button
                type="button"
                className="vw-edge-nav is-next"
                aria-label={nextTip}
                title={nextTip}
                disabled={!articleNav.hasNext}
                onClick={() => onNavigateArticle('next')}
              >
                <ArrowRightIcon size={15} />
              </button>
            </>
          )}

          {/* Cross-article rubber-band boundary peek card — position/state/text are
              mutated imperatively during the gesture to avoid per-frame re-renders. */}
          <div className="vw-swipe-boundary-peek" aria-hidden="true">
            <span className="vw-sbp-icon vw-sbp-icon-prev">
              <ArrowLeftIcon size={13} />
            </span>
            <span className="vw-sbp-icon vw-sbp-icon-next">
              <ArrowRightIcon size={13} />
            </span>
            <span className="vw-sbp-text">
              <span className="vw-sbp-label" />
              <span className="vw-sbp-title" />
            </span>
          </div>

          {/* Bottom-Center Floating Page Pill (REQ-DOC-04: multi-page formats) */}
          {isBundle && (
            <FloatingPagePill
              key={`bundle-pill-${item?.id ?? ''}`}
              ref={pillRef}
              currentPage={activeBundleIdx + 1}
              totalPages={bundleChildren.length}
              scrollFocusRef={docScrollRef}
              forceVisible={hudOpen}
              defaultVisible={!isNarrow}
              onJump={(page, restoreFocus) => jumpToBundlePage(page, restoreFocus)}
            />
          )}
          {isPdf && pdfNumPages > 1 && (
            <FloatingPagePill
              key={`pdf-pill-${item?.id ?? ''}`}
              ref={pillRef}
              currentPage={pdfCurrentPage}
              totalPages={pdfNumPages}
              scrollFocusRef={docScrollRef}
              forceVisible={hudOpen}
              defaultVisible={!isNarrow}
              onJump={(page) => onJumpToPdfPage(page)}
            />
          )}
          {isEpub && epubNumChapters > 1 && (
            <FloatingPagePill
              key={`epub-pill-${item?.id ?? ''}`}
              ref={pillRef}
              currentPage={epubCurrentChapter}
              totalPages={epubNumChapters}
              scrollFocusRef={docScrollRef}
              labels={{
                nav: '章の移動',
                prev: '前の章',
                next: '次の章',
                input: '章番号',
              }}
              forceVisible={hudOpen}
              defaultVisible={!isNarrow}
              onJump={(chapter) => onJumpToEpubChapter(chapter)}
            />
          )}
        </div>
        {inspectorSlot}
      </div>

      {/* REQ-SHELL-05b: narrow ⋯ operations as a bottom ActionSheet. The item set
          mirrors the wide popover menu byte-for-byte — same operations, touch rows. */}
      {isNarrow && item && (
        <ActionSheet
          open={docActionSheetOpen}
          title={item.title}
          ariaLabel="文書メニュー"
          items={buildDocActionItems()}
          onClose={() => setDocActionSheetOpen(false)}
        />
      )}
    </section>
  );
}

export const DocViewerPane = memo(DocViewerPaneImpl);
