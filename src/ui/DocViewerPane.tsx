import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  parseDocumentBlocks,
  parseInlineMarkdown,
  type RenderedDocBlock,
  splitTextByMarkers,
} from '../core/markdown/renderMarkdown';
import {
  buildDesktopClipProtocolUrl,
  buildIsolatedHtmlSrcdoc,
} from '../core/security/htmlIsolation';
import {
  type ClipItem,
  type DocViewMode,
  type InspectorTab,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
  type RuntimeCapabilities,
  type ThemeMode,
} from '../core/types/clip';
import {
  ArrowLeftIcon,
  CheckIcon,
  ExternalLinkIcon,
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
  SplitIcon,
  StarIcon,
  UndoIcon,
} from './icons';
import { COLOR_LABELS } from './LeftNav';

const PRIMARY_PICKER_COLORS: readonly MarkerColor[] = ['yellow', 'teal', 'purple', 'blue'];

export interface DocViewerPaneProps {
  readonly item: ClipItem | null;
  readonly markers: readonly Marker[];
  readonly hasNote: boolean;
  readonly originalHtml: string | null;
  readonly docViewMode: DocViewMode;
  readonly inspectorTab: InspectorTab | null;
  readonly imageZoom: number;
  readonly theme: ThemeMode;
  readonly capabilities: RuntimeCapabilities | null;
  readonly isWide: boolean;
  readonly isNarrow: boolean;
  readonly isFullscreenDoc: boolean;
  readonly undoCount: number;
  readonly onBackToList: () => void;
  readonly onSetDocViewMode: (mode: DocViewMode) => void;
  readonly onToggleInspectorTab: (tab: InspectorTab) => void;
  readonly onAdjustImageZoom: (delta: number) => void;
  readonly onResetImageZoom: () => void;
  readonly onToggleFav: () => void;
  readonly onToggleRead: () => void;
  readonly onToggleFullscreenDoc: () => void;
  readonly onFocusMarker: (markerId: string) => void;
  readonly onCreateMarkerFromSelection: (quote: string, color: MarkerColor) => void;
  readonly onUndo: () => void;
  readonly onCopyUrl: (url: string) => void;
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
export function DocViewerPane({
  item,
  markers,
  hasNote,
  originalHtml,
  docViewMode,
  inspectorTab,
  imageZoom,
  theme,
  capabilities,
  isWide,
  isNarrow,
  isFullscreenDoc,
  undoCount,
  onBackToList,
  onSetDocViewMode,
  onToggleInspectorTab,
  onAdjustImageZoom,
  onResetImageZoom,
  onToggleFav,
  onToggleRead,
  onToggleFullscreenDoc,
  onFocusMarker,
  onCreateMarkerFromSelection,
  onUndo,
  onCopyUrl,
}: DocViewerPaneProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [selectionPopover, setSelectionPopover] = useState<SelectionPopover | null>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const contextKey = `${item?.id ?? ''}:${docViewMode}`;
  const prevContextKeyRef = useRef(contextKey);
  if (prevContextKeyRef.current !== contextKey) {
    prevContextKeyRef.current = contextKey;
    if (moreOpen) setMoreOpen(false);
    if (selectionPopover) setSelectionPopover(null);
  }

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

  const blocks = useMemo(() => (item ? parseDocumentBlocks(item.body) : []), [item]);

  const srcdoc = useMemo(() => {
    if (!item || (docViewMode !== 'html' && docViewMode !== 'split')) return '';
    return buildIsolatedHtmlSrcdoc(originalHtml ?? '', theme);
  }, [docViewMode, item, originalHtml, theme]);

  const isHtmlCapable = item?.format === 'html' || item?.format === 'bundle';
  const showOutlineTab = item?.format !== 'image' && item?.format !== 'video';

  // Desktop uses isolated `webclip-clip://` protocol when backed by local clip files
  const useDesktopProtocol =
    capabilities?.runtime === 'tauri' && Boolean(item?.path) && !item?.originalHtml;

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
      <div className="vw-scroll vw-doc-md-pane">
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
          className="vw-doc-article"
          onMouseUp={inspectSelection}
          onKeyUp={inspectSelection}
        >
          <h1 id="doc-h1">{item.title}</h1>
          {blocks.map((block, idx) =>
            renderBlock(block, `${item.id}-${block.kind}-${idx}`, markers, onFocusMarker),
          )}
        </article>
      </div>
    );
  };

  const renderIsolatedHtmlFrame = () => {
    if (!item) return null;
    if (useDesktopProtocol) {
      return (
        <iframe
          className="vw-html-frame"
          title="元 HTML（隔離表示）"
          sandbox=""
          referrerPolicy="no-referrer"
          src={buildDesktopClipProtocolUrl(item.id, 'original.html')}
        />
      );
    }
    return (
      <iframe
        className="vw-html-frame"
        title="元 HTML（隔離表示）"
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
      />
    );
  };

  const renderImageSurface = () => {
    if (!item) return null;
    return (
      <div className="vw-scroll vw-image-stage">
        <div className="vw-image-canvas" style={{ width: `${imageZoom}%` }} data-zoom={imageZoom}>
          {item.coverUrl ? (
            <img src={item.coverUrl} alt={item.title} className="vw-image-media" />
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
                <span>元の動画を開く</span>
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
    if (isHtmlCapable && docViewMode === 'html') {
      return <div className="vw-doc-html-wrap">{renderIsolatedHtmlFrame()}</div>;
    }
    if (isHtmlCapable && docViewMode === 'split') {
      return (
        <div className="vw-doc-split">
          <div className="vw-doc-split-left">{renderIsolatedHtmlFrame()}</div>
          <div className="vw-doc-split-right">{renderMarkdownSurface()}</div>
        </div>
      );
    }
    return renderMarkdownSurface();
  };

  return (
    <section className="vw-pane vw-doc-pane" aria-label="本文">
      <div className="vw-doc-topbar" role="toolbar" aria-label="文書操作">
        {isNarrow && (
          <button
            type="button"
            className="vw-back-btn"
            aria-label="一覧に戻る"
            onClick={onBackToList}
          >
            <ArrowLeftIcon size={13} />
            <span>一覧</span>
          </button>
        )}

        {/* Format-specific left controls ONLY (REQ-DOC-02) */}
        {item && isHtmlCapable && (
          <div className="vw-doc-mode-group">
            <button
              type="button"
              className="vw-mode-btn"
              aria-pressed={docViewMode === 'html'}
              aria-label={docViewMode === 'html' ? 'Markdown 表示へ切替' : '元 HTML 表示へ切替'}
              title={docViewMode === 'html' ? 'Markdown 表示へ切替' : '元 HTML 表示へ切替'}
              onClick={() => onSetDocViewMode(docViewMode === 'html' ? 'md' : 'html')}
            >
              {docViewMode === 'html' ? 'MD' : 'HTML'}
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-pressed={docViewMode === 'split'}
              aria-label="並行表示（元 HTML と Markdown）"
              title="並行表示（元 HTML と Markdown）"
              onClick={() => onSetDocViewMode(docViewMode === 'split' ? 'md' : 'split')}
            >
              <SplitIcon size={13} />
            </button>
          </div>
        )}

        {item?.format === 'image' && (
          <fieldset className="vw-zoom-group" aria-label="画像ズーム">
            <button
              type="button"
              className="vw-ib"
              aria-label="縮小"
              disabled={imageZoom <= 50}
              onClick={() => onAdjustImageZoom(-25)}
            >
              <MinusIcon size={12} />
            </button>
            <button
              type="button"
              className="vw-zoom-val"
              aria-label="ズームを100%に戻す"
              onClick={onResetImageZoom}
            >
              {imageZoom}%
            </button>
            <button
              type="button"
              className="vw-ib"
              aria-label="拡大"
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
              className="vw-ib vw-ib-badged"
              aria-pressed={inspectorTab === 'quotes'}
              aria-label="引用タブ"
              title="引用（12色マーカー）"
              onClick={() => onToggleInspectorTab('quotes')}
            >
              <QuoteIcon size={13} />
              {markers.length > 0 && <span className="vw-ib-count">{markers.length}</span>}
            </button>
            <button
              type="button"
              className={`vw-ib${hasNote ? ' has-indicator' : ''}`}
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
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label="その他の文書操作"
                title="その他の文書操作"
                onClick={() => setMoreOpen((v) => !v)}
              >
                <MoreHorizontalIcon size={13} />
              </button>
              {moreOpen && (
                <div className="vw-menu" role="menu" aria-label="文書メニュー">
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      onCopyUrl(item.url);
                      setMoreOpen(false);
                    }}
                  >
                    <span>URL をコピー</span>
                  </button>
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

      {renderBody()}
    </section>
  );
}
