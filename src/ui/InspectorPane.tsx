import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  serializeQuotationMarkdown,
  stripQuotationMetaForClipboard,
} from '../core/markdown/companion';
import { extractMarkdownOutline } from '../core/markdown/renderMarkdown';
import {
  type ClipItem,
  type InspectorTab,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
} from '../core/types/clip';
import type { CreateMarkerInput, SaveNoteOptions } from '../state/useViewerController';
import { CloseIcon, ExternalLinkIcon, MoreHorizontalIcon, PlusIcon } from './icons';
import { COLOR_LABELS } from './LeftNav';
import { NoteEditor } from './NoteEditor';

const PRIMARY_COLORS: readonly MarkerColor[] = ['yellow', 'teal', 'purple', 'blue'];

const FORMAT_LABELS: Readonly<Record<ClipItem['format'], string>> = {
  html: 'HTML',
  pdf: 'PDF',
  epub: 'EPUB',
  image: '画像',
  video: '動画',
  bundle: 'バンドル',
};

export interface InspectorPaneProps {
  readonly tab: InspectorTab;
  readonly item: ClipItem;
  readonly markers: readonly Marker[];
  readonly note: string;
  readonly focusedMarkerId: string | null;
  readonly onClose: () => void;
  readonly onCreateMarker: (input: CreateMarkerInput) => Promise<Marker | null>;
  readonly onUpdateMarkerColor: (
    itemId: string,
    markerId: string,
    color: MarkerColor,
  ) => Promise<void>;
  readonly onUpdateMarkerNote: (itemId: string, markerId: string, note: string) => Promise<void>;
  readonly onDeleteMarker: (itemId: string, markerId: string) => Promise<void>;
  readonly onDeleteAllMarkers: (itemId: string) => Promise<void>;
  readonly onSaveNote: (itemId: string, markdown: string, options?: SaveNoteOptions) => void;
  readonly onCopyText: (text: string, label: string) => void;
}

interface QuoteCardProps {
  readonly marker: Marker;
  readonly isFocused: boolean;
  readonly onChangeColor: (color: MarkerColor) => void;
  readonly onSaveQuoteNote: (note: string) => void;
  readonly onDelete: () => void;
}

function QuoteCard({
  marker,
  isFocused,
  onChangeColor,
  onSaveQuoteNote,
  onDelete,
}: QuoteCardProps) {
  const [showAllColors, setShowAllColors] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState(marker.note ?? '');
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraftNote(marker.note ?? '');
  }, [marker.note]);

  useEffect(() => {
    if (isFocused && cardRef.current && typeof cardRef.current.scrollIntoView === 'function') {
      cardRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [isFocused]);

  const visibleColors = showAllColors
    ? MARKER_COLORS
    : PRIMARY_COLORS.includes(marker.color)
      ? PRIMARY_COLORS
      : [...PRIMARY_COLORS, marker.color];

  const commitNote = () => {
    setEditingNote(false);
    onSaveQuoteNote(draftNote);
  };

  return (
    <div
      ref={cardRef}
      className={`vw-qcard c-${marker.color}${isFocused ? ' is-focused' : ''}`}
      data-marker-id={marker.id}
    >
      <blockquote className="vw-qcard-quote">{marker.quote}</blockquote>

      {/* Restored inline Quote Note UI (ADR-02): silent when empty, understated when populated */}
      {editingNote ? (
        <div className="vw-qcard-note-edit">
          <textarea
            className="vw-qcard-note-input"
            aria-label="引用メモを編集"
            rows={2}
            value={draftNote}
            onChange={(e) => setDraftNote(e.target.value)}
            onBlur={commitNote}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                commitNote();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setDraftNote(marker.note ?? '');
                setEditingNote(false);
              }
            }}
          />
        </div>
      ) : (
        marker.note && (
          <button
            type="button"
            className="vw-qcard-note-view"
            aria-label="引用メモを編集"
            onClick={() => setEditingNote(true)}
          >
            {marker.note}
          </button>
        )
      )}

      <div className="vw-qcard-bar">
        <fieldset className="vw-qcard-colors" aria-label="マーカー色を変更">
          {visibleColors.map((c) => (
            <button
              key={c}
              type="button"
              className={`vw-swatch-btn${marker.color === c ? ' is-active' : ''}`}
              aria-pressed={marker.color === c}
              aria-label={`色を${COLOR_LABELS[c]}に変更`}
              title={COLOR_LABELS[c]}
              onClick={() => onChangeColor(c)}
            >
              <span className={`vw-swatch sw-${c}`} aria-hidden="true" />
            </button>
          ))}
          <button
            type="button"
            className="vw-qcard-mini-btn"
            aria-label={showAllColors ? '主要色に戻す' : '全12色を表示'}
            title={showAllColors ? '主要色に戻す' : '全12色を表示'}
            onClick={() => setShowAllColors((v) => !v)}
          >
            {showAllColors ? '−' : '+12'}
          </button>
        </fieldset>

        <div className="vw-qcard-actions">
          {!editingNote && (
            <button
              type="button"
              className="vw-qcard-mini-btn"
              onClick={() => setEditingNote(true)}
            >
              {marker.note ? 'メモ編集' : 'メモを追加'}
            </button>
          )}
          <button
            type="button"
            className="vw-qcard-del"
            aria-label="引用を削除"
            title="引用を削除（Z で元に戻す）"
            onClick={onDelete}
          >
            <CloseIcon size={11} />
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Nested 5-tab Right Inspector (REQ-INSP-01..05, ADR-01/02):
 * - Quotes (`引用 N`): 32px surface/raised header + full surface/base canvas, 12-color palette,
 *   restored inline quote notes, hover/keyboard `+` manual inserter, instant `Z` Undo.
 * - Note (`メモ`): 32px surface/raised header + full-height CodeMirror 6 Live-Preview Markdown canvas.
 * - Info / Outline / Links: clean baseline views ready for Phase 3 advanced editing.
 */
export function InspectorPane({
  tab,
  item,
  markers,
  note,
  focusedMarkerId,
  onClose,
  onCreateMarker,
  onUpdateMarkerColor,
  onUpdateMarkerNote,
  onDeleteMarker,
  onDeleteAllMarkers,
  onSaveNote,
  onCopyText,
}: InspectorPaneProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const [draftQuote, setDraftQuote] = useState('');
  const [draftColor, setDraftColor] = useState<MarkerColor>('yellow');
  const [draftShowAllColors, setDraftShowAllColors] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const panelKey = `${tab}:${item.id}`;
  const prevPanelKeyRef = useRef(panelKey);
  if (prevPanelKeyRef.current !== panelKey) {
    prevPanelKeyRef.current = panelKey;
    if (menuOpen) setMenuOpen(false);
    if (insertAt !== null) setInsertAt(null);
    if (draftQuote) setDraftQuote('');
  }

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const outline = useMemo(
    () => extractMarkdownOutline(item.title, item.body),
    [item.body, item.title],
  );

  const openInserterAt = (index: number) => {
    setInsertAt(index);
    setDraftQuote('');
    setDraftColor('yellow');
    setDraftShowAllColors(false);
  };

  const computeInsertOrder = (index: number): number => {
    if (markers.length === 0) return 10;
    if (index <= 0) return (markers[0]?.order ?? 10) / 2;
    if (index >= markers.length) return (markers[markers.length - 1]?.order ?? 0) + 10;
    const before = markers[index - 1]?.order ?? 0;
    const after = markers[index]?.order ?? before + 10;
    return (before + after) / 2;
  };

  const commitManualQuote = async () => {
    const trimmed = draftQuote.trim();
    const targetIdx = insertAt;
    setInsertAt(null);
    setDraftQuote('');
    if (!trimmed || targetIdx === null) return;
    await onCreateMarker({
      itemId: item.id,
      quote: trimmed,
      color: draftColor,
      order: computeInsertOrder(targetIdx),
      manual: true,
    });
  };

  const renderManualInserter = (slotIndex: number) => {
    if (insertAt === slotIndex) {
      const colors = draftShowAllColors ? MARKER_COLORS : PRIMARY_COLORS;
      return (
        <div className="vw-q-draft">
          <textarea
            className="vw-q-draft-input"
            aria-label="手動引用を入力"
            rows={2}
            value={draftQuote}
            onChange={(e) => setDraftQuote(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void commitManualQuote();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setInsertAt(null);
                setDraftQuote('');
              }
            }}
          />
          <div className="vw-q-draft-foot">
            <div className="vw-qcard-colors">
              {colors.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`vw-swatch-btn${draftColor === c ? ' is-active' : ''}`}
                  aria-pressed={draftColor === c}
                  aria-label={`新規引用の色: ${COLOR_LABELS[c]}`}
                  onClick={() => setDraftColor(c)}
                >
                  <span className={`vw-swatch sw-${c}`} aria-hidden="true" />
                </button>
              ))}
              {!draftShowAllColors && (
                <button
                  type="button"
                  className="vw-qcard-mini-btn"
                  aria-label="新規引用で全12色を表示"
                  onClick={() => setDraftShowAllColors(true)}
                >
                  +12
                </button>
              )}
            </div>
            <div className="vw-qcard-actions">
              <button
                type="button"
                className="vw-qcard-mini-btn"
                onClick={() => {
                  setInsertAt(null);
                  setDraftQuote('');
                }}
              >
                キャンセル
              </button>
              <button type="button" className="vw-btn" onClick={() => void commitManualQuote()}>
                追加
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <button
        type="button"
        className="vw-q-inserter"
        aria-label="ここに手動引用を挿入"
        onClick={() => openInserterAt(slotIndex)}
      >
        <span className="vw-q-inserter-line" aria-hidden="true" />
        <PlusIcon size={11} />
        <span className="vw-q-inserter-line" aria-hidden="true" />
      </button>
    );
  };

  const headerTitle =
    tab === 'quotes'
      ? `引用 ${markers.length}`
      : tab === 'note'
        ? 'メモ'
        : tab === 'info'
          ? '情報'
          : tab === 'outline'
            ? 'アウトライン'
            : 'リンク';

  return (
    <aside className="vw-pane vw-insp-pane" aria-label={`インスペクター: ${headerTitle}`}>
      {/* 32px fixed surface/raised header band (REQ-INSP-03a / REQ-INSP-04) */}
      <div className="vw-insp-head">
        <span className="vw-insp-title">{headerTitle}</span>
        <span className="vw-spacer" />

        {(tab === 'quotes' || tab === 'note') && (
          <div className="vw-menu-anchor" ref={menuRef}>
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={`${headerTitle}メニュー`}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MoreHorizontalIcon size={13} />
            </button>
            {menuOpen && tab === 'quotes' && (
              <div className="vw-menu" role="menu" aria-label="引用メニュー">
                <button
                  type="button"
                  role="menuitem"
                  className="vw-menu-row"
                  onClick={() => {
                    openInserterAt(markers.length);
                    setMenuOpen(false);
                  }}
                >
                  <span>手動引用を追加</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="vw-menu-row"
                  onClick={() => {
                    const md = stripQuotationMetaForClipboard(
                      serializeQuotationMarkdown(item.title, markers, { includeH1: false }),
                    );
                    onCopyText(md, '引用 Markdown');
                    setMenuOpen(false);
                  }}
                >
                  <span>Markdown をコピー</span>
                </button>
                {markers.length > 0 && (
                  <>
                    <hr className="vw-menu-sep" />
                    <button
                      type="button"
                      role="menuitem"
                      className="vw-menu-row is-danger"
                      onClick={() => {
                        void onDeleteAllMarkers(item.id);
                        setMenuOpen(false);
                      }}
                    >
                      <span>すべて削除</span>
                    </button>
                  </>
                )}
              </div>
            )}
            {menuOpen && tab === 'note' && (
              <div className="vw-menu" role="menu" aria-label="メモメニュー">
                <button
                  type="button"
                  role="menuitem"
                  className="vw-menu-row"
                  onClick={() => {
                    onCopyText(note, 'メモ Markdown');
                    setMenuOpen(false);
                  }}
                >
                  <span>Markdown をコピー</span>
                </button>
                {note.trim().length > 0 && (
                  <>
                    <hr className="vw-menu-sep" />
                    <button
                      type="button"
                      role="menuitem"
                      className="vw-menu-row is-danger"
                      onClick={() => {
                        onSaveNote(item.id, '', { recordUndo: true, previousNote: note });
                        setMenuOpen(false);
                      }}
                    >
                      <span>メモをクリア</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          className="vw-ib"
          aria-label="インスペクターを閉じる"
          onClick={onClose}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      {/* Tab Body — clean surface/base canvas */}
      {tab === 'quotes' && (
        <div className="vw-scroll vw-insp-canvas">
          {renderManualInserter(0)}
          {markers.map((marker, idx) => (
            <Fragment key={marker.id}>
              <QuoteCard
                marker={marker}
                isFocused={focusedMarkerId === marker.id}
                onChangeColor={(color) => void onUpdateMarkerColor(item.id, marker.id, color)}
                onSaveQuoteNote={(nextNote) =>
                  void onUpdateMarkerNote(item.id, marker.id, nextNote)
                }
                onDelete={() => void onDeleteMarker(item.id, marker.id)}
              />
              {renderManualInserter(idx + 1)}
            </Fragment>
          ))}
        </div>
      )}

      {tab === 'note' && (
        <div className="vw-insp-note-wrap">
          <NoteEditor key={item.id} itemId={item.id} value={note} onSave={onSaveNote} />
        </div>
      )}

      {tab === 'info' && (
        <div className="vw-scroll vw-insp-info">
          <dl className="vw-info-dl">
            <div className="vw-info-row">
              <dt>コレクション</dt>
              <dd>{item.collection}</dd>
            </div>
            <div className="vw-info-row">
              <dt>タグ</dt>
              <dd className="vw-info-tags">
                {item.tags.map((tag) => (
                  <span key={tag} className="vw-chip">
                    #{tag}
                  </span>
                ))}
              </dd>
            </div>
            <div className="vw-info-row">
              <dt>URL</dt>
              <dd className="vw-info-url">
                {/^https?:\/\//i.test(item.url) ? (
                  <a href={item.url} target="_blank" rel="noopener noreferrer">
                    <span>{item.url}</span>
                    <ExternalLinkIcon size={11} />
                  </a>
                ) : (
                  <span>{item.url}</span>
                )}
              </dd>
            </div>
            <div className="vw-info-row">
              <dt>形式</dt>
              <dd>{FORMAT_LABELS[item.format]}</dd>
            </div>
            {item.dimensions && (
              <div className="vw-info-row">
                <dt>解像度</dt>
                <dd className="vw-mono">{item.dimensions}</dd>
              </div>
            )}
            <div className="vw-info-row">
              <dt>保存日</dt>
              <dd className="vw-mono">{item.saved}</dd>
            </div>
            <div className="vw-info-row">
              <dt>更新日</dt>
              <dd className="vw-mono">{item.updated}</dd>
            </div>
            <div className="vw-info-row">
              <dt>サイズ</dt>
              <dd className="vw-mono">{item.size}</dd>
            </div>
            {item.path && (
              <div className="vw-info-row">
                <dt>パス</dt>
                <dd className="vw-mono vw-info-path">{item.path}</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {tab === 'outline' && (
        <div className="vw-scroll vw-insp-outline">
          <div className="vw-toc-tree">
            {outline.map((heading) => (
              <button
                key={heading.id}
                type="button"
                className={`vw-toc-item is-l${heading.level}`}
                onClick={() => {
                  const target = document.getElementById(heading.id);
                  if (target && typeof target.scrollIntoView === 'function') {
                    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }
                }}
              >
                {heading.text}
              </button>
            ))}
          </div>
        </div>
      )}

      {tab === 'links' && (
        <div className="vw-scroll vw-insp-info">
          <div className="vw-links-sec">
            <div className="vw-links-head">リンク 0</div>
          </div>
          <div className="vw-links-sec">
            <div className="vw-links-head">バックリンク 0</div>
          </div>
        </div>
      )}
    </aside>
  );
}
