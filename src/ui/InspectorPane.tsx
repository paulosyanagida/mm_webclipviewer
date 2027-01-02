import type { KeyboardEvent, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isEpubCfiAnchor } from '../core/epub/epubCfi';
import type { EpubTocNode } from '../core/epub/epubPath';
import {
  serializeQuotationMarkdown,
  stripQuotationMetaForClipboard,
} from '../core/markdown/companion';
import { buildOutlineTree, type OutlineTreeNode } from '../core/markdown/renderMarkdown';
import { normalizeSearchText } from '../core/query/search';
import {
  type BundleChild,
  type ClipItem,
  type CollectionNode,
  type ConflictResolution,
  type InspectorTab,
  type ItemLinkRef,
  type ItemLinksData,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
  type RuntimeCapabilities,
} from '../core/types/clip';
import type {
  CreateMarkerInput,
  ExternalNoteConflict,
  SaveNoteOptions,
} from '../state/useViewerController';
import { loadEpubDocument } from './epub/epubDocumentCache';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalLinkIcon,
  FolderIcon,
  InfoIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PlusIcon,
} from './icons';
import { COLOR_LABELS } from './LeftNav';
import { NoteEditor } from './NoteEditor';
import { PdfThumbnailRail } from './PdfThumbnailRail';
import { PortableNote } from './PortableNote';

const PRIMARY_COLORS: readonly MarkerColor[] = ['yellow', 'teal', 'purple', 'blue'];

const FORMAT_LABELS: Readonly<Record<ClipItem['format'], string>> = {
  html: 'HTML',
  pdf: 'PDF',
  epub: 'EPUB',
  image: '画像',
  video: '動画',
  bundle: 'バンドル',
};

interface FlatCollectionOption {
  readonly id: string;
  readonly name: string;
  readonly label: string;
}

function flattenCollections(nodes: readonly CollectionNode[], prefix = ''): FlatCollectionOption[] {
  const out: FlatCollectionOption[] = [];
  for (const node of nodes) {
    out.push({
      id: node.id,
      name: node.name,
      label: prefix ? `${prefix}${node.name}` : node.name,
    });
    if (node.children.length > 0) {
      out.push(...flattenCollections(node.children, `${prefix}└ `));
    }
  }
  return out;
}

export interface InspectorPaneProps {
  readonly tab: InspectorTab;
  readonly item: ClipItem;
  readonly collections: readonly CollectionNode[];
  readonly knownTags: readonly string[];
  readonly searchLinkCandidates: (
    sourceId: string,
    text: string,
  ) => Promise<readonly ItemLinkRef[]>;
  readonly bundleChildren: readonly BundleChild[];
  readonly markers: readonly Marker[];
  readonly note: string;
  readonly links: ItemLinksData;
  readonly externalNoteConflict: ExternalNoteConflict | null;
  readonly capabilities: RuntimeCapabilities | null;
  readonly focusedMarkerId: string | null;
  readonly focusTagInputSeq: number;
  readonly onClose: () => void;
  readonly onCreateMarker: (input: CreateMarkerInput) => Promise<Marker | null>;
  readonly onUpdateMarkerColor: (
    itemId: string,
    markerId: string,
    color: MarkerColor,
  ) => Promise<boolean>;
  readonly onUpdateMarkerNote: (itemId: string, markerId: string, note: string) => Promise<boolean>;
  readonly onDeleteMarker: (itemId: string, markerId: string) => Promise<boolean>;
  readonly onDeleteAllMarkers: (itemId: string) => Promise<boolean>;
  readonly onSaveNote: (
    itemId: string,
    markdown: string,
    options?: SaveNoteOptions,
  ) => Promise<boolean>;
  readonly onMoveCollection: (itemId: string, collectionName: string) => Promise<boolean>;
  readonly onAddTag: (itemId: string, tag: string) => Promise<boolean>;
  readonly onRemoveTag: (itemId: string, tag: string) => Promise<boolean>;
  readonly onUpdateUrl: (itemId: string, nextUrl: string) => Promise<boolean>;
  readonly onAddLink: (sourceId: string, targetId: string) => Promise<boolean>;
  readonly onRemoveLink: (sourceId: string, targetId: string) => Promise<boolean>;
  readonly onSelectItem: (itemId: string) => void;
  readonly onSelectBundleChild: (childId: string) => void;
  /** PDF thumbnail rail wiring (REQ-DOC-03d outline-tab integration, Slice 4A). */
  readonly getOriginalBinary?: (itemId: string) => Promise<Uint8Array | null>;
  readonly pdfCurrentPage?: number;
  readonly onJumpToPdfPage?: (page: number) => void;
  /** EPUB 3-level TOC wiring (REQ-INSP-02 outline-tab integration, Slice 4B). */
  readonly epubCurrentChapter?: number;
  readonly onJumpToEpubChapter?: (chapter: number, opts?: { fragment?: string | null }) => void;
  /** Quote-click anchor jump dispatch (EPUB CFI cross-chapter jumps, Slice 4B). */
  readonly onQuoteAnchorJump?: (marker: Marker) => void;
  readonly onCheckExternalNoteChange: (
    itemId: string,
    viewerDraft: string,
    isDirty: boolean,
  ) => Promise<boolean>;
  readonly onResolveExternalConflict: (resolution: ConflictResolution) => Promise<boolean>;
  readonly onOpenExternalEditor: (itemId: string, kind: 'note' | 'quotation') => Promise<void>;
  readonly onRevealInFinder: (itemId: string) => Promise<void>;
  readonly onCopyText: (text: string, label: string) => void;
}

interface QuoteCardProps {
  readonly marker: Marker;
  readonly isFocused: boolean;
  readonly trailingInserter: ReactNode;
  readonly onChangeColor: (color: MarkerColor) => void;
  readonly onSaveQuoteNote: (note: string) => Promise<boolean> | boolean;
  readonly onDelete: () => void;
  /** Jump to the in-document anchor (PDF rect / EPUB CFI) — absent for plain quotes. */
  readonly onJumpToAnchor?: (() => void) | undefined;
}

function QuoteCard({
  marker,
  isFocused,
  trailingInserter,
  onChangeColor,
  onSaveQuoteNote,
  onDelete,
  onJumpToAnchor,
}: QuoteCardProps) {
  const [showAllColors, setShowAllColors] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState(marker.note ?? '');
  const cardRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // UI-3B final: dynamic bar direction — the fixed idx===0 flip could not protect quotes
  // scrolled to the canvas top edge, so the direction is measured per block on hover /
  // focus / expansion / scroll. `--flip-part` reserves the flipped bar's drop zone so the
  // following inserter row is never overlapped (see app.css).
  const [flipDown, setFlipDown] = useState(false);
  // Roving tabindex (REQ-KBD-03): exactly one toolbar button is in the Tab order; the
  // active button is tracked by key so palette expansion never loses the position.
  const [activeButtonKey, setActiveButtonKey] = useState<string | null>(null);

  useEffect(() => {
    setDraftNote(marker.note ?? '');
  }, [marker.note]);

  useEffect(() => {
    if (isFocused && cardRef.current && typeof cardRef.current.scrollIntoView === 'function') {
      cardRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [isFocused]);

  const measureBarDirection = useCallback(() => {
    const wrap = wrapRef.current;
    const bar = barRef.current;
    if (!wrap || !bar) return;
    const canvas = wrap.closest('.vw-insp-canvas');
    if (!canvas) return;
    const spaceAbove = wrap.getBoundingClientRect().top - canvas.getBoundingClientRect().top;
    // The bar is measurable even while transparent — opacity never affects layout.
    const barHeight = Math.ceil(bar.getBoundingClientRect().height);
    const needed = barHeight + 8;
    setFlipDown(spaceAbove < needed);
  }, []);

  useEffect(() => {
    measureBarDirection();
    const wrap = wrapRef.current;
    const canvas = wrap?.closest('.vw-insp-canvas');
    if (!wrap || !canvas) return;
    let raf = 0;
    const onScrollOrResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measureBarDirection);
    };
    // Measurement-only listeners — pointerenter/focusin never drive interaction, they
    // just re-evaluate which direction the floating bar opens.
    wrap.addEventListener('pointerenter', measureBarDirection);
    wrap.addEventListener('focusin', measureBarDirection);
    canvas.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      cancelAnimationFrame(raf);
      wrap.removeEventListener('pointerenter', measureBarDirection);
      wrap.removeEventListener('focusin', measureBarDirection);
      canvas.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [measureBarDirection]);

  // Palette expansion changes the bar height — re-measure after the layout commits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: showAllColors is the intentional trigger — expansion changes the bar height, not the measurement logic
  useEffect(() => {
    measureBarDirection();
  }, [measureBarDirection, showAllColors]);

  const visibleColors = showAllColors
    ? MARKER_COLORS
    : PRIMARY_COLORS.includes(marker.color)
      ? PRIMARY_COLORS
      : [...PRIMARY_COLORS, marker.color];

  // Flattened toolbar button order: color swatches, the +12/− expander, memo, delete.
  const toolbarKeys = [
    ...visibleColors.map((c) => `sw-${c}`),
    'expand',
    ...(editingNote ? [] : ['memo']),
    'del',
  ];
  const effectiveActiveKey =
    activeButtonKey && toolbarKeys.includes(activeButtonKey) ? activeButtonKey : toolbarKeys[0];
  const tabIndexFor = (key: string) => (key === effectiveActiveKey ? 0 : -1);
  const onToolbarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    const targetKey = (e.target as HTMLElement).dataset?.tbkey;
    const currentIndex = targetKey ? toolbarKeys.indexOf(targetKey) : -1;
    if (currentIndex < 0) return;
    e.preventDefault();
    let nextIndex = currentIndex;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % toolbarKeys.length;
    if (e.key === 'ArrowLeft')
      nextIndex = (currentIndex - 1 + toolbarKeys.length) % toolbarKeys.length;
    if (e.key === 'Home') nextIndex = 0;
    if (e.key === 'End') nextIndex = toolbarKeys.length - 1;
    const nextKey = toolbarKeys[nextIndex] as string;
    setActiveButtonKey(nextKey);
    const nextButton = barRef.current?.querySelector<HTMLElement>(`[data-tbkey="${nextKey}"]`);
    nextButton?.focus();
  };

  const commitNote = () => {
    void Promise.resolve(onSaveQuoteNote(draftNote))
      .then((saved) => {
        // REQ-KBD-03: keep the editor open with the draft intact when the save fails.
        if (saved) setEditingNote(false);
      })
      .catch(() => {
        // Guarded actions never reject, but a rejecting promise must never surface as
        // an unhandled rejection — the editor simply stays open with the draft.
      });
  };

  // UI-3B (mm_2.0_ui b1b86733 `.qmd-block`): boxless quote — the blockquote itself carries
  // the 3px marker-color border over a transparent background, and the operation bar floats
  // above the block on hover/focus instead of consuming permanent in-flow space.
  return (
    <div
      ref={cardRef}
      className={`vw-qblock c-${marker.color}${isFocused ? ' is-focused' : ''}${flipDown ? ' is-flip' : ''}`}
      data-marker-id={marker.id}
    >
      <div ref={wrapRef} className="vw-qquote-wrap">
        <div
          ref={barRef}
          className={`vw-block-float-bar${showAllColors ? ' is-expanded' : ''}`}
          role="toolbar"
          aria-label="引用操作"
          onKeyDown={onToolbarKeyDown}
        >
          <fieldset className="vw-qcard-colors" aria-label="マーカー色を変更">
            {visibleColors.map((c) => (
              <button
                key={c}
                type="button"
                className={`vw-swatch-btn${marker.color === c ? ' is-active' : ''}`}
                aria-pressed={marker.color === c}
                aria-label={`色を${COLOR_LABELS[c]}に変更`}
                title={COLOR_LABELS[c]}
                data-tbkey={`sw-${c}`}
                tabIndex={tabIndexFor(`sw-${c}`)}
                onFocus={() => setActiveButtonKey(`sw-${c}`)}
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
              data-tbkey="expand"
              tabIndex={tabIndexFor('expand')}
              onFocus={() => setActiveButtonKey('expand')}
              onClick={() => setShowAllColors((v) => !v)}
            >
              <span className="vw-control-label">{showAllColors ? '−' : '+12'}</span>
            </button>
          </fieldset>

          <div className="vw-qcard-actions">
            {!editingNote && (
              <button
                type="button"
                className="vw-qcard-mini-btn"
                data-tbkey="memo"
                tabIndex={tabIndexFor('memo')}
                onFocus={() => setActiveButtonKey('memo')}
                onClick={() => setEditingNote(true)}
              >
                <span className="vw-control-label">{marker.note ? 'メモ編集' : 'メモを追加'}</span>
              </button>
            )}
            <button
              type="button"
              className="vw-qcard-del"
              aria-label="引用を削除"
              title="引用を削除（Z で元に戻す）"
              data-tbkey="del"
              tabIndex={tabIndexFor('del')}
              onFocus={() => setActiveButtonKey('del')}
              onClick={onDelete}
            >
              <CloseIcon size={11} />
            </button>
          </div>
        </div>

        {onJumpToAnchor ? (
          <button
            type="button"
            className="vw-qquote vw-qquote-jump"
            aria-label="本文内の引用位置へ移動"
            title="本文内の引用位置へ移動"
            onClick={onJumpToAnchor}
          >
            {marker.quote}
          </button>
        ) : (
          <blockquote className="vw-qquote">{marker.quote}</blockquote>
        )}

        {/* Restored inline Quote Note UI (ADR-02): silent when empty, understated when populated */}
        {editingNote ? (
          <div className="vw-qcard-note-edit">
            <textarea
              className="vw-qcard-note-input"
              aria-label="引用メモを編集"
              rows={2}
              // biome-ignore lint/a11y/noAutofocus: intentional — entering memo edit mode moves focus into the editor per roving-tabindex exit
              autoFocus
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
        {/* The trailing inserter lives INSIDE the wrap: the flipped-down bar drops
            `top: calc(100% + 4px)` below the whole wrap — geometrically clear of this
            row with no measurement, no layout shift, and no click stealing. */}
        {trailingInserter}
      </div>
    </div>
  );
}

/**
 * Nested 5-tab Right Inspector (REQ-INSP-01..05, ADR-01/02/09):
 * - Info: Collection dropdown, unified Tag chips + 24x24 dashed `+` combobox, inline URL editor,
 *   Editor-style icon-only left-aligned metadata, Finder reveal (zero redundant Title/Delete).
 * - Outline: Common recursive tree (`.vw-toc-tree` + 0.5px `.vw-indent-guides` + independent chevrons)
 *   for both single HTML/MD and Bundle parents.
 * - Quotes (`引用 N`): 32px surface/raised header + full surface/base canvas, 12-color palette,
 *   restored inline quote notes, hover/keyboard `+` manual inserter, external editor & Finder actions.
 * - Note (`メモ`): 32px surface/raised header + ADR-09 external conflict banner + CodeMirror 6 canvas.
 * - Links: `リンク N` (`+` searchable combobox + hover-transparent `×`) & `バックリンク N` (zero `なし`).
 */
export function InspectorPane({
  tab,
  item,
  collections,
  knownTags,
  searchLinkCandidates,
  bundleChildren,
  markers,
  note,
  links,
  externalNoteConflict,
  capabilities,
  focusedMarkerId,
  focusTagInputSeq,
  onClose,
  onCreateMarker,
  onUpdateMarkerColor,
  onUpdateMarkerNote,
  onDeleteMarker,
  onDeleteAllMarkers,
  onSaveNote,
  onMoveCollection,
  onAddTag,
  onRemoveTag,
  onUpdateUrl,
  onAddLink,
  onRemoveLink,
  onSelectItem,
  onSelectBundleChild,
  getOriginalBinary,
  pdfCurrentPage,
  onJumpToPdfPage,
  epubCurrentChapter,
  onJumpToEpubChapter,
  onQuoteAnchorJump,
  onCheckExternalNoteChange,
  onResolveExternalConflict,
  onOpenExternalEditor,
  onRevealInFinder,
  onCopyText,
}: InspectorPaneProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const [draftQuote, setDraftQuote] = useState('');
  const [draftColor, setDraftColor] = useState<MarkerColor>('yellow');
  const [draftShowAllColors, setDraftShowAllColors] = useState(false);

  const isPortable = capabilities?.runtime === 'singlehtml-memory';

  // Info tab inline editing state (REQ-INSP-01)
  const [tagPickerOpen, setTagPickerOpen] = useState(() => tab === 'info' && focusTagInputSeq > 0);
  const [tagQuery, setTagQuery] = useState('');
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState(item.url);

  // Outline tab collapse state (REQ-INSP-02)
  const [collapsedOutlineIds, setCollapsedOutlineIds] = useState<Readonly<Record<string, boolean>>>(
    {},
  );

  // EPUB TOC (REQ-INSP-02, Slice 4B): the outline tab shares the parsed package with the
  // reader surface through the document cache — no double parse, no double binary read.
  const [epubToc, setEpubToc] = useState<readonly EpubTocNode[] | null>(null);
  useEffect(() => {
    setEpubToc(null);
    if (item.format !== 'epub' || !getOriginalBinary) return;
    let cancelled = false;
    void (async () => {
      const bytes = await getOriginalBinary(item.id);
      if (cancelled || !bytes) return;
      const result = await loadEpubDocument(item.id, bytes);
      if (!cancelled && result.ok) setEpubToc(result.document.pkg.toc);
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id, item.format, getOriginalBinary]);

  // Links tab combobox state (REQ-INSP-05)
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const [linkQuery, setLinkQuery] = useState('');

  // Live Note editor draft tracking for ADR-09 external conflict detection
  const liveNoteDraftRef = useRef({ draft: note, isDirty: false });
  const menuRef = useRef<HTMLDivElement>(null);
  const tagInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);

  const panelKey = `${tab}:${item.id}`;
  const prevPanelKeyRef = useRef(panelKey);
  if (prevPanelKeyRef.current !== panelKey) {
    prevPanelKeyRef.current = panelKey;
    if (menuOpen) setMenuOpen(false);
    if (insertAt !== null) setInsertAt(null);
    if (draftQuote) setDraftQuote('');
    if (editingUrl) setEditingUrl(false);
    if (linkPickerOpen) setLinkPickerOpen(false);
    if (linkQuery) setLinkQuery('');
    if (tagPickerOpen && tab !== 'info') setTagPickerOpen(false);
  }

  useEffect(() => {
    setUrlDraft(item.url);
  }, [item.url]);

  useEffect(() => {
    liveNoteDraftRef.current = { draft: note, isDirty: false };
  }, [note]);

  // Open & focus tag combobox when `t` shortcut triggers `focusTagInputSeq`
  const prevFocusTagSeqRef = useRef(0);
  useEffect(() => {
    if (focusTagInputSeq !== prevFocusTagSeqRef.current && tab === 'info') {
      prevFocusTagSeqRef.current = focusTagInputSeq;
      setTagPickerOpen(true);
      window.setTimeout(() => tagInputRef.current?.focus(), 0);
    }
  }, [focusTagInputSeq, tab]);

  useEffect(() => {
    if (tagPickerOpen) {
      window.setTimeout(() => tagInputRef.current?.focus(), 0);
    }
  }, [tagPickerOpen]);

  useEffect(() => {
    if (editingUrl) {
      window.setTimeout(() => {
        urlInputRef.current?.focus();
        urlInputRef.current?.select();
      }, 0);
    }
  }, [editingUrl]);

  useEffect(() => {
    if (linkPickerOpen) {
      window.setTimeout(() => linkInputRef.current?.focus(), 0);
    }
  }, [linkPickerOpen]);

  // Check for external _note.md changes when returning focus to the app while Note tab is active (ADR-09)
  useEffect(() => {
    if (tab !== 'note') return;
    const onFocus = () => {
      void onCheckExternalNoteChange(
        item.id,
        liveNoteDraftRef.current.draft,
        liveNoteDraftRef.current.isDirty,
      );
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [item.id, onCheckExternalNoteChange, tab]);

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

  const flatCollections = useMemo(() => flattenCollections(collections), [collections]);

  const outlineTree = useMemo(
    () =>
      buildOutlineTree(
        item.title,
        item.body,
        item.format === 'bundle' ? bundleChildren : undefined,
      ),
    [bundleChildren, item.body, item.format, item.title],
  );

  const tagSuggestions = useMemo(() => {
    const existing = new Set(item.tags);
    const norm = normalizeSearchText(tagQuery.trim().replace(/^#/, ''));
    return knownTags
      .filter((t) => !existing.has(t))
      .filter((t) => !norm || normalizeSearchText(t).includes(norm))
      .slice(0, 8);
  }, [item.tags, knownTags, tagQuery]);

  const [linkCandidates, setLinkCandidates] = useState<readonly ItemLinkRef[]>([]);
  const [linkComposing, setLinkComposing] = useState(false);
  useEffect(() => {
    setLinkCandidates([]);
    if (!linkPickerOpen || linkComposing) return;
    let active = true;
    void searchLinkCandidates(item.id, linkQuery).then((candidates) => {
      if (active) setLinkCandidates(candidates);
    });
    return () => {
      active = false;
    };
  }, [item.id, linkQuery, linkPickerOpen, linkComposing, searchLinkCandidates]);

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
    if (!trimmed || targetIdx === null) {
      setInsertAt(null);
      setDraftQuote('');
      return;
    }
    const saved = await onCreateMarker({
      itemId: item.id,
      quote: trimmed,
      color: draftColor,
      order: computeInsertOrder(targetIdx),
      manual: true,
    });
    if (saved) {
      setInsertAt(null);
      setDraftQuote('');
    }
  };

  const commitLink = (targetId: string) => {
    // REQ-KBD-03: close the picker and clear the query only when the link is actually
    // saved — on failure the draft query stays so the user can retry the same target.
    void Promise.resolve(onAddLink(item.id, targetId))
      .then((saved) => {
        if (saved) {
          setLinkPickerOpen(false);
          setLinkQuery('');
        }
      })
      .catch(() => {
        // Guarded actions never reject — keep the picker open without unhandled rejections.
      });
  };

  const commitTag = async (raw: string) => {
    const cleaned = raw.trim().replace(/^#/, '');
    if (!cleaned) return;
    // REQ-KBD-03: keep the typed input when the save fails so nothing is lost.
    const saved = await onAddTag(item.id, cleaned);
    if (saved) {
      setTagQuery('');
      setTagPickerOpen(false);
    }
  };

  const commitUrl = async () => {
    const trimmed = urlDraft.trim();
    if (!trimmed || trimmed === item.url) {
      setUrlDraft(item.url);
      setEditingUrl(false);
      return;
    }
    // REQ-KBD-03: keep the editor open with the draft intact when the save fails.
    const saved = await onUpdateUrl(item.id, trimmed);
    if (saved) {
      setEditingUrl(false);
    }
  };

  const toggleOutlineCollapse = (nodeId: string) => {
    setCollapsedOutlineIds((prev) => ({ ...prev, [nodeId]: !prev[nodeId] }));
  };

  const jumpToOutlineNode = (node: OutlineTreeNode) => {
    if (node.bundleChildId) {
      onSelectBundleChild(node.bundleChildId);
    }
    window.setTimeout(() => {
      const target = document.getElementById(node.targetId);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 0);
  };

  const renderOutlineNodes = (nodes: readonly OutlineTreeNode[]) =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isExpanded = !collapsedOutlineIds[node.id];
      return (
        <Fragment key={node.id}>
          <div className={`vw-toc-row is-l${node.level}`}>
            {hasChildren ? (
              <button
                type="button"
                className="vw-toc-chevron"
                aria-expanded={isExpanded}
                aria-label={`${node.text}を${isExpanded ? '折りたたむ' : '展開'}`}
                title={`${node.text}を${isExpanded ? '折りたたむ' : '展開'}`}
                onClick={() => toggleOutlineCollapse(node.id)}
              >
                {isExpanded ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
              </button>
            ) : (
              <span className="vw-toc-spacer" aria-hidden="true" />
            )}
            <button
              type="button"
              className={`vw-toc-item is-l${node.level}`}
              onClick={() => jumpToOutlineNode(node)}
            >
              {node.text}
            </button>
          </div>
          {hasChildren && isExpanded && (
            <div className="vw-indent-guides">{renderOutlineNodes(node.children)}</div>
          )}
        </Fragment>
      );
    });

  // First preorder node pointing at the current chapter carries aria-current — the
  // contract is singular even when several entries address the same chapter.
  const epubAriaCurrentKey = (() => {
    if (!epubToc || epubCurrentChapter === undefined) return null;
    let found: string | null = null;
    const walk = (nodes: readonly EpubTocNode[], prefix: string) => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!node) continue;
        const key = `${prefix}-${i}`;
        if (found === null && node.chapterIndex + 1 === epubCurrentChapter) found = key;
        walk(node.children, key);
      }
    };
    walk(epubToc, 'epub-toc');
    return found;
  })();

  const renderEpubTocNodes = (nodes: readonly EpubTocNode[], prefix: string) =>
    nodes.map((node, i) => {
      const key = `${prefix}-${i}`;
      const hasChildren = node.children.length > 0;
      const isExpanded = !collapsedOutlineIds[key];
      const isCurrent = key === epubAriaCurrentKey;
      return (
        <Fragment key={key}>
          <div className={`vw-toc-row is-l${node.level}`}>
            {hasChildren ? (
              <button
                type="button"
                className="vw-toc-chevron"
                aria-expanded={isExpanded}
                aria-label={`${node.label}を${isExpanded ? '折りたたむ' : '展開'}`}
                title={`${node.label}を${isExpanded ? '折りたたむ' : '展開'}`}
                onClick={() => toggleOutlineCollapse(key)}
              >
                {isExpanded ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
              </button>
            ) : (
              <span className="vw-toc-spacer" aria-hidden="true" />
            )}
            <button
              type="button"
              className={`vw-toc-item is-l${node.level}`}
              aria-current={isCurrent ? 'location' : undefined}
              onClick={() =>
                onJumpToEpubChapter?.(node.chapterIndex + 1, { fragment: node.fragment })
              }
            >
              {node.label}
            </button>
          </div>
          {hasChildren && isExpanded && (
            <div className="vw-indent-guides">{renderEpubTocNodes(node.children, key)}</div>
          )}
        </Fragment>
      );
    });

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
                  <span className="vw-control-label">+12</span>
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
                <span className="vw-control-label">キャンセル</span>
              </button>
              <button type="button" className="vw-btn" onClick={() => void commitManualQuote()}>
                <span className="vw-control-label">追加</span>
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

  const activeConflict =
    externalNoteConflict && externalNoteConflict.itemId === item.id ? externalNoteConflict : null;
  const cleanedTagQuery = tagQuery.trim().replace(/^#/, '');
  const canCreateTag =
    cleanedTagQuery.length > 0 &&
    !item.tags.includes(cleanedTagQuery) &&
    !knownTags.includes(cleanedTagQuery);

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
                  <span className="vw-control-label">手動引用を追加</span>
                </button>
                {capabilities?.canOpenExternalEditor && (
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      void onOpenExternalEditor(item.id, 'quotation');
                      setMenuOpen(false);
                    }}
                  >
                    <span className="vw-control-label">エディターで開く</span>
                  </button>
                )}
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
                  <span className="vw-control-label">Markdown をコピー</span>
                </button>
                {capabilities?.canRevealInFileManager && item.path && (
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      void onRevealInFinder(item.id);
                      setMenuOpen(false);
                    }}
                  >
                    <span className="vw-control-label">Finder で表示</span>
                  </button>
                )}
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
                      <span className="vw-control-label">すべて削除</span>
                    </button>
                  </>
                )}
              </div>
            )}
            {menuOpen && tab === 'note' && (
              <div className="vw-menu" role="menu" aria-label="メモメニュー">
                {capabilities?.canOpenExternalEditor && (
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      void onOpenExternalEditor(item.id, 'note');
                      setMenuOpen(false);
                    }}
                  >
                    <span className="vw-control-label">エディターで開く</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="vw-menu-row"
                  onClick={() => {
                    onCopyText(note, 'メモ Markdown');
                    setMenuOpen(false);
                  }}
                >
                  <span className="vw-control-label">Markdown をコピー</span>
                </button>
                {capabilities?.canRevealInFileManager && item.path && (
                  <button
                    type="button"
                    role="menuitem"
                    className="vw-menu-row"
                    onClick={() => {
                      void onRevealInFinder(item.id);
                      setMenuOpen(false);
                    }}
                  >
                    <span className="vw-control-label">Finder で表示</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="vw-menu-row"
                  onClick={() => {
                    void onCheckExternalNoteChange(
                      item.id,
                      liveNoteDraftRef.current.draft,
                      liveNoteDraftRef.current.isDirty,
                    );
                    setMenuOpen(false);
                  }}
                >
                  <span className="vw-control-label">外部変更を確認</span>
                </button>
                {note.trim().length > 0 && (
                  <>
                    <hr className="vw-menu-sep" />
                    <button
                      type="button"
                      role="menuitem"
                      className="vw-menu-row is-danger"
                      onClick={() => {
                        void onSaveNote(item.id, '', { recordUndo: true, previousNote: note });
                        setMenuOpen(false);
                      }}
                    >
                      <span className="vw-control-label">メモをクリア</span>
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

      {/* Quotes Tab */}
      {tab === 'quotes' && (
        <div className="vw-scroll vw-insp-canvas vw-insp-canvas-quotes">
          {renderManualInserter(0)}
          {markers.map((marker, idx) => (
            <QuoteCard
              key={marker.id}
              marker={marker}
              isFocused={focusedMarkerId === marker.id}
              trailingInserter={renderManualInserter(idx + 1)}
              onChangeColor={(color) => void onUpdateMarkerColor(item.id, marker.id, color)}
              onSaveQuoteNote={(nextNote) => onUpdateMarkerNote(item.id, marker.id, nextNote)}
              onDelete={() => void onDeleteMarker(item.id, marker.id)}
              onJumpToAnchor={
                onQuoteAnchorJump && isEpubCfiAnchor(marker.anchor)
                  ? () => onQuoteAnchorJump(marker)
                  : undefined
              }
            />
          ))}
        </div>
      )}

      {/* Note Tab + ADR-09 External Conflict Protection Banner */}
      {tab === 'note' && (
        <div className="vw-insp-canvas vw-insp-note-wrap">
          {activeConflict && (
            <div className="vw-conflict-banner" role="alert">
              <div className="vw-conflict-title">外部エディターでメモが更新されました</div>
              <p className="vw-conflict-desc">
                どちらを残しても、もう一方は <code>_note.conflict-*.md</code> へ安全に退避します。
              </p>
              <div className="vw-conflict-actions">
                <button
                  type="button"
                  className="vw-btn"
                  onClick={() => void onResolveExternalConflict('keep_external')}
                >
                  <span className="vw-control-label">外部再読込（Viewer 側を退避）</span>
                </button>
                <button
                  type="button"
                  className="vw-btn"
                  onClick={() => void onResolveExternalConflict('keep_viewer')}
                >
                  <span className="vw-control-label">Viewer で上書き（外部側を退避）</span>
                </button>
              </div>
            </div>
          )}
          <NoteEditor
            key={item.id}
            itemId={item.id}
            value={note}
            onSave={onSaveNote}
            onDraftChange={(draft, isDirty) => {
              liveNoteDraftRef.current = { draft, isDirty };
            }}
          />
        </div>
      )}

      {/* Info Tab (REQ-INSP-01): Collection dropdown, unified tags, inline URL, left-aligned metadata */}
      {tab === 'info' && (
        <div className="vw-scroll vw-insp-info">
          <div className="vw-info-sec">
            <label className="vw-info-field-label" htmlFor="vw-info-col-select">
              コレクション
            </label>
            <select
              id="vw-info-col-select"
              aria-label="コレクション"
              className="vw-select"
              value={item.collection}
              onChange={(e) => void onMoveCollection(item.id, e.target.value)}
            >
              {!flatCollections.some((c) => c.name === item.collection) && (
                <option value={item.collection}>{item.collection}</option>
              )}
              {flatCollections.map((col) => (
                <option key={col.id} value={col.name}>
                  {col.label}
                </option>
              ))}
            </select>
          </div>

          <div className="vw-info-sec">
            <span className="vw-info-field-label">タグ</span>
            <div className="vw-info-tags">
              {item.tags.map((tag) => (
                <span key={tag} className="vw-info-tag">
                  <span>#{tag}</span>
                  <button
                    type="button"
                    className="vw-tag-del"
                    aria-label={`#${tag} を削除`}
                    onClick={() => void onRemoveTag(item.id, tag)}
                  >
                    <CloseIcon size={9} />
                  </button>
                </span>
              ))}
              <button
                type="button"
                className="vw-tag-add-btn"
                aria-label="タグを追加"
                aria-expanded={tagPickerOpen}
                title="タグを追加（t）"
                onClick={() => setTagPickerOpen((v) => !v)}
              >
                <PlusIcon size={11} />
              </button>
            </div>
            {tagPickerOpen && (
              <div className="vw-inline-combo">
                <input
                  ref={tagInputRef}
                  type="text"
                  className="vw-inline-input"
                  aria-label="タグを検索または作成"
                  placeholder="タグ名を入力して Enter…"
                  value={tagQuery}
                  onChange={(e) => setTagQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      const first = cleanedTagQuery || tagSuggestions[0];
                      if (first) void commitTag(first);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setTagPickerOpen(false);
                      setTagQuery('');
                    }
                  }}
                />
                {(tagSuggestions.length > 0 || canCreateTag) && (
                  <div className="vw-combo-list" role="listbox" aria-label="タグ候補">
                    {canCreateTag && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="vw-combo-item"
                        onClick={() => void commitTag(cleanedTagQuery)}
                      >
                        「#{cleanedTagQuery}」を新規作成
                      </button>
                    )}
                    {tagSuggestions.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="vw-combo-item"
                        onClick={() => void commitTag(tag)}
                      >
                        #{tag}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <hr className="vw-menu-sep" />

          {/* Editor-style icon-only left-aligned metadata (no redundant Title or Delete) */}
          <dl className="vw-info-dl">
            <div className="vw-info-row">
              <dt className="vw-info-dt">
                <LinkIcon size={11} />
                <span>URL</span>
              </dt>
              <dd className="vw-info-url">
                {editingUrl ? (
                  <>
                    <input
                      ref={urlInputRef}
                      type="url"
                      className="vw-inline-input"
                      aria-label="URL を編集"
                      value={urlDraft}
                      onChange={(e) => setUrlDraft(e.target.value)}
                      onBlur={() => void commitUrl()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitUrl();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setUrlDraft(item.url);
                          setEditingUrl(false);
                        }
                      }}
                    />
                    {isPortable && (
                      <PortableNote label="Portable mode の URL 変更について">
                        Portable mode の URL 変更はセッション限定で、差分パッチには含まれません。
                      </PortableNote>
                    )}
                  </>
                ) : (
                  <div className="vw-info-url-row">
                    {/^https?:\/\//i.test(item.url) ? (
                      <a href={item.url} target="_blank" rel="noopener noreferrer">
                        <span>{item.url}</span>
                        <ExternalLinkIcon size={11} />
                      </a>
                    ) : (
                      <span>{item.url || '—'}</span>
                    )}
                    <button
                      type="button"
                      className="vw-qcard-mini-btn"
                      aria-label="URL を編集"
                      onClick={() => {
                        setUrlDraft(item.url);
                        setEditingUrl(true);
                      }}
                    >
                      <span className="vw-control-label">編集</span>
                    </button>
                  </div>
                )}
              </dd>
            </div>
            <div className="vw-info-row">
              <dt className="vw-info-dt">
                <InfoIcon size={11} />
                <span>形式</span>
              </dt>
              <dd>
                {FORMAT_LABELS[item.format]}
                {item.linkOnly ? '（リンクのみ）' : ''}
              </dd>
            </div>
            {item.dimensions && (
              <div className="vw-info-row">
                <dt className="vw-info-dt">解像度</dt>
                <dd className="vw-mono">{item.dimensions}</dd>
              </div>
            )}
            <div className="vw-info-row">
              <dt className="vw-info-dt">保存日</dt>
              <dd className="vw-mono">{item.saved}</dd>
            </div>
            <div className="vw-info-row">
              <dt className="vw-info-dt">更新日</dt>
              <dd className="vw-mono">{item.updated}</dd>
            </div>
            <div className="vw-info-row">
              <dt className="vw-info-dt">サイズ</dt>
              <dd className="vw-mono">{item.size}</dd>
            </div>
            {item.path && (
              <div className="vw-info-row">
                <dt className="vw-info-dt">
                  <FolderIcon size={11} />
                  <span>パス</span>
                </dt>
                <dd className="vw-info-path-row">
                  <span className="vw-mono vw-info-path">{item.path}</span>
                  {capabilities?.canRevealInFileManager && (
                    <button
                      type="button"
                      className="vw-qcard-mini-btn"
                      onClick={() => void onRevealInFinder(item.id)}
                    >
                      <span className="vw-control-label">Finder で表示</span>
                    </button>
                  )}
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {/* Outline Tab (REQ-INSP-02): Common recursive tree with 0.5px indent guides & independent chevrons */}
      {tab === 'outline' && (
        <div className="vw-scroll vw-insp-outline">
          {item.format === 'pdf' && getOriginalBinary && onJumpToPdfPage ? (
            <PdfThumbnailRail
              key={item.id}
              itemId={item.id}
              currentPage={pdfCurrentPage ?? 1}
              getOriginalBinary={getOriginalBinary}
              onJumpToPage={onJumpToPdfPage}
            />
          ) : item.format === 'epub' && epubToc ? (
            <div className="vw-toc-tree" role="tree" aria-label="文書アウトライン">
              {renderEpubTocNodes(epubToc, 'epub-toc')}
            </div>
          ) : item.format === 'epub' ? (
            // Parse in flight or degraded book — the tree appears when ready and the
            // markdown outline never masquerades as the EPUB navigation.
            <div className="vw-toc-tree" role="tree" aria-label="文書アウトライン" />
          ) : (
            <div className="vw-toc-tree" role="tree" aria-label="文書アウトライン">
              {renderOutlineNodes(outlineTree)}
            </div>
          )}
        </div>
      )}

      {/* Links & Backlinks Tab (REQ-INSP-05): always show 0 counts, zero `なし` placeholders */}
      {tab === 'links' && (
        <div className="vw-scroll vw-insp-info">
          {isPortable && (
            <PortableNote label="Portable mode のリンク変更について">
              Portable mode のリンク変更はセッション限定で、差分パッチには含まれません。
            </PortableNote>
          )}
          <section className="vw-links-sec" aria-label="リンク">
            <div className="vw-links-head-row">
              <span className="vw-links-head">リンク {links.outgoing.length}</span>
              <button
                type="button"
                className="vw-ib"
                aria-label="リンクを追加"
                aria-expanded={linkPickerOpen}
                onClick={() => setLinkPickerOpen((v) => !v)}
              >
                <PlusIcon size={12} />
              </button>
            </div>

            {linkPickerOpen && (
              <div className="vw-inline-combo">
                <input
                  ref={linkInputRef}
                  type="text"
                  className="vw-inline-input"
                  aria-label="リンク先を検索"
                  placeholder="記事タイトル・ホストで検索…"
                  value={linkQuery}
                  onChange={(e) => setLinkQuery(e.target.value)}
                  onCompositionStart={() => setLinkComposing(true)}
                  onCompositionEnd={() => setLinkComposing(false)}
                  onBlur={() => setLinkComposing(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || linkComposing) return;
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setLinkPickerOpen(false);
                      setLinkQuery('');
                    } else if (e.key === 'Enter' && linkCandidates[0]) {
                      e.preventDefault();
                      commitLink(linkCandidates[0].id);
                    }
                  }}
                />
                {linkCandidates.length > 0 && (
                  <div className="vw-combo-list" role="listbox" aria-label="リンク先候補">
                    {linkCandidates.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="vw-combo-item"
                        onClick={() => commitLink(entry.id)}
                      >
                        <span className="vw-combo-title">{entry.title}</span>
                        {entry.host && <span className="vw-combo-sub">{entry.host}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {links.outgoing.length > 0 && (
              <ul className="vw-links-list">
                {links.outgoing.map((ref) => (
                  <li key={ref.id} className="vw-link-row">
                    <button
                      type="button"
                      className="vw-link-nav"
                      onClick={() => onSelectItem(ref.id)}
                    >
                      <span className="vw-link-title">{ref.title}</span>
                      {ref.host && <span className="vw-link-host">{ref.host}</span>}
                    </button>
                    <button
                      type="button"
                      className="vw-link-del"
                      aria-label={`${ref.title} のリンクを解除`}
                      title="リンクを解除（Z で元に戻す）"
                      onClick={() => void onRemoveLink(item.id, ref.id)}
                    >
                      <CloseIcon size={10} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="vw-links-sec" aria-label="バックリンク">
            <div className="vw-links-head-row">
              <span className="vw-links-head">バックリンク {links.backlinks.length}</span>
            </div>
            {links.backlinks.length > 0 && (
              <ul className="vw-links-list">
                {links.backlinks.map((ref) => (
                  <li key={ref.id} className="vw-link-row">
                    <button
                      type="button"
                      className="vw-link-nav"
                      onClick={() => onSelectItem(ref.id)}
                    >
                      <span className="vw-link-title">{ref.title}</span>
                      {ref.host && <span className="vw-link-host">{ref.host}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}
