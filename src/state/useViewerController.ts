import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createBackend } from '../adapters/runtime';
import type { BackendPort } from '../core/ports/backend';
import { parseSearchQuery, removeSearchOperatorToken } from '../core/query/search';
import type {
  ClipFormat,
  CollectionNode,
  ListEntry,
  ListViewMode,
  Marker,
  MarkerColor,
  NavCounts,
  NavFilter,
  ParsedSearchQuery,
  RuntimeCapabilities,
  SortOption,
  ThemeMode,
} from '../core/types/clip';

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
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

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

  useEffect(() => {
    if (!backend || !selectedId) {
      setSelectedMarkers([]);
      setSelectedNote('');
      return;
    }
    let active = true;
    void Promise.all([backend.getMarkers(selectedId), backend.getNote(selectedId)])
      .then(([mks, note]) => {
        if (!active) return;
        setSelectedMarkers(mks);
        setSelectedNote(note);
      })
      .catch(() => {
        if (!active) return;
        setSelectedMarkers([]);
        setSelectedNote('');
      });
    return () => {
      active = false;
    };
  }, [backend, selectedId]);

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
      await refreshList();
    },
    [backend, refreshList],
  );

  const toggleRead = useCallback(
    async (id: string) => {
      if (!backend) return;
      await backend.toggleRead(id);
      await refreshList();
    },
    [backend, refreshList],
  );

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
      retry,
    },
  };
}
