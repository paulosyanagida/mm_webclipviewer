import { useVirtualizer } from '@tanstack/react-virtual';
import {
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { resolveImageDisplaySrc } from '../core/security/htmlIsolation';
import {
  type BundleChild,
  type ClipFormat,
  type ClipItem,
  type CollectionNode,
  type IndexRebuildStatus,
  type ListEntry,
  type ListViewMode,
  MARKER_COLORS,
  type MarkerColor,
  type NavFilter,
  type ParsedSearchQuery,
  type ProvisionalReason,
  type QueryCompleteness,
  type RuntimeCapabilities,
  type SortOption,
} from '../core/types/clip';
import { ActionSheet, type ActionSheetItem } from './ActionSheet';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookFormatIcon,
  CheckIcon,
  CloseIcon,
  FileFormatIcon,
  FilterIcon,
  FolderIcon,
  GridIcon,
  ImageFormatIcon,
  LayersIcon,
  LinkIcon,
  ListIcon,
  NoteIcon,
  PaletteIcon,
  PdfFormatIcon,
  QuoteIcon,
  RestoreIcon,
  SearchIcon,
  SortIcon,
  StarIcon,
  TagIcon,
  TrashIcon,
  VideoFormatIcon,
} from './icons';
import { COLOR_LABELS } from './LeftNav';
import { PortableNote } from './PortableNote';

/** UI-2A: per-format monoline glyphs for the inline-SVG thumbnail fallback
 *  (mm_2.0_ui b1b86733 `FMT` icon mapping). */
const FORMAT_GLYPHS = {
  html: FileFormatIcon,
  pdf: PdfFormatIcon,
  image: ImageFormatIcon,
  video: VideoFormatIcon,
  epub: BookFormatIcon,
  bundle: LayersIcon,
} as const;

export const FORMAT_LABELS: Readonly<Record<ClipFormat, string>> = {
  html: 'HTML',
  pdf: 'PDF',
  image: '画像',
  video: '動画',
  epub: 'EPUB',
  bundle: 'バンドル',
};

const ALL_FORMATS: readonly ClipFormat[] = ['html', 'pdf', 'image', 'video', 'epub', 'bundle'];

const SORT_OPTIONS: readonly (readonly [SortOption, string])[] = [
  ['saved-desc', '保存日（新しい順）'],
  ['saved-asc', '保存日（古い順）'],
  ['title-asc', 'タイトル A→Z'],
  ['title-desc', 'タイトル Z→A'],
];

const PROVISIONAL_REASON_LABELS: Readonly<Record<ProvisionalReason, string>> = {
  'index-rebuilding': '検索索引を再構築しているため暫定結果を表示しています',
  'body-index-pending': '本文索引を構築中のため暫定結果を表示しています',
  'index-degraded': '一部の索引が未反映のため暫定結果を表示しています',
};

type OpenMenu = 'sort' | 'format' | 'tag' | 'color' | null;
type BulkMenu = 'tag' | 'move' | null;

type ListRowNode =
  | { readonly kind: 'item'; readonly itemIndex: number; readonly entry: ListEntry }
  | { readonly kind: 'placeholder'; readonly itemIndex: number }
  | { readonly kind: 'bundle_note'; readonly parent: ClipItem }
  | {
      readonly kind: 'bundle_child';
      readonly parent: ClipItem;
      readonly child: BundleChild;
      readonly index: number;
      readonly total: number;
    };

interface ExpandedBundleSlot {
  readonly itemIndex: number;
  readonly parent: ClipItem;
  readonly children: readonly BundleChild[];
}

interface FlatCollection {
  readonly id: string;
  readonly name: string;
  readonly depth: number;
}

function flattenCollections(
  nodes: readonly CollectionNode[],
  depth = 0,
): readonly FlatCollection[] {
  const out: FlatCollection[] = [];
  for (const node of nodes) {
    out.push({ id: node.id, name: node.name, depth });
    if (node.children.length > 0) {
      out.push(...flattenCollections(node.children, depth + 1));
    }
  }
  return out;
}

export interface ListPaneProps {
  readonly nav: NavFilter;
  readonly totalActiveCount: number;
  readonly totalCount: number;
  readonly completeness?: QueryCompleteness;
  readonly provisionalReason?: ProvisionalReason | null;
  readonly indexRebuildStatus?: IndexRebuildStatus | null;
  readonly onRetryIndexRebuild?: () => void;
  readonly entries: readonly ListEntry[];
  readonly entriesByIndex: ReadonlyMap<number, ListEntry>;
  readonly revealRow: { readonly index: number } | null;
  readonly collections: readonly CollectionNode[];
  readonly selectedId: string | null;
  readonly expandedBundleIds: readonly string[];
  readonly bundleChildrenById: Readonly<Record<string, readonly BundleChild[]>>;
  readonly activeBundleChildId: string | null;
  readonly checkedIds: readonly string[];
  readonly selectionBusy: boolean;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly searchInput: string;
  readonly parsedSearch: ParsedSearchQuery;
  readonly sort: SortOption;
  readonly viewMode: ListViewMode;
  readonly filterFormats: readonly ClipFormat[];
  readonly filterTags: readonly string[];
  readonly filterColors: readonly MarkerColor[];
  readonly knownTags: readonly string[];
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSearchInput: (value: string, isComposing: boolean) => void;
  readonly onCommitSearch: (value: string) => void;
  readonly onRemoveSearchChip: (chipToken: string) => void;
  readonly onClearSearch: () => void;
  readonly onClearAllFilters: () => void;
  readonly onSetSort: (sort: SortOption) => void;
  readonly onSetViewMode: (mode: ListViewMode) => void;
  readonly onToggleFormat: (fmt: ClipFormat) => void;
  readonly onClearFormats: () => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags: () => void;
  readonly onToggleColor: (color: MarkerColor) => void;
  readonly onClearColors: () => void;
  /** Single-item quick actions for the touch long-press ActionSheet (REQ-LIST-06). */
  readonly onToggleReadItem: (id: string) => void;
  readonly onToggleFavItem: (id: string) => void;
  readonly onCopyItemUrl: (url: string) => void;
  readonly onSelectItem: (id: string) => void;
  readonly onSelectRelative: (delta: -1 | 1) => void;
  readonly onEnsureRange: (startIndex: number, endIndex: number) => void;
  readonly onToggleBundleExpand: (bundleId: string) => void;
  readonly onSetBundleExpanded: (bundleId: string, open: boolean) => void;
  readonly onSelectBundleChild: (bundleId: string, childId: string) => void;
  readonly onReorderBundleChildren: (bundleId: string, nextChildIds: readonly string[]) => void;
  readonly onToggleCheckItem: (id: string, opts?: { shift?: boolean }) => void;
  readonly onSelectAllChecked: () => void;
  readonly onClearChecked: () => void;
  readonly onBulkCreateBundle: () => void;
  readonly onBulkAddTag: (tag: string) => Promise<boolean>;
  readonly onBulkMoveCollection: (collectionNameOrId: string) => void;
  readonly onBulkToggleRead: () => void;
  readonly onTrashItems: (ids: readonly string[]) => void;
  readonly onRestoreItems: (ids: readonly string[]) => void;
  readonly onRequestPurgeItems: (ids: readonly string[]) => void;
  readonly onRetry: () => void;
  readonly capabilities?: RuntimeCapabilities | null;
}

/**
 * Virtualized List / Card Pane (REQ-LIST-01..06, DS-10, DS-12, TD-07):
 * - IME-protected search bar + removable operator chips & unknown warnings.
 * - 3MEMO monochrome icon toolbar in exact order: [sort][filter 形式][tag タグ][palette 色] + [list/card].
 * - 2-tier `.vw-bulk-header` when >=1 item is checked (REQ-LIST-05).
 * - Normalized bundle expand/collapse with pure 44px child rows & same-parent D&D reorder (REQ-LIST-04).
 * - `@tanstack/react-virtual` driven by `totalCount` + sparse page cache handles 30,000 items
 *   with <100 mounted DOM nodes and zero full-list IPC transfer.
 */
export function ListPane({
  nav,
  totalActiveCount,
  totalCount,
  completeness = 'final',
  provisionalReason = null,
  indexRebuildStatus = null,
  onRetryIndexRebuild,
  entries,
  entriesByIndex,
  revealRow,
  collections,
  selectedId,
  expandedBundleIds,
  bundleChildrenById,
  activeBundleChildId,
  checkedIds,
  selectionBusy,
  isLoading,
  errorMessage,
  searchInput,
  parsedSearch,
  sort,
  viewMode,
  filterFormats,
  filterTags,
  filterColors,
  knownTags,
  searchInputRef,
  onSearchInput,
  onCommitSearch,
  onRemoveSearchChip,
  onClearSearch,
  onClearAllFilters,
  onSetSort,
  onSetViewMode,
  onToggleFormat,
  onClearFormats,
  onToggleTag,
  onClearTags,
  onToggleColor,
  onClearColors,
  onToggleReadItem,
  onToggleFavItem,
  onCopyItemUrl,
  onSelectItem,
  onSelectRelative,
  onEnsureRange,
  onToggleBundleExpand,
  onSetBundleExpanded,
  onSelectBundleChild,
  onReorderBundleChildren,
  onToggleCheckItem,
  onSelectAllChecked,
  onClearChecked,
  onBulkCreateBundle,
  onBulkAddTag,
  onBulkMoveCollection,
  onBulkToggleRead,
  onTrashItems,
  onRestoreItems,
  onRequestPurgeItems,
  onRetry,
  capabilities = null,
}: ListPaneProps) {
  const isPortable = capabilities?.runtime === 'singlehtml-memory';
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [bulkMenu, setBulkMenu] = useState<BulkMenu>(null);
  const [newTagInput, setNewTagInput] = useState('');
  const [dragOverChildId, setDragOverChildId] = useState<string | null>(null);
  const draggingChildRef = useRef<{ bundleId: string; childId: string } | null>(null);
  const shiftCheckRef = useRef(false);
  const isComposingRef = useRef(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const bulkBarRef = useRef<HTMLElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu && !bulkMenu) return;
    const onDocPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (openMenu && toolbarRef.current && !toolbarRef.current.contains(target)) {
        setOpenMenu(null);
      }
      if (bulkMenu && bulkBarRef.current && !bulkBarRef.current.contains(target)) {
        setBulkMenu(null);
      }
    };
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
        setBulkMenu(null);
      }
    };
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [bulkMenu, openMenu]);

  const parsedChips = useMemo(
    () => [
      ...parsedSearch.types.map((t) => `type:${t}`),
      ...parsedSearch.cols.map((c) => `col:${c}`),
      ...parsedSearch.tags.map((t) => `tag:${t}`),
      ...parsedSearch.flags.map((fl) => `is:${fl}`),
      ...(parsedSearch.savedDays !== null ? [`saved:${parsedSearch.savedDays}d`] : []),
    ],
    [parsedSearch],
  );

  const flatCollections = useMemo(() => flattenCollections(collections), [collections]);

  // UI-2A: the count row leads with the current navigation scope name
  // (mm_2.0_ui b1b86733 `navLabel` resolution order).
  const navLabel = useMemo(() => {
    if (nav === 'all') return 'すべて';
    if (nav === 'unread') return '未読';
    if (nav === 'fav') return 'お気に入り';
    if (nav === 'noted') return 'メモ付き';
    if (nav === 'trash') return 'ゴミ箱';
    if (nav.startsWith('col-')) {
      return flatCollections.find((c) => c.id === nav.slice(4))?.name ?? 'コレクション';
    }
    if (nav.startsWith('tag-')) return `#${nav.slice(4)}`;
    if (nav.startsWith('color-')) {
      return COLOR_LABELS[nav.slice(6) as MarkerColor] ?? '色';
    }
    return 'すべて';
  }, [nav, flatCollections]);

  const expandedSet = useMemo(() => new Set(expandedBundleIds), [expandedBundleIds]);
  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds]);

  const expandedBundles = useMemo<readonly ExpandedBundleSlot[]>(() => {
    if (expandedSet.size === 0 || viewMode === 'card') return [];
    const slots: ExpandedBundleSlot[] = [];
    for (const [itemIndex, entry] of entriesByIndex) {
      if (entry.item.format === 'bundle' && expandedSet.has(entry.item.id)) {
        const children = bundleChildrenById[entry.item.id] ?? [];
        if (children.length > 0) {
          slots.push({ itemIndex, parent: entry.item, children });
        }
      }
    }
    slots.sort((a, b) => a.itemIndex - b.itemIndex);
    return slots;
  }, [bundleChildrenById, entriesByIndex, expandedSet, viewMode]);

  // ADR-12: in Portable mode each expanded bundle contributes one extra row — the
  // pre-operation reorder warning — rendered before the first child row.
  const slotRowCount = useCallback(
    (slot: ExpandedBundleSlot) => slot.children.length + (isPortable ? 1 : 0),
    [isPortable],
  );

  const extraBundleRows = useMemo(
    () => expandedBundles.reduce((sum, slot) => sum + slotRowCount(slot), 0),
    [expandedBundles, slotRowCount],
  );

  const resolveListRow = useCallback(
    (virtualIndex: number): ListRowNode => {
      let cursor = virtualIndex;
      for (const slot of expandedBundles) {
        if (cursor <= slot.itemIndex) {
          break;
        }
        const rowCount = slotRowCount(slot);
        if (cursor <= slot.itemIndex + rowCount) {
          const slotPos = cursor - slot.itemIndex - 1;
          if (isPortable && slotPos === 0) {
            return { kind: 'bundle_note', parent: slot.parent };
          }
          const childIdx = isPortable ? slotPos - 1 : slotPos;
          const child = slot.children[childIdx];
          if (child) {
            return {
              kind: 'bundle_child',
              parent: slot.parent,
              child,
              index: childIdx,
              total: slot.children.length,
            };
          }
        }
        cursor -= rowCount;
      }
      const entry = entriesByIndex.get(cursor);
      return entry
        ? { kind: 'item', itemIndex: cursor, entry }
        : { kind: 'placeholder', itemIndex: cursor };
    },
    [entriesByIndex, expandedBundles, isPortable, slotRowCount],
  );

  const virtualIndexToItemIndex = useCallback(
    (vIdx: number): number => {
      if (totalCount <= 0) return 0;
      if (viewMode === 'card') {
        return Math.min(totalCount - 1, Math.max(0, vIdx * 2));
      }
      let cursor = vIdx;
      for (const slot of expandedBundles) {
        if (cursor <= slot.itemIndex) break;
        const rowCount = slotRowCount(slot);
        if (cursor <= slot.itemIndex + rowCount) {
          return slot.itemIndex;
        }
        cursor -= rowCount;
      }
      return Math.min(totalCount - 1, Math.max(0, cursor));
    },
    [expandedBundles, slotRowCount, totalCount, viewMode],
  );

  const hasActiveFilter =
    searchInput.trim().length > 0 ||
    filterFormats.length > 0 ||
    filterTags.length > 0 ||
    filterColors.length > 0 ||
    nav !== 'all';

  const cardCols = viewMode === 'card' ? 2 : 1;
  const virtualCount =
    viewMode === 'card' ? Math.ceil(totalCount / cardCols) : totalCount + extraBundleRows;

  const virtualizer = useVirtualizer({
    count: virtualCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: (index) => {
      if (viewMode === 'card') return 208;
      // UI-2A: two-line child rows measure ~56px; item rows stay at the REQ-LIST 76px grid.
      const kind = resolveListRow(index).kind;
      if (kind === 'bundle_child') return 56;
      if (kind === 'bundle_note') return 40;
      return 76;
    },
    measureElement: (el, _entry, instance) => {
      const h = el.getBoundingClientRect().height;
      if (h > 0) return h;
      const idxAttr = el.getAttribute('data-index');
      const idx = idxAttr !== null ? Number(idxAttr) : 0;
      return instance.options.estimateSize(Number.isFinite(idx) ? idx : 0);
    },
    overscan: 6,
    initialRect: { width: 360, height: 720 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          cb({ width: 360, height: 720 });
        } else {
          cb({ width: rect.width, height: rect.height });
        }
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(emit);
      ro.observe(el);
      return () => ro.disconnect();
    },
  });

  const virtualItems = virtualizer.getVirtualItems();

  const firstVisibleItemIdx =
    virtualItems.length > 0 && virtualItems[0]
      ? virtualIndexToItemIndex(virtualItems[0].index)
      : -1;
  const lastVisibleItemIdx = (() => {
    const lastVItem = virtualItems[virtualItems.length - 1];
    if (!lastVItem || totalCount <= 0) return -1;
    if (viewMode === 'card') {
      return Math.min(totalCount - 1, (lastVItem.index + 1) * cardCols - 1);
    }
    return virtualIndexToItemIndex(lastVItem.index);
  })();

  useEffect(() => {
    if (
      entriesByIndex.size > 0 &&
      firstVisibleItemIdx >= 0 &&
      lastVisibleItemIdx >= firstVisibleItemIdx
    ) {
      onEnsureRange(firstVisibleItemIdx, lastVisibleItemIdx);
    }
  }, [firstVisibleItemIdx, lastVisibleItemIdx, onEnsureRange, entriesByIndex]);

  const lastReveal = useRef<typeof revealRow>(null);
  useEffect(() => {
    if (!revealRow || lastReveal.current === revealRow) return;
    lastReveal.current = revealRow;
    const index =
      viewMode === 'card'
        ? Math.floor(revealRow.index / cardCols)
        : expandedBundles.reduce(
            (idx, slot) => (slot.itemIndex < revealRow.index ? idx + slotRowCount(slot) : idx),
            revealRow.index,
          );
    virtualizer.scrollToIndex(index, { align: 'auto' });
  }, [revealRow, viewMode, cardCols, expandedBundles, slotRowCount, virtualizer]);

  const eligibleForBundleCount = useMemo(
    () =>
      checkedSet.size -
      entries.filter((e) => checkedSet.has(e.item.id) && e.item.format === 'bundle').length,
    [checkedSet, entries],
  );

  const onListboxKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      onSelectRelative(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      onSelectRelative(-1);
    } else if (e.key === 'ArrowRight' && selectedId) {
      const current = entries.find((entry) => entry.item.id === selectedId);
      if (current?.item.format === 'bundle') {
        e.preventDefault();
        onSetBundleExpanded(current.item.id, true);
      }
    } else if (e.key === 'ArrowLeft' && selectedId) {
      const current = entries.find((entry) => entry.item.id === selectedId);
      if (current?.item.format === 'bundle' && expandedSet.has(current.item.id)) {
        e.preventDefault();
        onSetBundleExpanded(current.item.id, false);
      }
    }
  };

  // Latest-entries ref: gesture listeners bind once and must never read stale rows.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  // ── REQ-LIST-06: touch row gestures — long-press 500ms ActionSheet, horizontal
  // swipe right > 64px toggles read state, left < -64px toggles favorite. Vertical-
  // dominant motion is scroll and never fires (|dy| >= 36 cancels), matching the
  // mm_2.0_ui reference. Abolished Later/Archive actions are intentionally absent.
  const [rowActionItem, setRowActionItem] = useState<ClipItem | null>(null);
  const lpTimerRef = useRef<number | null>(null);
  const gestureRowRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const suppressRowClickUntilRef = useRef(0);

  useEffect(() => {
    const viewport = scrollParentRef.current;
    if (!viewport) return;

    const cancelLongPressTimer = () => {
      if (lpTimerRef.current !== null) {
        window.clearTimeout(lpTimerRef.current);
        lpTimerRef.current = null;
      }
    };

    const resolveRow = (target: EventTarget | null): { id: string } | null => {
      if (!(target instanceof HTMLElement)) return null;
      const row = target.closest<HTMLElement>('.vw-row[data-item-id]');
      if (!row || !viewport.contains(row)) return null;
      // In-row interactive children (checkbox, bundle expand, child reorder buttons)
      // own their gestures — a row swipe or long-press must never start on them,
      // or the trailing click of the gesture would also flip the control
      // (Codex 5120985970). `.vw-row-main` is the row body itself and stays eligible.
      const control = target.closest('input, button');
      if (control && !control.classList.contains('vw-row-main')) return null;
      const id = row.dataset.itemId;
      return id ? { id } : null;
    };

    const cancelGesture = () => {
      cancelLongPressTimer();
      gestureRowRef.current = null;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      // A second finger cancels the in-progress gesture outright — multi-touch
      // row gestures are never meaningful.
      if (gestureRowRef.current) {
        cancelGesture();
        return;
      }
      const row = resolveRow(e.target);
      if (!row) return;
      gestureRowRef.current = {
        id: row.id,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
      };
      cancelLongPressTimer();
      lpTimerRef.current = window.setTimeout(() => {
        lpTimerRef.current = null;
        const itemId = gestureRowRef.current?.id;
        gestureRowRef.current = null;
        if (!itemId) return;
        const entry = entriesRef.current.find((en) => en.item.id === itemId);
        if (!entry) return;
        // The long-press consumed this touch — the trailing click must not select.
        suppressRowClickUntilRef.current = Date.now() + 500;
        setRowActionItem(entry.item);
      }, 500);
    };

    const onPointerMove = (e: PointerEvent) => {
      const gesture = gestureRowRef.current;
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      if (Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) > 10) {
        cancelLongPressTimer();
      }
    };

    // pointerup/cancel are captured on WINDOW: a finger released beyond the screen
    // edge (or outside the list viewport) never leaves a half-armed gesture behind.
    const onPointerUp = (e: PointerEvent) => {
      cancelLongPressTimer();
      const gesture = gestureRowRef.current;
      gestureRowRef.current = null;
      if (!gesture || e.pointerType !== 'touch' || e.pointerId !== gesture.pointerId) return;
      const dx = e.clientX - gesture.startX;
      const dy = e.clientY - gesture.startY;
      // Vertical-dominant motion is list scrolling — never a swipe action.
      if (Math.abs(dx) > 64 && Math.abs(dy) < 36) {
        const entry = entriesRef.current.find((en) => en.item.id === gesture.id);
        if (!entry) return;
        suppressRowClickUntilRef.current = Date.now() + 500;
        if (dx > 0) onToggleReadItem(gesture.id);
        else onToggleFavItem(gesture.id);
      }
    };

    const onPointerCancel = () => {
      cancelLongPressTimer();
      gestureRowRef.current = null;
    };

    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      cancelLongPressTimer();
    };
  }, [onToggleReadItem, onToggleFavItem]);

  const handleRowPrimaryClick = (e: ReactMouseEvent<HTMLButtonElement>, itemId: string) => {
    // A long-press or completed swipe consumed this touch sequence — the trailing
    // click must not also open the article.
    if (Date.now() < suppressRowClickUntilRef.current) {
      e.preventDefault();
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      onToggleCheckItem(itemId);
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      onToggleCheckItem(itemId, { shift: true });
      return;
    }
    onSelectItem(itemId);
  };

  const buildRowActionItems = (item: ClipItem): ActionSheetItem[] => {
    const rows: ActionSheetItem[] = [
      {
        id: 'read',
        label: item.unread ? '既読にする' : '未読に戻す',
        icon: <CheckIcon size={15} />,
        onSelect: () => onToggleReadItem(item.id),
      },
      {
        id: 'fav',
        label: item.fav ? 'お気に入りを解除' : 'お気に入りに追加',
        icon: <StarIcon size={15} filled={item.fav} />,
        onSelect: () => onToggleFavItem(item.id),
      },
      {
        id: 'copy-url',
        label: 'URL をコピー',
        icon: <LinkIcon size={15} />,
        onSelect: () => onCopyItemUrl(item.url),
      },
    ];
    if (item.trashedAt) {
      rows.push({
        id: 'restore',
        label: 'ゴミ箱から復元',
        icon: <RestoreIcon size={15} />,
        onSelect: () => onRestoreItems([item.id]),
      });
    } else {
      rows.push({
        id: 'trash',
        label: 'ゴミ箱へ移動',
        icon: <TrashIcon size={15} />,
        danger: true,
        onSelect: () => onTrashItems([item.id]),
      });
    }
    return rows;
  };

  const moveChildByDelta = (bundleId: string, childId: string, delta: -1 | 1) => {
    const children = bundleChildrenById[bundleId] ?? [];
    const idx = children.findIndex((c) => c.id === childId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= children.length) return;
    const ids = children.map((c) => c.id);
    const [moved] = ids.splice(idx, 1);
    if (!moved) return;
    ids.splice(targetIdx, 0, moved);
    onReorderBundleChildren(bundleId, ids);
  };

  const handleChildDragStart = (
    e: DragEvent<HTMLButtonElement>,
    bundleId: string,
    childId: string,
  ) => {
    draggingChildRef.current = { bundleId, childId };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `${bundleId}:${childId}`);
  };

  const handleChildDragOver = (
    e: DragEvent<HTMLButtonElement>,
    bundleId: string,
    targetChildId: string,
  ) => {
    const dragging = draggingChildRef.current;
    if (!dragging || dragging.bundleId !== bundleId || dragging.childId === targetChildId) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverChildId(targetChildId);
  };

  const handleChildDrop = (
    e: DragEvent<HTMLButtonElement>,
    bundleId: string,
    targetChildId: string,
  ) => {
    e.preventDefault();
    setDragOverChildId(null);
    const dragging = draggingChildRef.current;
    draggingChildRef.current = null;
    if (!dragging || dragging.bundleId !== bundleId || dragging.childId === targetChildId) {
      return;
    }
    const children = bundleChildrenById[bundleId] ?? [];
    const ids = children.map((c) => c.id);
    const fromIdx = ids.indexOf(dragging.childId);
    const toIdx = ids.indexOf(targetChildId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const [moved] = ids.splice(fromIdx, 1);
    if (!moved) return;
    ids.splice(toIdx, 0, moved);
    onReorderBundleChildren(bundleId, ids);
  };

  const handleNewTagSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = newTagInput.trim().replace(/^#/, '');
    if (!cleaned) return;
    // REQ-KBD-03: keep the typed tag and the form open when the save fails.
    void Promise.resolve(onBulkAddTag(cleaned))
      .then((saved) => {
        if (saved) {
          setNewTagInput('');
          setBulkMenu(null);
        }
      })
      .catch(() => {
        // Guarded actions never reject — keep the draft without an unhandled rejection.
      });
  };

  /** UI-2A: 44×32 thumbnail — safe cover image when resolvable, otherwise the
   *  per-format inline-SVG glyph fallback (zero external assets, semantic tokens). */
  const renderThumb = (it: ClipItem) => {
    const src = resolveImageDisplaySrc(it, capabilities?.runtime);
    const Glyph = FORMAT_GLYPHS[it.format];
    return (
      <span className="vw-thumb" title={FORMAT_LABELS[it.format]}>
        {src ? (
          <img className="vw-thumb-img" src={src} alt="" loading="lazy" />
        ) : (
          <span className="vw-thumb-glyph" aria-hidden="true">
            <Glyph size={16} />
          </span>
        )}
      </span>
    );
  };

  const renderRowCheck = (it: ClipItem) => {
    const isChecked = checkedSet.has(it.id);
    return (
      <input
        type="checkbox"
        checked={isChecked}
        aria-label={`${it.title} を選択`}
        className={`vw-row-check${isChecked ? ' is-checked' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          shiftCheckRef.current = e.shiftKey;
        }}
        onChange={() => {
          onToggleCheckItem(it.id, { shift: shiftCheckRef.current });
          shiftCheckRef.current = false;
        }}
      />
    );
  };

  const renderEntryCard = (entry: ListEntry) => {
    const it = entry.item;
    const selected = selectedId === it.id;
    const isChecked = checkedSet.has(it.id);
    const isBundle = it.format === 'bundle';
    const isExpanded = isBundle && expandedSet.has(it.id);
    const childCount = isBundle ? (bundleChildrenById[it.id]?.length ?? it.pages ?? 0) : 0;
    const auxMeta = isBundle
      ? childCount > 0
        ? `${childCount} ページ`
        : 'バンドル'
      : it.pages
        ? `${it.pages}p`
        : (it.duration ?? '');

    const subLine = (
      <div className="vw-row-sub">
        <span className="vw-fmt-badge">
          <span className="vw-control-label">{FORMAT_LABELS[it.format]}</span>
        </span>
        {it.host && (
          <>
            <span className="vw-row-host">{it.host}</span>
            <span aria-hidden="true">·</span>
          </>
        )}
        <span>{it.saved.slice(5).replace('-', '/')}</span>
        {auxMeta && viewMode !== 'card' && (
          <>
            <span aria-hidden="true">·</span>
            <span>{auxMeta}</span>
          </>
        )}
        <span className="vw-row-flags">
          {entry.quoteCount > 0 && (
            <span className="vw-q-count" title={`引用 ${entry.quoteCount}`}>
              <QuoteIcon size={12} />
              {entry.quoteCount}
            </span>
          )}
          {entry.hasNote && (
            <span role="img" title="メモあり" aria-label="メモあり">
              <NoteIcon size={12} />
            </span>
          )}
          {it.fav && (
            <span role="img" title="お気に入り" aria-label="お気に入り">
              <StarIcon size={12} filled />
            </span>
          )}
        </span>
      </div>
    );

    if (viewMode === 'card') {
      // UI-2A card: 16:10 cover with inline-SVG fallback, corner checkbox (4px/4px),
      // bottom-right page/duration pill — zero overlap via measureElement-driven rows.
      const src = resolveImageDisplaySrc(it, capabilities?.runtime);
      const Glyph = FORMAT_GLYPHS[it.format];
      const pill = isBundle
        ? childCount > 0
          ? `${childCount} ページ`
          : null
        : it.pages
          ? `${it.pages}p`
          : (it.duration ?? null);
      return (
        <div
          key={it.id}
          data-item-id={it.id}
          className={`vw-row is-card${selected ? ' is-selected' : ''}${it.unread ? '' : ' is-read'}${isChecked ? ' is-checked' : ''}`}
        >
          <button
            type="button"
            role="option"
            aria-selected={selected}
            className="vw-row-main"
            onClick={(e) => handleRowPrimaryClick(e, it.id)}
          >
            <div className="vw-card-thumb">
              {src ? (
                <img className="vw-thumb-img" src={src} alt="" loading="lazy" />
              ) : (
                <span className="vw-card-thumb-glyph" aria-hidden="true">
                  <Glyph size={28} />
                </span>
              )}
              {pill && <span className="vw-card-pill">{pill}</span>}
            </div>
            <div className="vw-row-body">
              <div className="vw-row-title">{it.title}</div>
              {subLine}
              {entry.matchReason && (
                <div className="vw-row-match">
                  {entry.matchReason}一致: {entry.matchSnippet}
                </div>
              )}
            </div>
          </button>
          {renderRowCheck(it)}
        </div>
      );
    }

    // UI-2A list row: 2-col grid (44px tile + fluid body) — the title left edge never
    // moves, because the corner checkbox overlays the thumbnail instead of shifting layout.
    return (
      <div
        key={it.id}
        data-item-id={it.id}
        className={`vw-row${selected ? ' is-selected' : ''}${it.unread ? '' : ' is-read'}${isChecked ? ' is-checked' : ''}`}
      >
        <div className="vw-row-tile">
          {isBundle ? (
            <button
              type="button"
              className="vw-thumb-bundle-btn"
              aria-expanded={isExpanded}
              aria-label={isExpanded ? `${it.title} を折りたたむ` : `${it.title} を展開`}
              title={isExpanded ? '子ページを折りたたむ (←)' : '子ページを展開 (→)'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleBundleExpand(it.id);
              }}
            >
              {renderThumb(it)}
            </button>
          ) : (
            <button
              type="button"
              tabIndex={-1}
              className="vw-thumb-open"
              aria-label={`${it.title} を開く`}
              onClick={(e) => handleRowPrimaryClick(e, it.id)}
            >
              {renderThumb(it)}
            </button>
          )}
          {renderRowCheck(it)}
        </div>
        <button
          type="button"
          role="option"
          aria-selected={selected}
          className="vw-row-main"
          onClick={(e) => handleRowPrimaryClick(e, it.id)}
        >
          <div className="vw-row-body">
            <div className="vw-row-title">{it.title}</div>
            {subLine}
            {entry.matchReason && (
              <div className="vw-row-match">
                {entry.matchReason}一致: {entry.matchSnippet}
              </div>
            )}
          </div>
        </button>
      </div>
    );
  };

  const renderBundleChildRow = (
    parent: ClipItem,
    child: BundleChild,
    index: number,
    total: number,
  ) => {
    const isSelected = selectedId === parent.id && activeBundleChildId === child.id;
    const isDragOver = dragOverChildId === child.id;
    // UI-2A: two-line child rows — title (1-line ellipsis) over host/date/page/fav meta.
    // No number badge, no dummy checkbox (bulk operations are top-level-ClipItem only);
    // reorder buttons reveal on hover/focus/coarse-pointer, drag & drop stays available.
    return (
      <div
        key={child.id}
        data-bundle-child-id={child.id}
        className={`vw-child-row${isSelected ? ' is-selected' : ''}${isDragOver ? ' is-drag-over' : ''}`}
      >
        <button
          type="button"
          role="option"
          aria-selected={isSelected}
          draggable
          className="vw-child-main"
          onClick={() => onSelectBundleChild(parent.id, child.id)}
          onDragStart={(e) => handleChildDragStart(e, parent.id, child.id)}
          onDragOver={(e) => handleChildDragOver(e, parent.id, child.id)}
          onDragLeave={() => {
            if (dragOverChildId === child.id) setDragOverChildId(null);
          }}
          onDrop={(e) => handleChildDrop(e, parent.id, child.id)}
          onDragEnd={() => {
            draggingChildRef.current = null;
            setDragOverChildId(null);
          }}
        >
          <span className="vw-child-lines">
            <span className="vw-child-title">{child.title}</span>
            <span className="vw-child-sub">
              {child.host && (
                <>
                  <span className="vw-child-host">{child.host}</span>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span>{child.saved.slice(5).replace('-', '/')}</span>
              <span aria-hidden="true">·</span>
              <span className="vw-child-page">
                {index + 1}/{total}
              </span>
              {child.fav && (
                <span
                  className="vw-child-fav"
                  role="img"
                  title="お気に入り"
                  aria-label="お気に入り"
                >
                  <StarIcon size={12} filled />
                </span>
              )}
            </span>
          </span>
        </button>
        <div className="vw-child-reorder">
          <button
            type="button"
            className="vw-ib vw-child-move-btn"
            disabled={index === 0}
            aria-label={`${child.title} を上へ移動`}
            title="上へ移動"
            onClick={(e) => {
              e.stopPropagation();
              moveChildByDelta(parent.id, child.id, -1);
            }}
          >
            <ArrowUpIcon size={11} />
          </button>
          <button
            type="button"
            className="vw-ib vw-child-move-btn"
            disabled={index >= total - 1}
            aria-label={`${child.title} を下へ移動`}
            title="下へ移動"
            onClick={(e) => {
              e.stopPropagation();
              moveChildByDelta(parent.id, child.id, 1);
            }}
          >
            <ArrowDownIcon size={11} />
          </button>
        </div>
      </div>
    );
  };

  const allChecked = totalCount > 0 && checkedIds.length === totalCount;

  return (
    <section
      className={`vw-pane vw-list-pane${checkedIds.length > 0 ? ' has-checks' : ''}`}
      aria-label="アイテム一覧"
    >
      <div className="vw-list-tools">
        <label
          className="vw-search-field"
          title="検索構文: type:pdf is:unread saved:7d col:開発 tag:rust"
        >
          <SearchIcon size={13} />
          <input
            ref={searchInputRef}
            className="vw-search-input"
            type="search"
            value={searchInput}
            placeholder="検索…"
            aria-label="検索"
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              onCommitSearch(e.currentTarget.value);
            }}
            onChange={(e) => {
              const composing =
                isComposingRef.current || Boolean((e.nativeEvent as InputEvent).isComposing);
              onSearchInput(e.target.value, composing);
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="vw-search-clear"
              aria-label="検索をクリア"
              onClick={onClearSearch}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </label>

        {(parsedChips.length > 0 || parsedSearch.unknown.length > 0) && (
          <div className="vw-chips">
            {parsedChips.map((tok) => (
              <span key={tok} className="vw-chip">
                <span className="vw-control-label">{tok}</span>
                <button
                  type="button"
                  className="vw-chip-x"
                  aria-label={`${tok} を解除`}
                  onClick={() => onRemoveSearchChip(tok)}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
            {parsedSearch.unknown.map((u) => (
              <span key={u} className="vw-chip is-warn" role="alert">
                <span className="vw-control-label">未対応: {u}</span>
                <button
                  type="button"
                  className="vw-chip-x"
                  aria-label={`${u} を解除`}
                  onClick={() => onRemoveSearchChip(u)}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div
          className="vw-tool-row"
          ref={toolbarRef}
          role="toolbar"
          aria-label="並び替えと絞り込み"
        >
          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'sort'}
              aria-pressed={sort !== 'saved-desc'}
              aria-label="並び替え"
              title="並び替え"
              onClick={() => setOpenMenu((m) => (m === 'sort' ? null : 'sort'))}
            >
              <SortIcon size={13} />
            </button>
            {openMenu === 'sort' && (
              <div className="vw-menu" role="menu" aria-label="並び替え">
                {SORT_OPTIONS.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={sort === id}
                    className="vw-menu-row"
                    onClick={() => {
                      onSetSort(id);
                      setOpenMenu(null);
                    }}
                  >
                    <span className="vw-menu-check">{sort === id && <CheckIcon size={11} />}</span>
                    <span className="vw-control-label">{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'format'}
              aria-pressed={filterFormats.length > 0}
              aria-label="形式で絞り込み"
              title="形式で絞り込み"
              onClick={() => setOpenMenu((m) => (m === 'format' ? null : 'format'))}
            >
              <FilterIcon size={13} />
            </button>
            {openMenu === 'format' && (
              <div className="vw-menu" role="menu" aria-label="形式フィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterFormats.length === 0}
                  className="vw-menu-row"
                  onClick={onClearFormats}
                >
                  <span className={`vw-cb${filterFormats.length === 0 ? ' is-checked' : ''}`}>
                    {filterFormats.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span className="vw-control-label">すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {ALL_FORMATS.map((fmt) => {
                  const checked = filterFormats.includes(fmt);
                  return (
                    <button
                      key={fmt}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleFormat(fmt)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span className="vw-control-label">{FORMAT_LABELS[fmt]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'tag'}
              aria-pressed={filterTags.length > 0}
              aria-label="タグで絞り込み"
              title="タグで絞り込み"
              onClick={() => setOpenMenu((m) => (m === 'tag' ? null : 'tag'))}
            >
              <TagIcon size={13} />
            </button>
            {openMenu === 'tag' && (
              <div className="vw-menu" role="menu" aria-label="タグフィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterTags.length === 0}
                  className="vw-menu-row"
                  onClick={onClearTags}
                >
                  <span className={`vw-cb${filterTags.length === 0 ? ' is-checked' : ''}`}>
                    {filterTags.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span className="vw-control-label">すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {knownTags.map((tag) => {
                  const checked = filterTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleTag(tag)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span className="vw-control-label">#{tag}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'color'}
              aria-pressed={filterColors.length > 0}
              aria-label="色で絞り込み"
              title="色で絞り込み（12色）"
              onClick={() => setOpenMenu((m) => (m === 'color' ? null : 'color'))}
            >
              <PaletteIcon size={13} />
            </button>
            {openMenu === 'color' && (
              <div className="vw-menu" role="menu" aria-label="色フィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterColors.length === 0}
                  className="vw-menu-row"
                  onClick={onClearColors}
                >
                  <span className={`vw-cb${filterColors.length === 0 ? ' is-checked' : ''}`}>
                    {filterColors.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span className="vw-control-label">すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {MARKER_COLORS.map((color) => {
                  const checked = filterColors.includes(color);
                  return (
                    <button
                      key={color}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleColor(color)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
                      <span className="vw-control-label">{COLOR_LABELS[color]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <span className="vw-tb-spacer" aria-hidden="true" />

          <div className="vw-view-seg">
            <button
              type="button"
              aria-pressed={viewMode === 'list'}
              aria-label="リスト表示"
              title="リスト表示"
              onClick={() => onSetViewMode('list')}
            >
              <ListIcon size={13} />
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'card'}
              aria-label="カード表示"
              title="カード表示"
              onClick={() => onSetViewMode('card')}
            >
              <GridIcon size={13} />
            </button>
          </div>
        </div>
      </div>

      {/* Non-blocking Two-Phase index.db rebuild progress / failure / retry banner (Slice 2D / TD-10) */}
      {indexRebuildStatus &&
        (indexRebuildStatus.phase === 'queued' ||
          indexRebuildStatus.phase === 'phase-a-meta' ||
          indexRebuildStatus.phase === 'phase-b-body' ||
          indexRebuildStatus.phase === 'failed' ||
          indexRebuildStatus.degradedItems > 0) &&
        (() => {
          const { phase, totalItems, metaIndexed, bodyIndexed, degradedItems, error, canRetry } =
            indexRebuildStatus;
          const isActive =
            phase === 'queued' || phase === 'phase-a-meta' || phase === 'phase-b-body';
          const isFailed = phase === 'failed';
          const current = phase === 'phase-b-body' ? bodyIndexed : metaIndexed;
          const percent =
            totalItems > 0 ? Math.min(100, Math.round((current / totalItems) * 100)) : 0;
          const label =
            phase === 'queued'
              ? `検索索引の再構築を準備中…（0 / ${totalItems.toLocaleString('ja-JP')} 件）`
              : phase === 'phase-a-meta'
                ? `検索索引を再構築中（1/2 メタデータ）: ${metaIndexed.toLocaleString('ja-JP')} / ${totalItems.toLocaleString('ja-JP')} 件`
                : phase === 'phase-b-body'
                  ? `本文索引を構築中（2/2 本文・タイトル検索可）: ${bodyIndexed.toLocaleString('ja-JP')} / ${totalItems.toLocaleString('ja-JP')} 件`
                  : isFailed
                    ? '検索索引の再構築に失敗しました'
                    : `一部のファイル（${degradedItems.toLocaleString('ja-JP')} 件）を索引化できませんでした`;
          return (
            <div
              className={`vw-rebuild-banner${isFailed ? ' is-error' : !isActive ? ' is-warn' : ''}`}
              role={isFailed ? 'alert' : 'status'}
              aria-live={isFailed ? 'assertive' : 'polite'}
            >
              <div className="vw-rebuild-banner-row">
                <span className="vw-rebuild-banner-text">{label}</span>
                {!isActive && canRetry && onRetryIndexRebuild && (
                  <button
                    type="button"
                    className="vw-btn"
                    aria-label="検索索引の再構築を再試行"
                    onClick={onRetryIndexRebuild}
                  >
                    <span className="vw-control-label">再試行</span>
                  </button>
                )}
              </div>
              {isActive && (
                <div
                  className="vw-rebuild-progress-track"
                  role="progressbar"
                  aria-label="検索索引の再構築進捗"
                  aria-valuemin={0}
                  aria-valuemax={totalItems}
                  aria-valuenow={current}
                >
                  <div className="vw-rebuild-progress-fill" style={{ width: `${percent}%` }} />
                </div>
              )}
              {isFailed && error && <div className="vw-rebuild-banner-detail">{error}</div>}
            </div>
          );
        })()}

      {/* UI-2A: nav-name + monospaced count row, REPLACED by the 2-tier bulk header
          whenever at least one item is checked (never both) — REQ-LIST-05 / mm_2.0_ui b1b86733. */}
      {checkedIds.length === 0 ? (
        <div className="vw-list-meta">
          <span className="vw-list-meta-nav">{navLabel}</span>
          <span className="vw-count-group">
            <output className="vw-count" aria-label="件数">
              {totalCount}
            </output>
            {completeness === 'provisional' && (
              <span
                className="vw-provisional-badge"
                role="status"
                aria-label={
                  provisionalReason
                    ? PROVISIONAL_REASON_LABELS[provisionalReason]
                    : '暫定結果を表示しています'
                }
                title={
                  provisionalReason
                    ? PROVISIONAL_REASON_LABELS[provisionalReason]
                    : '暫定結果を表示しています'
                }
              >
                暫定
              </span>
            )}
          </span>
        </div>
      ) : (
        <section ref={bulkBarRef} className="vw-bulk-header" aria-label="一括操作">
          {capabilities?.runtime === 'singlehtml-memory' && (
            <PortableNote label="Portable mode の構造変更について">
              Portable mode
              では、バンドル作成と完全削除はセッション限定で、差分パッチには含まれません。既存アイテムのコレクション移動とゴミ箱への移動は、差分パッチに含まれます。
            </PortableNote>
          )}
          <div className="vw-bulk-top">
            <input
              type="checkbox"
              checked={allChecked}
              disabled={selectionBusy}
              aria-label="表示中をすべて選択"
              className={`vw-cb${allChecked ? ' is-checked' : ''}`}
              onChange={onSelectAllChecked}
            />
            <span className="vw-bulk-count">{checkedIds.length} 件選択</span>
            <span className="vw-spacer" />
            <button
              type="button"
              className="vw-ib"
              aria-label="選択を解除"
              title="選択を解除"
              onClick={onClearChecked}
            >
              <CloseIcon size={12} />
            </button>
          </div>

          <div
            className="vw-bulk-actions"
            role="toolbar"
            aria-label="一括操作ボタン"
            inert={selectionBusy}
            aria-busy={selectionBusy}
          >
            {nav === 'trash' ? (
              <>
                <button
                  type="button"
                  className="vw-bulk-btn"
                  onClick={() => onRestoreItems(checkedIds)}
                >
                  <RestoreIcon size={12} />
                  <span className="vw-control-label">復元</span>
                </button>
                <span className="vw-spacer" />
                <button
                  type="button"
                  className="vw-bulk-btn is-danger"
                  onClick={() => onRequestPurgeItems(checkedIds)}
                >
                  <TrashIcon size={12} />
                  <span className="vw-control-label">完全削除</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="vw-bulk-btn"
                  disabled={eligibleForBundleCount < 2}
                  title="選択した 2 件以上をバンドルに束ねる"
                  onClick={onBulkCreateBundle}
                >
                  <span className="vw-control-label">束ねる</span>
                </button>

                <div className="vw-menu-anchor">
                  <button
                    type="button"
                    className="vw-bulk-btn"
                    aria-haspopup="menu"
                    aria-expanded={bulkMenu === 'tag'}
                    onClick={() => setBulkMenu((m) => (m === 'tag' ? null : 'tag'))}
                  >
                    <span className="vw-control-label">タグ</span>
                  </button>
                  {bulkMenu === 'tag' && (
                    <div className="vw-menu vw-bulk-menu" role="menu" aria-label="一括タグ追加">
                      <form className="vw-bulk-tag-form" onSubmit={handleNewTagSubmit}>
                        <input
                          type="text"
                          className="vw-bulk-tag-input"
                          value={newTagInput}
                          placeholder="新規タグ…"
                          aria-label="追加するタグ名"
                          onChange={(e) => setNewTagInput(e.target.value)}
                        />
                        <button type="submit" className="vw-btn">
                          <span className="vw-control-label">追加</span>
                        </button>
                      </form>
                      {knownTags.length > 0 && <hr className="vw-menu-sep" />}
                      {knownTags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          role="menuitem"
                          className="vw-menu-row"
                          onClick={() => {
                            onBulkAddTag(tag);
                            setBulkMenu(null);
                          }}
                        >
                          <TagIcon size={11} />
                          <span className="vw-control-label">#{tag}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="vw-menu-anchor">
                  <button
                    type="button"
                    className="vw-bulk-btn"
                    aria-haspopup="menu"
                    aria-expanded={bulkMenu === 'move'}
                    onClick={() => setBulkMenu((m) => (m === 'move' ? null : 'move'))}
                  >
                    <span className="vw-control-label">移動</span>
                  </button>
                  {bulkMenu === 'move' && (
                    <div className="vw-menu vw-bulk-menu" role="menu" aria-label="コレクション移動">
                      {flatCollections.map((col) => (
                        <button
                          key={col.id}
                          type="button"
                          role="menuitem"
                          className="vw-menu-row"
                          style={{ paddingLeft: `${10 + col.depth * 14}px` }}
                          onClick={() => {
                            onBulkMoveCollection(col.name);
                            setBulkMenu(null);
                          }}
                        >
                          <FolderIcon size={11} />
                          <span className="vw-control-label">{col.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button type="button" className="vw-bulk-btn" onClick={onBulkToggleRead}>
                  <span className="vw-control-label">既読</span>
                </button>

                <span className="vw-spacer" />

                <button
                  type="button"
                  className="vw-ib is-danger"
                  aria-label="ゴミ箱へ移動"
                  title="ゴミ箱へ移動"
                  onClick={() => onTrashItems(checkedIds)}
                >
                  <TrashIcon size={13} />
                </button>
              </>
            )}
          </div>
        </section>
      )}

      {/* Virtualized List / Card viewport + Loading Skeleton / Error / Zero / Empty states */}
      <div
        ref={scrollParentRef}
        className="vw-scroll vw-virtual-viewport"
        role="listbox"
        aria-label="アイテム一覧"
        aria-busy={isLoading}
        tabIndex={0}
        onKeyDown={onListboxKeyDown}
      >
        {errorMessage ? (
          <div className="vw-empty" role="alert">
            <p>一覧の読み込みに失敗しました</p>
            <button type="button" className="vw-btn" onClick={onRetry}>
              <span className="vw-control-label">再試行</span>
            </button>
          </div>
        ) : isLoading ? (
          <div
            className="vw-skeleton-list"
            role="status"
            aria-live="polite"
            aria-label="読み込み中"
          >
            {['sk-1', 'sk-2', 'sk-3', 'sk-4', 'sk-5', 'sk-6'].map((id) => (
              <div key={id} className="vw-skeleton-row">
                <div className="vw-skeleton-line is-title" />
                <div className="vw-skeleton-line is-meta" />
              </div>
            ))}
          </div>
        ) : totalCount === 0 ? (
          <div className="vw-empty">
            {completeness === 'provisional' ? (
              <p>
                {provisionalReason
                  ? PROVISIONAL_REASON_LABELS[provisionalReason]
                  : '検索結果を準備中です（暫定）'}
              </p>
            ) : totalActiveCount === 0 && nav === 'all' && !hasActiveFilter ? (
              <p>保存されたクリップがありません</p>
            ) : nav === 'trash' ? (
              <p>ゴミ箱は空です</p>
            ) : (
              <>
                <p>該当なし</p>
                {hasActiveFilter && (
                  <button type="button" className="vw-btn" onClick={onClearAllFilters}>
                    <span className="vw-control-label">条件を解除</span>
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="vw-virtual-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualItems.map((vItem) => {
              if (viewMode === 'card') {
                const startIdx = vItem.index * cardCols;
                const endIdx = Math.min(totalCount, startIdx + cardCols);
                const slots: number[] = [];
                for (let idx = startIdx; idx < endIdx; idx += 1) slots.push(idx);
                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className="vw-virtual-card-row"
                    style={{ transform: `translateY(${vItem.start}px)` }}
                  >
                    {slots.map((idx) => {
                      const entry = entriesByIndex.get(idx);
                      return entry ? (
                        renderEntryCard(entry)
                      ) : (
                        <div
                          key={`placeholder-${idx}`}
                          className="vw-row vw-row-placeholder is-card"
                          aria-hidden="true"
                        >
                          <div className="vw-row-body">
                            <div className="vw-skeleton-line is-title" />
                            <div className="vw-skeleton-line is-meta" />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              }
              const rowNode = resolveListRow(vItem.index);
              return (
                <div
                  key={vItem.key}
                  data-index={vItem.index}
                  ref={virtualizer.measureElement}
                  className="vw-virtual-row"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  {rowNode.kind === 'item' ? (
                    renderEntryCard(rowNode.entry)
                  ) : rowNode.kind === 'bundle_note' ? (
                    <div className="vw-child-note-row" data-bundle-note-for={rowNode.parent.id}>
                      <PortableNote label="Portable mode の子ページ並べ替えについて">
                        Portable mode
                        の子ページ並べ替えはセッション限定で、差分パッチには含まれません。
                      </PortableNote>
                    </div>
                  ) : rowNode.kind === 'placeholder' ? (
                    <div
                      key={`placeholder-${rowNode.itemIndex}`}
                      className="vw-row vw-row-placeholder"
                      aria-hidden="true"
                    >
                      <div className="vw-row-body">
                        <div className="vw-skeleton-line is-title" />
                        <div className="vw-skeleton-line is-meta" />
                      </div>
                    </div>
                  ) : (
                    renderBundleChildRow(
                      rowNode.parent,
                      rowNode.child,
                      rowNode.index,
                      rowNode.total,
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* REQ-LIST-06: touch long-press row actions — shared ActionSheet contract. */}
      {rowActionItem && (
        <ActionSheet
          open
          title={rowActionItem.title}
          items={buildRowActionItems(rowActionItem)}
          onClose={() => setRowActionItem(null)}
        />
      )}
    </section>
  );
}
