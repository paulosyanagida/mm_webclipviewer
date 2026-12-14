import { useCallback, useEffect, useMemo, useState } from 'react';
import { createBackend } from '../adapters/runtime';
import type { BackendPort } from '../core/ports/backend';
import { parseSearchQuery } from '../core/query/search';
import type {
  CollectionNode,
  ListEntry,
  Marker,
  NavCounts,
  NavFilter,
  ParsedSearchQuery,
  RuntimeCapabilities,
  SortOption,
  ThemeMode,
} from '../core/types/clip';

export type LeftStage = 2 | 1 | 0;

export interface ViewerState {
  readonly ready: boolean;
  readonly capabilities: RuntimeCapabilities | null;
  readonly theme: ThemeMode;
  readonly leftStage: LeftStage;
  readonly nav: NavFilter;
  readonly search: string;
  readonly parsedSearch: ParsedSearchQuery;
  readonly sort: SortOption;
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
  readonly toggleTheme: () => void;
  readonly setNav: (nav: NavFilter) => void;
  readonly setSearch: (q: string) => void;
  readonly clearSearch: () => void;
  readonly setSort: (sort: SortOption) => void;
  readonly selectItem: (id: string) => void;
  readonly toggleFav: (id: string) => Promise<void>;
  readonly toggleRead: (id: string) => Promise<void>;
}

export function useViewerController(injectedBackend?: BackendPort): {
  state: ViewerState;
  actions: ViewerActions;
} {
  const [backend, setBackend] = useState<BackendPort | null>(injectedBackend ?? null);
  const [theme, setTheme] = useState<ThemeMode>('Dark');
  const [leftStage, setLeftStage] = useState<LeftStage>(2);
  const [nav, setNav] = useState<NavFilter>('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortOption>('saved-desc');
  const [collections, setCollections] = useState<readonly CollectionNode[]>([]);
  const [knownTags, setKnownTags] = useState<readonly string[]>([]);
  const [navCounts, setNavCounts] = useState<NavCounts | null>(null);
  const [entries, setEntries] = useState<readonly ListEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedMarkers, setSelectedMarkers] = useState<readonly Marker[]>([]);
  const [selectedNote, setSelectedNote] = useState('');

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

  const parsedSearch = useMemo(() => parseSearchQuery(search), [search]);

  const refreshList = useCallback(async () => {
    if (!backend) return;
    const [cols, tags, counts, rows] = await Promise.all([
      backend.listCollections(),
      backend.listKnownTags(),
      backend.getNavCounts(),
      backend.queryItems({ nav, search, sort }),
    ]);
    setCollections(cols);
    setKnownTags(tags);
    setNavCounts(counts);
    setEntries(rows);
    setSelectedId((prev) => {
      if (prev && rows.some((r) => r.item.id === prev)) return prev;
      return rows[0]?.item.id ?? null;
    });
  }, [backend, nav, search, sort]);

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
    void Promise.all([backend.getMarkers(selectedId), backend.getNote(selectedId)]).then(
      ([mks, note]) => {
        if (!active) return;
        setSelectedMarkers(mks);
        setSelectedNote(note);
      },
    );
    return () => {
      active = false;
    };
  }, [backend, selectedId]);

  const cycleLeftStage = useCallback(() => {
    setLeftStage((prev) => (prev === 2 ? 1 : prev === 1 ? 0 : 2));
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'Dark' ? 'Light' : 'Dark'));
  }, []);

  const clearSearch = useCallback(() => {
    setSearch('');
  }, []);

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

  const capabilities = useMemo(() => backend?.capabilities() ?? null, [backend]);

  return {
    state: {
      ready: backend !== null && navCounts !== null,
      capabilities,
      theme,
      leftStage,
      nav,
      search,
      parsedSearch,
      sort,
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
      toggleTheme,
      setNav,
      setSearch,
      clearSearch,
      setSort,
      selectItem: setSelectedId,
      toggleFav,
      toggleRead,
    },
  };
}
