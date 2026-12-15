import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createBackend } from '../adapters/runtime';
import type { BackendPort } from '../core/ports/backend';
import { parseSearchQuery, removeSearchOperatorToken } from '../core/query/search';
import {
  type ClipFormat,
  type CollectionNode,
  type DocViewMode,
  type InspectorTab,
  type ListEntry,
  type ListViewMode,
  type Marker,
  type MarkerColor,
  type NavCounts,
  type NavFilter,
  normalizeMarkerColor,
  type ParsedSearchQuery,
  type RuntimeCapabilities,
  type SortOption,
  type ThemeMode,
} from '../core/types/clip';
import {
  clearUndoStack,
  createUndoStack,
  popUndoEntry,
  pushUndoEntry,
  type UndoEntry,
  type UndoStackState,
} from '../core/undo/undoStack';

export type LeftStage = 2 | 1 | 0;

export interface PaneWidths {
  readonly nav: number;
  readonly list: number;
}

export const PANE_BOUNDS = {
  nav: { min: 180, max: 360, default: 224 },
  list: { min: 260, max: 520, default: 360 },
} as const;

const PANE_STORAGE_KEY = 'mm-webclipviewer:pane-widths:v1';
const LOADING_SKELETON_DELAY_MS = 400;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function loadStoredPaneWidths(): PaneWidths {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { nav: PANE_BOUNDS.nav.default, list: PANE_BOUNDS.list.default };
    }
    const raw = window.localStorage.getItem(PANE_STORAGE_KEY);
    if (!raw) return { nav: PANE_BOUNDS.nav.default, list: PANE_BOUNDS.list.default };
    const parsed = JSON.parse(raw) as Partial<PaneWidths>;
    return {
      nav:
        typeof parsed.nav === 'number'
          ? clamp(parsed.nav, PANE_BOUNDS.nav.min, PANE_BOUNDS.nav.max)
          : PANE_BOUNDS.nav.default,
      list:
        typeof parsed.list === 'number'
          ? clamp(parsed.list, PANE_BOUNDS.list.min, PANE_BOUNDS.list.max)
          : PANE_BOUNDS.list.default,
    };
  } catch {
    return { nav: PANE_BOUNDS.nav.default, list: PANE_BOUNDS.list.default };
  }
}

function saveStoredPaneWidths(widths: PaneWidths): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(widths));
    }
  } catch {
    // Safari file:// opaque origin or private browsing — safely ignore
  }
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function makeMarkerId(): string {
  const rand = Math.random().toString(36).slice(2, 7);
  return `mk-${Date.now().toString(36)}-${rand}`;
}

export interface CreateMarkerInput {
  readonly itemId: string;
  readonly quote: string;
  readonly color: MarkerColor;
  readonly note?: string;
  readonly anchor?: string;
  readonly order?: number;
  readonly manual?: boolean;
}

export interface SaveNoteOptions {
  readonly recordUndo?: boolean;
  readonly previousNote?: string;
}

export interface ViewerState {
  readonly ready: boolean;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly capabilities: RuntimeCapabilities | null;
  readonly theme: ThemeMode;
  readonly leftStage: LeftStage;
  readonly navDrawerOpen: boolean;
  readonly mobilePane: 'list' | 'doc';
  readonly paneWidths: PaneWidths;
  readonly nav: NavFilter;
  readonly searchInput: string;
  readonly committedSearch: string;
  readonly parsedSearch: ParsedSearchQuery;
  readonly sort: SortOption;
  readonly viewMode: ListViewMode;
  readonly docViewMode: DocViewMode;
  readonly inspectorTab: InspectorTab | null;
  readonly imageZoom: number;
  readonly filterFormats: readonly ClipFormat[];
  readonly filterTags: readonly string[];
  readonly filterColors: readonly MarkerColor[];
  readonly paletteOpen: boolean;
  readonly collections: readonly CollectionNode[];
  readonly knownTags: readonly string[];
  readonly navCounts: NavCounts | null;
  readonly entries: readonly ListEntry[];
  readonly selectedId: string | null;
  readonly selectedMarkers: readonly Marker[];
  readonly selectedNote: string;
  readonly selectedOriginalHtml: string | null;
  readonly focusedMarkerId: string | null;
  readonly undoCount: number;
  readonly statusAnnouncement: string;
}

export interface ViewerActions {
  readonly cycleLeftStage: () => void;
  readonly setLeftStage: (stage: LeftStage) => void;
  readonly setNavDrawerOpen: (open: boolean) => void;
  readonly toggleNavDrawer: () => void;
  readonly setMobilePane: (pane: 'list' | 'doc') => void;
  readonly setPaneWidth: (pane: 'nav' | 'list', width: number) => void;
  readonly resetPaneWidths: () => void;
  readonly toggleTheme: () => void;
  readonly setTheme: (theme: ThemeMode) => void;
  readonly setNav: (nav: NavFilter) => void;
  readonly setSearchInput: (value: string, isComposing?: boolean) => void;
  readonly commitSearch: (value: string) => void;
  readonly removeSearchChip: (chipToken: string) => void;
  readonly clearSearch: () => void;
  readonly clearAllFilters: () => void;
  readonly setSort: (sort: SortOption) => void;
  readonly setViewMode: (mode: ListViewMode) => void;
  readonly setDocViewMode: (mode: DocViewMode) => void;
  readonly toggleInspectorTab: (tab: InspectorTab) => void;
  readonly setInspectorTab: (tab: InspectorTab | null) => void;
  readonly adjustImageZoom: (delta: number) => void;
  readonly resetImageZoom: () => void;
  readonly focusMarker: (markerId: string | null) => void;
  readonly toggleFormatFilter: (fmt: ClipFormat) => void;
  readonly clearFormatFilters: () => void;
  readonly toggleTagFilter: (tag: string) => void;
  readonly clearTagFilters: () => void;
  readonly toggleColorFilter: (color: MarkerColor) => void;
  readonly clearColorFilters: () => void;
  readonly setPaletteOpen: (open: boolean) => void;
  readonly selectItem: (id: string, openMobileDoc?: boolean) => void;
  readonly selectRelative: (delta: -1 | 1) => void;
  readonly toggleFav: (id: string) => Promise<void>;
  readonly toggleRead: (id: string) => Promise<void>;
  readonly createMarker: (input: CreateMarkerInput) => Promise<Marker | null>;
  readonly updateMarkerColor: (
    itemId: string,
    markerId: string,
    color: MarkerColor,
  ) => Promise<void>;
  readonly updateMarkerNote: (itemId: string, markerId: string, note: string) => Promise<void>;
  readonly deleteMarker: (itemId: string, markerId: string) => Promise<void>;
  readonly deleteAllMarkers: (itemId: string) => Promise<void>;
  readonly saveNote: (itemId: string, markdown: string, options?: SaveNoteOptions) => Promise<void>;
  readonly undo: () => Promise<void>;
  readonly clearUndoHistory: () => void;
  readonly announce: (message: string) => void;
  readonly retry: () => void;
}

function toggleInList<T>(prev: readonly T[], value: T): readonly T[] {
  return prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value];
}

export function useViewerController(injectedBackend?: BackendPort): {
  state: ViewerState;
  actions: ViewerActions;
} {
  const [backend, setBackend] = useState<BackendPort | null>(injectedBackend ?? null);
  const [theme, setTheme] = useState<ThemeMode>('Dark');
  const [leftStage, setLeftStage] = useState<LeftStage>(2);
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  const [mobilePane, setMobilePane] = useState<'list' | 'doc'>('list');
  const [paneWidths, setPaneWidths] = useState<PaneWidths>(() => loadStoredPaneWidths());
  const [nav, setNavState] = useState<NavFilter>('all');
  const [searchInput, setSearchInputState] = useState('');
  const [committedSearch, setCommittedSearch] = useState('');
  const [sort, setSort] = useState<SortOption>('saved-desc');
  const [viewMode, setViewMode] = useState<ListViewMode>('list');
  const [docViewMode, setDocViewModeState] = useState<DocViewMode>('md');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab | null>(null);
  const [imageZoom, setImageZoom] = useState(100);
  const [filterFormats, setFilterFormats] = useState<readonly ClipFormat[]>([]);
  const [filterTags, setFilterTags] = useState<readonly string[]>([]);
  const [filterColors, setFilterColors] = useState<readonly MarkerColor[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [collections, setCollections] = useState<readonly CollectionNode[]>([]);
  const [knownTags, setKnownTags] = useState<readonly string[]>([]);
  const [navCounts, setNavCounts] = useState<NavCounts | null>(null);
  const [entries, setEntries] = useState<readonly ListEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedMarkers, setSelectedMarkers] = useState<readonly Marker[]>([]);
  const [selectedNote, setSelectedNote] = useState('');
  const [selectedOriginalHtml, setSelectedOriginalHtml] = useState<string | null>(null);
  const [focusedMarkerId, setFocusedMarkerId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);
  const [statusAnnouncement, setStatusAnnouncement] = useState('');
  const requestSeqRef = useRef(0);
  const undoStackRef = useRef<UndoStackState>(createUndoStack());
  const selectedIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    if (injectedBackend) {
      setBackend(injectedBackend);
      return;
    }
    let active = true;
    void createBackend().then((b) => {
      if (active) setBackend(b);
    });
    return () => {
      active = false;
    };
  }, [injectedBackend]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    saveStoredPaneWidths(paneWidths);
  }, [paneWidths]);

  const parsedSearch = useMemo(() => parseSearchQuery(committedSearch), [committedSearch]);

  const pushUndo = useCallback((entry: Omit<UndoEntry, 'id'>) => {
    undoStackRef.current = pushUndoEntry(undoStackRef.current, {
      id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ...entry,
    });
    setUndoCount(undoStackRef.current.entries.length);
  }, []);

  const clearUndoHistory = useCallback(() => {
    undoStackRef.current = clearUndoStack();
    setUndoCount(0);
  }, []);

  const announce = useCallback((message: string) => {
    setStatusAnnouncement(message);
  }, []);

  const refreshList = useCallback(async () => {
    if (!backend) return;
    const seq = ++requestSeqRef.current;
    setErrorMessage(null);

    // REQ-LIST-06: Show SkeletonRow only when loading exceeds 400ms
    const timer = window.setTimeout(() => {
      if (requestSeqRef.current === seq) setIsLoading(true);
    }, LOADING_SKELETON_DELAY_MS);

    try {
      const [cols, tags, counts, rows] = await Promise.all([
        backend.listCollections(),
        backend.listKnownTags(),
        backend.getNavCounts(),
        backend.queryItems({
          nav,
          search: committedSearch,
          sort,
          ...(filterFormats.length > 0 ? { formats: filterFormats } : {}),
          ...(filterTags.length > 0 ? { tags: filterTags } : {}),
          ...(filterColors.length > 0 ? { colors: filterColors } : {}),
        }),
      ]);
      window.clearTimeout(timer);
      if (requestSeqRef.current !== seq) return;
      setIsLoading(false);
      setCollections(cols);
      setKnownTags(tags);
      setNavCounts(counts);
      setEntries(rows);
      setSelectedId((prev) => {
        if (prev && rows.some((r) => r.item.id === prev)) return prev;
        return rows[0]?.item.id ?? null;
      });
    } catch (err) {
      window.clearTimeout(timer);
      if (requestSeqRef.current !== seq) return;
      setIsLoading(false);
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [backend, nav, committedSearch, sort, filterFormats, filterTags, filterColors]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const reloadSelectedDetail = useCallback(
    async (itemId: string) => {
      if (!backend) return;
      const [mks, note, html] = await Promise.all([
        backend.getMarkers(itemId),
        backend.getNote(itemId),
        backend.getOriginalHtml(itemId),
      ]);
      if (selectedIdRef.current !== itemId) return;
      setSelectedMarkers(mks);
      setSelectedNote(note);
      setSelectedOriginalHtml(html);
    },
    [backend],
  );

  useEffect(() => {
    if (!backend || !selectedId) {
      setSelectedMarkers([]);
      setSelectedNote('');
      setSelectedOriginalHtml(null);
      setFocusedMarkerId(null);
      return;
    }
    let active = true;
    setFocusedMarkerId(null);
    setImageZoom(100);
    void Promise.all([
      backend.getMarkers(selectedId),
      backend.getNote(selectedId),
      backend.getOriginalHtml(selectedId),
    ])
      .then(([mks, note, html]) => {
        if (!active) return;
        setSelectedMarkers(mks);
        setSelectedNote(note);
        setSelectedOriginalHtml(html);
      })
      .catch(() => {
        if (!active) return;
        setSelectedMarkers([]);
        setSelectedNote('');
        setSelectedOriginalHtml(null);
      });
    return () => {
      active = false;
    };
  }, [backend, selectedId]);

  // REQ-INSP-02 & REQ-DOC-03a: Auto-fallback outline tab on image/video and reset non-HTML view mode
  useEffect(() => {
    const activeItem = entries.find((e) => e.item.id === selectedId)?.item;
    if (!activeItem) return;
    if (
      (activeItem.format === 'image' || activeItem.format === 'video') &&
      inspectorTab === 'outline'
    ) {
      setInspectorTab('info');
    }
    if (activeItem.format !== 'html' && activeItem.format !== 'bundle' && docViewMode !== 'md') {
      setDocViewModeState('md');
    }
  }, [docViewMode, entries, inspectorTab, selectedId]);

  const cycleLeftStage = useCallback(() => {
    setLeftStage((prev) => (prev === 2 ? 1 : prev === 1 ? 0 : 2));
  }, []);

  const toggleNavDrawer = useCallback(() => {
    setNavDrawerOpen((prev) => !prev);
  }, []);

  const setPaneWidth = useCallback((pane: 'nav' | 'list', width: number) => {
    const bounds = PANE_BOUNDS[pane];
    setPaneWidths((prev) => ({
      ...prev,
      [pane]: clamp(width, bounds.min, bounds.max),
    }));
  }, []);

  const resetPaneWidths = useCallback(() => {
    setPaneWidths({ nav: PANE_BOUNDS.nav.default, list: PANE_BOUNDS.list.default });
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'Dark' ? 'Light' : 'Dark'));
  }, []);

  const setNav = useCallback((nextNav: NavFilter) => {
    setNavState(nextNav);
    setNavDrawerOpen(false);
    setMobilePane('list');
  }, []);

  const setSearchInput = useCallback((value: string, isComposing = false) => {
    setSearchInputState(value);
    if (!isComposing) {
      setCommittedSearch(value);
    }
  }, []);

  const commitSearch = useCallback((value: string) => {
    setSearchInputState(value);
    setCommittedSearch(value);
  }, []);

  const removeSearchChip = useCallback((chipToken: string) => {
    setCommittedSearch((prev) => {
      const next = removeSearchOperatorToken(prev, chipToken);
      setSearchInputState(next);
      return next;
    });
  }, []);

  const clearSearch = useCallback(() => {
    setSearchInputState('');
    setCommittedSearch('');
  }, []);

  const clearAllFilters = useCallback(() => {
    setSearchInputState('');
    setCommittedSearch('');
    setFilterFormats([]);
    setFilterTags([]);
    setFilterColors([]);
    setNavState('all');
  }, []);

  const setDocViewMode = useCallback((mode: DocViewMode) => {
    setDocViewModeState(mode);
    // REQ-DOC-03a: entering Split auto-collapses right inspector (can be re-opened independently)
    if (mode === 'split') {
      setInspectorTab(null);
    }
  }, []);

  const toggleInspectorTab = useCallback((tab: InspectorTab) => {
    setInspectorTab((prev) => (prev === tab ? null : tab));
  }, []);

  const adjustImageZoom = useCallback((delta: number) => {
    setImageZoom((prev) => clamp(prev + delta, 50, 200));
  }, []);

  const resetImageZoom = useCallback(() => setImageZoom(100), []);

  const focusMarker = useCallback((markerId: string | null) => {
    setFocusedMarkerId(markerId);
    if (markerId) {
      setInspectorTab('quotes');
    }
  }, []);

  const toggleFormatFilter = useCallback((fmt: ClipFormat) => {
    setFilterFormats((prev) => toggleInList(prev, fmt));
  }, []);

  const clearFormatFilters = useCallback(() => setFilterFormats([]), []);

  const toggleTagFilter = useCallback((tag: string) => {
    setFilterTags((prev) => toggleInList(prev, tag));
  }, []);

  const clearTagFilters = useCallback(() => setFilterTags([]), []);

  const toggleColorFilter = useCallback((color: MarkerColor) => {
    setFilterColors((prev) => toggleInList(prev, color));
  }, []);

  const clearColorFilters = useCallback(() => setFilterColors([]), []);

  const selectItem = useCallback((id: string, openMobileDoc = false) => {
    setSelectedId(id);
    if (openMobileDoc) setMobilePane('doc');
  }, []);

  const selectRelative = useCallback(
    (delta: -1 | 1) => {
      if (entries.length === 0) return;
      const idx = entries.findIndex((e) => e.item.id === selectedId);
      const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(entries.length - 1, idx + delta));
      const nextEntry = entries[nextIdx];
      if (nextEntry) setSelectedId(nextEntry.item.id);
    },
    [entries, selectedId],
  );

  const toggleFav = useCallback(
    async (id: string) => {
      if (!backend) return;
      await backend.toggleFav(id);
      pushUndo({
        label: 'お気に入り切替',
        undo: async () => {
          await backend.toggleFav(id);
          await refreshList();
        },
      });
      await refreshList();
    },
    [backend, pushUndo, refreshList],
  );

  const toggleRead = useCallback(
    async (id: string) => {
      if (!backend) return;
      await backend.toggleRead(id);
      pushUndo({
        label: '既読／未読切替',
        undo: async () => {
          await backend.toggleRead(id);
          await refreshList();
        },
      });
      await refreshList();
    },
    [backend, pushUndo, refreshList],
  );

  const createMarker = useCallback(
    async (input: CreateMarkerInput): Promise<Marker | null> => {
      if (!backend) return null;
      const quote = input.quote.trim();
      if (!quote) return null;

      const existing = await backend.getMarkers(input.itemId);
      const maxOrder = existing.reduce((acc, m) => Math.max(acc, m.order), 0);
      const order = input.order ?? maxOrder + 10;
      const marker: Marker = {
        id: makeMarkerId(),
        itemId: input.itemId,
        order,
        color: normalizeMarkerColor(input.color),
        quote,
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        anchor: input.anchor ?? '',
        created: todayIsoDate(),
        ...(input.manual ? { manual: true } : {}),
      };

      const saved = await backend.upsertMarker(marker);
      pushUndo({
        label: 'マーカー作成',
        undo: async () => {
          await backend.deleteMarker(input.itemId, saved.id);
          await reloadSelectedDetail(input.itemId);
          await refreshList();
        },
      });
      await reloadSelectedDetail(input.itemId);
      await refreshList();
      setFocusedMarkerId(saved.id);
      return saved;
    },
    [backend, pushUndo, refreshList, reloadSelectedDetail],
  );

  const updateMarkerColor = useCallback(
    async (itemId: string, markerId: string, color: MarkerColor) => {
      if (!backend) return;
      const existing = await backend.getMarkers(itemId);
      const prev = existing.find((m) => m.id === markerId);
      if (!prev) return;
      const normalized = normalizeMarkerColor(color);
      if (prev.color === normalized) return;

      const updated: Marker = { ...prev, color: normalized };
      await backend.upsertMarker(updated);
      pushUndo({
        label: 'マーカー色変更',
        undo: async () => {
          await backend.upsertMarker(prev);
          await reloadSelectedDetail(itemId);
          await refreshList();
        },
      });
      await reloadSelectedDetail(itemId);
      await refreshList();
    },
    [backend, pushUndo, refreshList, reloadSelectedDetail],
  );

  const updateMarkerNote = useCallback(
    async (itemId: string, markerId: string, note: string) => {
      if (!backend) return;
      const existing = await backend.getMarkers(itemId);
      const prev = existing.find((m) => m.id === markerId);
      if (!prev) return;
      const trimmed = note.trim();
      if ((prev.note ?? '') === trimmed) return;

      const { note: _oldNote, ...rest } = prev;
      const updated: Marker = trimmed ? { ...rest, note: trimmed } : rest;
      await backend.upsertMarker(updated);
      pushUndo({
        label: '引用メモ編集',
        undo: async () => {
          await backend.upsertMarker(prev);
          await reloadSelectedDetail(itemId);
          await refreshList();
        },
      });
      await reloadSelectedDetail(itemId);
      await refreshList();
    },
    [backend, pushUndo, refreshList, reloadSelectedDetail],
  );

  const deleteMarker = useCallback(
    async (itemId: string, markerId: string) => {
      if (!backend) return;
      const existing = await backend.getMarkers(itemId);
      const prev = existing.find((m) => m.id === markerId);
      if (!prev) return;

      await backend.deleteMarker(itemId, markerId);
      pushUndo({
        label: '引用削除',
        undo: async () => {
          await backend.upsertMarker(prev);
          await reloadSelectedDetail(itemId);
          await refreshList();
        },
      });
      await reloadSelectedDetail(itemId);
      await refreshList();
    },
    [backend, pushUndo, refreshList, reloadSelectedDetail],
  );

  const deleteAllMarkers = useCallback(
    async (itemId: string) => {
      if (!backend) return;
      const prev = await backend.getMarkers(itemId);
      if (prev.length === 0) return;

      await backend.replaceMarkers(itemId, []);
      pushUndo({
        label: '全引用削除',
        undo: async () => {
          await backend.replaceMarkers(itemId, prev);
          await reloadSelectedDetail(itemId);
          await refreshList();
        },
      });
      await reloadSelectedDetail(itemId);
      await refreshList();
    },
    [backend, pushUndo, refreshList, reloadSelectedDetail],
  );

  const saveNote = useCallback(
    async (itemId: string, markdown: string, options: SaveNoteOptions = {}) => {
      if (!backend) return;
      const prevNote = options.previousNote ?? (await backend.getNote(itemId));
      const trimmed = markdown.trim();
      await backend.saveNote(itemId, trimmed);
      if (selectedIdRef.current === itemId) {
        setSelectedNote(trimmed);
      }
      if (options.recordUndo && prevNote.trim() !== trimmed) {
        pushUndo({
          label: 'メモ編集',
          undo: async () => {
            await backend.saveNote(itemId, prevNote);
            if (selectedIdRef.current === itemId) {
              setSelectedNote(prevNote);
            }
            await refreshList();
          },
        });
      }
      await refreshList();
    },
    [backend, pushUndo, refreshList],
  );

  const undo = useCallback(async () => {
    const popped = popUndoEntry(undoStackRef.current);
    if (!popped.entry) return;
    undoStackRef.current = popped.stack;
    setUndoCount(popped.stack.entries.length);
    await popped.entry.undo();
    setStatusAnnouncement(`元に戻しました: ${popped.entry.label}`);
  }, []);

  const retry = useCallback(() => {
    void refreshList();
  }, [refreshList]);

  const capabilities = useMemo(() => backend?.capabilities() ?? null, [backend]);

  return {
    state: {
      ready: backend !== null && navCounts !== null,
      isLoading,
      errorMessage,
      capabilities,
      theme,
      leftStage,
      navDrawerOpen,
      mobilePane,
      paneWidths,
      nav,
      searchInput,
      committedSearch,
      parsedSearch,
      sort,
      viewMode,
      docViewMode,
      inspectorTab,
      imageZoom,
      filterFormats,
      filterTags,
      filterColors,
      paletteOpen,
      collections,
      knownTags,
      navCounts,
      entries,
      selectedId,
      selectedMarkers,
      selectedNote,
      selectedOriginalHtml,
      focusedMarkerId,
      undoCount,
      statusAnnouncement,
    },
    actions: {
      cycleLeftStage,
      setLeftStage,
      setNavDrawerOpen,
      toggleNavDrawer,
      setMobilePane,
      setPaneWidth,
      resetPaneWidths,
      toggleTheme,
      setTheme,
      setNav,
      setSearchInput,
      commitSearch,
      removeSearchChip,
      clearSearch,
      clearAllFilters,
      setSort,
      setViewMode,
      setDocViewMode,
      toggleInspectorTab,
      setInspectorTab,
      adjustImageZoom,
      resetImageZoom,
      focusMarker,
      toggleFormatFilter,
      clearFormatFilters,
      toggleTagFilter,
      clearTagFilters,
      toggleColorFilter,
      clearColorFilters,
      setPaletteOpen,
      selectItem,
      selectRelative,
      toggleFav,
      toggleRead,
      createMarker,
      updateMarkerColor,
      updateMarkerNote,
      deleteMarker,
      deleteAllMarkers,
      saveNote,
      undo,
      clearUndoHistory,
      announce,
      retry,
    },
  };
}
