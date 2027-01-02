import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FsWorkspaceBackend } from '../adapters/fs/fsWorkspaceBackend';
import { createBackend } from '../adapters/runtime';
import { normalizeCanonicalUrl } from '../core/ingest/ingestLogic';
import { hashTextDeterministic, parseWebclipPatch } from '../core/patch/patchMerge';
import type { BackendPort } from '../core/ports/backend';
import { parseSearchQuery, removeSearchOperatorToken } from '../core/query/search';
import { clampAutoMarkReadDelaySec } from '../core/reading/autoRead';
import {
  type AppSettings,
  type BackupResult,
  type BundleChild,
  type ClipFormat,
  type ClipItem,
  type CollectionNode,
  type ConflictResolution,
  DEFAULT_APP_SETTINGS,
  DEFAULT_LIST_PAGE_SIZE,
  type DocViewMode,
  type IndexRebuildPhase,
  type IndexRebuildStatus,
  type IngestClipInput,
  type IngestClipResult,
  type InspectorTab,
  type ItemLinkRef,
  type ItemLinksData,
  type ListEntry,
  type ListPage,
  type ListQuery,
  type ListViewMode,
  MAX_LIST_PAGE_SIZE,
  type Marker,
  type MarkerColor,
  type NavCounts,
  type NavFilter,
  normalizeMarkerColor,
  type ParsedSearchQuery,
  type PatchApplyReport,
  type ProvisionalReason,
  type QueryCompleteness,
  type RuntimeCapabilities,
  type SortOption,
  type ThemeMode,
  type WebclipPatch,
} from '../core/types/clip';
import {
  clearUndoStack,
  createUndoStack,
  pushUndoEntry,
  type UndoEntry,
  type UndoStackState,
} from '../core/undo/undoStack';
import { buildReadingFontCssValue, isReadingFontInstalled } from './readingFont';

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
const MAX_CONCURRENT_RANGE_PAGES = 4;

/**
 * Merges a fetched `ListPage` into the sparse index map while removing any stale slot
 * holding a duplicate `item.id` so page-boundary overlap can never render duplicate rows.
 */
function mergePageIntoIndexMap(
  prev: ReadonlyMap<number, ListEntry>,
  page: ListPage,
): Map<number, ListEntry> {
  const next = new Map(prev);
  const incomingIds = new Set(page.items.map((entry) => entry.item.id));
  if (incomingIds.size > 0) {
    for (const [idx, existing] of next) {
      if (incomingIds.has(existing.item.id)) {
        next.delete(idx);
      }
    }
  }
  for (let i = 0; i < page.items.length; i += 1) {
    const entry = page.items[i];
    if (entry) {
      next.set(page.offset + i, entry);
    }
  }
  // Drop any indices beyond the latest authoritative totalCount.
  for (const idx of next.keys()) {
    if (idx >= page.totalCount) {
      next.delete(idx);
    }
  }
  return next;
}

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

export interface ExternalNoteConflict {
  readonly itemId: string;
  readonly externalNote: string;
  readonly viewerDraft: string;
}

export interface IngestNotice {
  readonly itemId: string;
  readonly title: string;
  readonly status: 'created' | 'updated';
}

export interface ViewerState {
  readonly ready: boolean;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly detailErrorMessage: string | null;
  readonly operationError: string | null;
  readonly capabilities: RuntimeCapabilities | null;
  readonly workspaceFolderName: string | null;
  readonly theme: ThemeMode;
  readonly settings: AppSettings;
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
  readonly focusTagInputSeq: number;
  readonly imageZoom: number;
  /** 1-based current PDF page reported by the scrolling surface (Slice 4A, REQ-DOC-04). */
  readonly pdfCurrentPage: number;
  /** Ephemeral jump request: the PDF surface scrolls whenever `seq` increments. */
  readonly pdfJumpTarget: { readonly page: number; readonly seq: number } | null;
  /** 1-based current EPUB chapter reported by the surface (Slice 4B, REQ-DOC-04). */
  readonly epubCurrentChapter: number;
  /** Ephemeral EPUB jump request — seq increments monotonically per dispatch. */
  readonly epubJumpTarget: {
    readonly chapter: number;
    readonly seq: number;
    readonly fragment?: string | null;
    readonly focusMarkerId?: string | null;
  } | null;
  readonly filterFormats: readonly ClipFormat[];
  readonly filterTags: readonly string[];
  readonly filterColors: readonly MarkerColor[];
  readonly paletteOpen: boolean;
  readonly settingsOpen: boolean;
  readonly importDialogOpen: boolean;
  readonly collections: readonly CollectionNode[];
  readonly knownTags: readonly string[];
  readonly navCounts: NavCounts | null;
  readonly entries: readonly ListEntry[];
  readonly revealRow: { readonly index: number } | null;
  readonly entriesByIndex: ReadonlyMap<number, ListEntry>;
  readonly totalCount: number;
  readonly queryCompleteness: QueryCompleteness;
  readonly provisionalReason: ProvisionalReason | null;
  readonly indexRebuildStatus: IndexRebuildStatus | null;
  readonly selectedId: string | null;
  readonly selectedItem: ClipItem | null;
  readonly ingestNotice: IngestNotice | null;
  readonly selectedMarkers: readonly Marker[];
  readonly selectedNote: string;
  readonly selectedNoteBaseHash: string;
  readonly externalNoteConflict: ExternalNoteConflict | null;
  readonly selectedLinks: ItemLinksData;
  readonly selectedOriginalHtml: string | null;
  readonly focusedMarkerId: string | null;
  readonly expandedBundleIds: readonly string[];
  readonly bundleChildrenById: Readonly<Record<string, readonly BundleChild[]>>;
  readonly activeBundleChildId: string | null;
  readonly checkedIds: readonly string[];
  readonly selectionBusy: boolean;
  readonly purgeDialogItems: readonly ClipItem[] | null;
  readonly patchDialogOpen: boolean;
  readonly lastPatchReport: PatchApplyReport | null;
  readonly lastBackup: BackupResult | null;
  readonly undoCount: number;
  readonly statusAnnouncement: string;
  /**
   * UI-4: OS font families loaded through the controller-owned backend
   * (`list_system_fonts` IPC on Desktop, `queryLocalFonts` results reported from the
   * settings dialog in browser runtimes). Single source of truth — both the body
   * font application below and the settings dialog not-found warning evaluate the
   * same list, so their verdicts can never diverge.
   */
  readonly systemFonts: readonly string[] | null;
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
  readonly updateSettings: (patch: Partial<AppSettings>) => Promise<boolean>;
  /** UI-4: reflect a font list obtained outside the IPC path (queryLocalFonts). */
  readonly setSystemFonts: (fonts: readonly string[]) => void;
  /** UI-4: load OS font families through the controller-owned backend (Desktop IPC). */
  readonly loadSystemFonts: () => Promise<readonly string[] | null>;
  readonly openLocalFolder: () => Promise<boolean>;
  readonly closeLocalFolder: () => Promise<void>;
  readonly setSettingsOpen: (open: boolean) => void;
  readonly setImportDialogOpen: (open: boolean) => void;
  readonly setNav: (nav: NavFilter) => void;
  readonly createCollection: (name: string, parentId?: string | null) => Promise<boolean>;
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
  readonly openInfoTagFocus: () => void;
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
  readonly ensureRangeLoaded: (startIndex: number, endIndex: number) => void;
  readonly openIngestedItem: (openMobileDoc?: boolean) => void;
  readonly dismissIngestNotice: () => void;
  readonly toggleBundleExpand: (bundleId: string) => Promise<boolean>;
  readonly setBundleExpanded: (bundleId: string, open: boolean) => Promise<boolean>;
  readonly selectBundleChild: (bundleId: string, childId: string, openMobileDoc?: boolean) => void;
  readonly reorderBundleChildren: (
    bundleId: string,
    nextChildIds: readonly string[],
  ) => Promise<boolean>;
  readonly toggleCheckItem: (id: string, opts?: { shift?: boolean }) => Promise<boolean>;
  readonly selectAllChecked: () => Promise<boolean>;
  readonly searchLinkCandidates: (
    sourceId: string,
    text: string,
  ) => Promise<readonly ItemLinkRef[]>;
  readonly clearChecked: () => void;
  readonly bulkCreateBundle: (title?: string) => Promise<boolean>;
  readonly bulkAddTag: (tag: string) => Promise<boolean>;
  readonly bulkMoveCollection: (collectionNameOrId: string) => Promise<boolean>;
  readonly bulkToggleRead: () => Promise<boolean>;
  readonly addItemTag: (itemId: string, tag: string) => Promise<boolean>;
  readonly removeItemTag: (itemId: string, tag: string) => Promise<boolean>;
  readonly moveItemCollection: (itemId: string, collectionNameOrId: string) => Promise<boolean>;
  readonly updateItemUrl: (itemId: string, nextUrl: string) => Promise<boolean>;
  readonly addItemLink: (sourceId: string, targetId: string) => Promise<boolean>;
  readonly removeItemLink: (sourceId: string, targetId: string) => Promise<boolean>;
  readonly ingestClip: (input: IngestClipInput) => Promise<IngestClipResult | null>;
  readonly checkDuplicateClip: (
    url: string,
  ) => Promise<{ readonly item: ClipItem; readonly canonicalUrl: string } | null>;
  readonly stageClipAsset: (data: Blob) => Promise<string | null>;
  readonly discardClipAsset: (token: string) => Promise<void>;
  readonly trashItems: (ids: readonly string[]) => Promise<boolean>;
  readonly restoreItems: (ids: readonly string[]) => Promise<boolean>;
  readonly requestPurgeItems: (ids: readonly string[]) => Promise<boolean>;
  readonly cancelPurge: () => void;
  readonly confirmPurgeItems: () => Promise<boolean>;
  readonly setPatchDialogOpen: (open: boolean) => void;
  readonly exportPatch: () => Promise<WebclipPatch | null>;
  readonly importPatchJson: (rawJson: string) => Promise<PatchApplyReport>;
  readonly toggleFav: (id: string) => Promise<boolean>;
  readonly toggleRead: (id: string) => Promise<boolean>;
  /**
   * ADR-06: request automatic read marking for an item. Every gate is re-evaluated
   * at fire time (master switch, manual-unread suppression, modal layers, hidden
   * tabs, narrow list-only view) and the transition is strictly one-way — it can
   * never flip an item back to unread, and is a complete no-op when already read.
   */
  readonly requestAutoMarkRead: (itemId: string) => void;
  readonly createMarker: (input: CreateMarkerInput) => Promise<Marker | null>;
  readonly updateMarkerColor: (
    itemId: string,
    markerId: string,
    color: MarkerColor,
  ) => Promise<boolean>;
  readonly updateMarkerNote: (itemId: string, markerId: string, note: string) => Promise<boolean>;
  /** Reassigns the rectangular anchor of a PDF marker (REQ-DOC-03d unresolved-anchor reassign). */
  readonly updateMarkerAnchor: (
    itemId: string,
    markerId: string,
    anchor: string,
  ) => Promise<boolean>;
  /** Original binary payload access for the PDF/EPUB viewers (Slice 4A backend port). */
  readonly getOriginalBinary: (itemId: string) => Promise<Uint8Array | null>;
  readonly setPdfCurrentPage: (page: number) => void;
  readonly jumpToPdfPage: (page: number) => void;
  readonly setEpubCurrentChapter: (chapter: number) => void;
  readonly jumpToEpubChapter: (
    chapter: number,
    opts?: { fragment?: string | null; focusMarkerId?: string | null },
  ) => void;
  readonly deleteMarker: (itemId: string, markerId: string) => Promise<boolean>;
  readonly deleteAllMarkers: (itemId: string) => Promise<boolean>;
  readonly saveNote: (
    itemId: string,
    markdown: string,
    options?: SaveNoteOptions,
  ) => Promise<boolean>;
  readonly checkExternalNoteChange: (
    itemId: string,
    viewerDraft: string,
    isDirty: boolean,
  ) => Promise<boolean>;
  readonly resolveExternalConflict: (resolution: ConflictResolution) => Promise<boolean>;
  readonly dismissExternalConflict: () => void;
  readonly exportBackup: () => Promise<BackupResult | null>;
  readonly clearCache: () => Promise<void>;
  readonly startIndexRebuild: () => Promise<boolean>;
  readonly openExternalEditor: (itemId: string, kind: 'note' | 'quotation') => Promise<void>;
  readonly revealInFinder: (itemId: string) => Promise<void>;
  readonly undo: () => Promise<boolean>;
  readonly clearUndoHistory: () => void;
  readonly announce: (message: string) => void;
  readonly dismissOperationError: () => void;
  readonly retry: () => void;
  readonly retryDetail: () => Promise<void>;
}

const INDEX_REBUILD_POLL_MS = 250;
const INDEX_REBUILD_POLL_MAX_BACKOFF_MS = 4000;
const INDEX_REBUILD_BOOT_MAX_RETRIES = 3;

function computeIndexRebuildPollDelayMs(consecutiveErrors: number): number {
  if (consecutiveErrors <= 0) return INDEX_REBUILD_POLL_MS;
  return Math.min(
    INDEX_REBUILD_POLL_MS * 2 ** Math.min(consecutiveErrors, 4),
    INDEX_REBUILD_POLL_MAX_BACKOFF_MS,
  );
}

function isIndexRebuildActive(phase: IndexRebuildPhase): boolean {
  return phase === 'queued' || phase === 'phase-a-meta' || phase === 'phase-b-body';
}

async function selectionPositions(
  backend: BackendPort,
  query: ListQuery,
  ids: readonly string[],
  total: number,
) {
  if (!ids.length) return [];
  if (ids.length <= MAX_LIST_PAGE_SIZE) return backend.findItemPositionsInQuery(query, ids);
  // Evaluate a large selection once, rather than rescanning all bodies per batch.
  const ordered = await backend.queryItemIds({ ...query, offset: 0, limit: total });
  const positions = new Map(ordered.map((id, i) => [id, i]));
  if (ordered.length !== total || positions.size !== total)
    throw new Error('選択範囲が変わりました');
  return ids.map((id) => positions.get(id) ?? null);
}

async function selectionBatches<T>(
  ids: readonly string[],
  fetch: (batch: readonly string[]) => Promise<readonly T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += MAX_LIST_PAGE_SIZE) {
    const batch = ids.slice(i, i + MAX_LIST_PAGE_SIZE);
    const items = await fetch(batch);
    if (items.length !== batch.length) throw new Error('選択した項目をすべて取得できませんでした');
    rows.push(...items);
  }
  return rows;
}

function toggleInList<T>(prev: readonly T[], value: T): readonly T[] {
  return prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value];
}

function guardVoidAction<Args extends unknown[]>(
  label: string,
  action: (...args: Args) => Promise<void>,
  report: (label: string, err: unknown) => void,
): (...args: Args) => Promise<boolean> {
  return async (...args) => {
    try {
      await action(...args);
      return true;
    } catch (err) {
      report(label, err);
      return false;
    }
  };
}

function guardResultAction<Args extends unknown[], Result>(
  label: string,
  action: (...args: Args) => Promise<Result>,
  report: (label: string, err: unknown) => void,
  fallback: Result,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await action(...args);
    } catch (err) {
      report(label, err);
      return fallback;
    }
  };
}

export function useViewerController(injectedBackend?: BackendPort): {
  state: ViewerState;
  actions: ViewerActions;
} {
  const [backend, setBackend] = useState<BackendPort | null>(injectedBackend ?? null);
  // backendRef mirrors the live backend for async switch operations whose closures would
  // otherwise capture a stale instance; backendSwitchSeqRef invalidates superseded
  // open/close completions (rapid clicks, close-during-open, unmount mid-switch).
  const backendRef = useRef<BackendPort | null>(injectedBackend ?? null);
  const backendSwitchSeqRef = useRef(0);
  const [workspaceFolderName, setWorkspaceFolderName] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [systemFonts, setSystemFontsState] = useState<readonly string[] | null>(null);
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
  const [focusTagInputSeq, setFocusTagInputSeq] = useState(0);
  const [imageZoom, setImageZoom] = useState(100);
  const [pdfCurrentPage, setPdfCurrentPageState] = useState(1);
  const [pdfJumpTarget, setPdfJumpTarget] = useState<{ page: number; seq: number } | null>(null);
  // Monotonic jump sequence: resetting the target on document switch must never restart
  // the numbering — a reused seq would be discarded by the surface's jump guard.
  const pdfJumpSeqRef = useRef(0);
  const [epubCurrentChapter, setEpubCurrentChapterState] = useState(1);
  const [epubJumpTarget, setEpubJumpTarget] = useState<{
    chapter: number;
    seq: number;
    fragment?: string | null;
    focusMarkerId?: string | null;
  } | null>(null);
  const epubJumpSeqRef = useRef(0);
  const [filterFormats, setFilterFormats] = useState<readonly ClipFormat[]>([]);
  const [filterTags, setFilterTags] = useState<readonly string[]>([]);
  const [filterColors, setFilterColors] = useState<readonly MarkerColor[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [collections, setCollections] = useState<readonly CollectionNode[]>([]);
  const [knownTags, setKnownTags] = useState<readonly string[]>([]);
  const [navCounts, setNavCounts] = useState<NavCounts | null>(null);
  const [entriesByIndex, setEntriesByIndex] = useState<ReadonlyMap<number, ListEntry>>(
    () => new Map(),
  );
  const [totalCount, setTotalCount] = useState(0);
  const [queryCompleteness, setQueryCompleteness] = useState<QueryCompleteness>('final');
  const [provisionalReason, setProvisionalReason] = useState<ProvisionalReason | null>(null);
  const [indexRebuildStatus, setIndexRebuildStatus] = useState<IndexRebuildStatus | null>(null);
  const indexRebuildStatusRef = useRef<IndexRebuildStatus | null>(null);
  const prevRebuildRef = useRef<{ phase: IndexRebuildPhase; generation: number } | null>(null);
  const rebuildSyncSeqRef = useRef(0);
  const rebuildSyncErrorCountRef = useRef(0);
  const syncIndexRebuildRef = useRef<() => void>(() => {});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<ClipItem | null>(null);
  const [ingestNotice, setIngestNotice] = useState<IngestNotice | null>(null);
  const [selectedMarkers, setSelectedMarkers] = useState<readonly Marker[]>([]);
  const [selectedNote, setSelectedNote] = useState('');
  const [selectedNoteBaseHash, setSelectedNoteBaseHash] = useState(() => hashTextDeterministic(''));
  const [externalNoteConflict, setExternalNoteConflict] = useState<ExternalNoteConflict | null>(
    null,
  );
  const [selectedLinks, setSelectedLinks] = useState<ItemLinksData>({
    outgoing: [],
    backlinks: [],
  });
  const [selectedOriginalHtml, setSelectedOriginalHtml] = useState<string | null>(null);
  const [focusedMarkerId, setFocusedMarkerId] = useState<string | null>(null);
  const [expandedBundleIds, setExpandedBundleIds] = useState<readonly string[]>([]);
  const [bundleChildrenById, setBundleChildrenById] = useState<
    Readonly<Record<string, readonly BundleChild[]>>
  >({});
  // The child selection is stored as a { bundleId, childId } pair so the selection-change
  // effect can tell apart "the child belongs to the newly selected bundle" (keep it —
  // selectBundleChild sets it in the same batch as the parent switch) from "the child
  // belongs to the previously viewed bundle" (clear it).
  const [activeBundleChild, setActiveBundleChild] = useState<{
    bundleId: string;
    childId: string;
  } | null>(null);
  const [checkedIds, setCheckedIds] = useState<readonly string[]>([]);
  const [revealRow, setRevealRow] = useState<{ index: number } | null>(null);
  const pendingRevealRef = useRef<string | null>(null);
  const checkedRef = useRef(checkedIds);
  const checkSeqRef = useRef(0);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const pendingRangeRef = useRef<number | null>(null);
  useEffect(() => {
    checkedRef.current = checkedIds;
  }, [checkedIds]);
  const [purgeDialogItems, setPurgeDialogItems] = useState<readonly ClipItem[] | null>(null);
  const [patchDialogOpen, setPatchDialogOpen] = useState(false);
  const [lastPatchReport, setLastPatchReport] = useState<PatchApplyReport | null>(null);
  const [lastBackup, setLastBackup] = useState<BackupResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [detailErrorMessage, setDetailErrorMessage] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);
  const [statusAnnouncement, setStatusAnnouncement] = useState('');
  const requestSeqRef = useRef(0);
  const activeListSeqRef = useRef(0);
  const lastQueryKeyRef = useRef('');
  const hasLoadedMetaRef = useRef(false);
  const loadedPagesRef = useRef<Set<number>>(new Set());
  const inFlightPagesRef = useRef<Map<number, Promise<readonly ListEntry[]>>>(new Map());
  const entriesByIndexRef = useRef<ReadonlyMap<number, ListEntry>>(new Map());
  const totalCountRef = useRef(0);
  const visiblePageWindowRef = useRef<{ startPage: number; endPage: number }>({
    startPage: 0,
    endPage: 0,
  });
  const relativeNavSeqRef = useRef(0);
  const detailRequestSeqRef = useRef(0);
  const undoStackRef = useRef<UndoStackState>(createUndoStack());
  const undoInFlightRef = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const selectedNoteBaseHashRef = useRef<string>(hashTextDeterministic(''));
  const loadedDetailItemIdRef = useRef<string | null>(null);
  const settingsRef = useRef<AppSettings>(DEFAULT_APP_SETTINGS);
  const lastCheckedIdRef = useRef<string | null>(null);
  // ADR-06: when the user manually re-marks the viewed item unread, automatic
  // marking must stay silent for the rest of that viewing session. Cleared on
  // selection change (navigating away through another article re-arms it).
  const autoReadSuppressedIdRef = useRef<string | null>(null);
  const mobilePaneRef = useRef<'list' | 'doc'>(mobilePane);
  // ADR-06: controller-owned modal layers (settings / import / patch / palette /
  // purge) live in React state, but `requestAutoMarkRead` is a stable callback —
  // mirror the aggregate into a ref so fire-time gating always sees the present.
  const controllerModalOpenRef = useRef(false);
  // ADR-06: a single retry chain for fires blocked by DOM-only modal layers
  // (ActionSheet / full-mode BottomSheet) which React state cannot observe.
  const autoReadRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAutoReadRetryRef = useRef<((itemId: string) => void) | null>(null);

  const entries = useMemo<readonly ListEntry[]>(() => {
    if (entriesByIndex.size === 0) return [];
    return [...entriesByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
  }, [entriesByIndex]);

  const theme = settings.theme;

  useEffect(() => {
    selectedIdRef.current = selectedId;
    autoReadSuppressedIdRef.current = null;
  }, [selectedId]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    mobilePaneRef.current = mobilePane;
  }, [mobilePane]);

  // ADR-06 — live gate tracking for the dwell trigger. These are React state (not
  // fire-time reads) so the dwell effect RE-ARMS a fresh timer the moment every
  // gate clears: tab visibility, narrow list↔doc transitions, viewport resizes
  // across the 900px breakpoint, and controller-owned modal layers.
  const [documentHidden, setDocumentHidden] = useState<boolean>(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      setDocumentHidden(document.visibilityState === 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const controllerModalOpen =
    settingsOpen || importDialogOpen || patchDialogOpen || paletteOpen || purgeDialogItems !== null;
  useEffect(() => {
    controllerModalOpenRef.current = controllerModalOpen;
  }, [controllerModalOpen]);

  // ADR-06 — every gate the dwell SCHEDULER can observe as React state. While any
  // of these holds the timer is never armed; the moment the aggregate flips back
  // to false (modal closed, list→doc, tab visible again) the effect re-arms.
  const dwellBlocked =
    documentHidden || (viewportWidth < 900 && mobilePane === 'list') || controllerModalOpen;

  useEffect(() => {
    backendRef.current = backend;
  }, [backend]);

  // Unmount disposal (REQ-DUAL-03c): a connected workspace backend holds ObjectURLs and
  // background indexing work — never leak them past the controller's lifetime.
  useEffect(() => {
    return () => {
      const live = backendRef.current;
      if (live instanceof FsWorkspaceBackend) live.dispose();
      backendSwitchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (injectedBackend) {
      backendRef.current = injectedBackend;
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

  // Load persisted AppSettings when backend initializes
  useEffect(() => {
    hasLoadedMetaRef.current = false;
    if (!backend) return;
    let active = true;
    void backend
      .getAppSettings()
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch(() => {
        // Fallback safely to DEFAULT_APP_SETTINGS
      });
    return () => {
      active = false;
    };
  }, [backend]);

  // Apply theme, reading font size (16/17/18px), and font family to the document root.
  // UI-4: a custom family applies only when the name is non-empty AND verifiably
  // installed on this device — anything else falls back to the default gothic so a
  // missing or phantom font never degrades body rendering. The custom family reaches
  // `.vw-doc-article` alone; UI chrome is untouched (ADR-13/14/15).
  // UI-4: the controller owns the backend, so it — not the dialog — loads the OS font
  // list. Production renders <App /> without a backend prop; the previous prop-based
  // wiring therefore never invoked the IPC at all (Devin 5100492980). Loading happens
  // whenever the custom family is active (startup restore and fresh selection alike),
  // so the body application below and the dialog warning share one verdict source.
  const loadSystemFonts = useCallback(async (): Promise<readonly string[] | null> => {
    if (!backend?.listSystemFonts) return null;
    try {
      const fonts = await backend.listSystemFonts();
      setSystemFontsState(fonts);
      return fonts;
    } catch {
      return null;
    }
  }, [backend]);

  useEffect(() => {
    if (!backend?.listSystemFonts) return;
    if (settings.readingFontFamily !== 'custom') return;
    if (systemFonts !== null) return;
    void loadSystemFonts();
  }, [backend, settings.readingFontFamily, systemFonts, loadSystemFonts]);

  // Browser runtimes cannot auto-call queryLocalFonts (transient user activation),
  // so the settings dialog performs it on button press and reports the result here —
  // the same controller state the IPC path writes to.
  const setSystemFonts = useCallback((fonts: readonly string[]) => {
    setSystemFontsState(fonts);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    document.documentElement.style.setProperty('--reading-size', `${settings.readingFontSize}px`);
    const family = settings.readingFontFamily;
    if (family === 'custom') {
      const name = settings.readingFontCustom.trim();
      if (name && isReadingFontInstalled(name, { systemFonts })) {
        document.documentElement.dataset.readingFont = 'custom';
        document.documentElement.style.setProperty(
          '--reading-font-custom',
          buildReadingFontCssValue(name),
        );
      } else {
        document.documentElement.dataset.readingFont = 'sans';
        document.documentElement.style.removeProperty('--reading-font-custom');
      }
    } else {
      document.documentElement.dataset.readingFont = family;
      document.documentElement.style.removeProperty('--reading-font-custom');
    }
  }, [
    settings.readingFontFamily,
    settings.readingFontCustom,
    settings.readingFontSize,
    settings.theme,
    systemFonts,
  ]);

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

  const reportOperationError = useCallback((label: string, err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    setOperationError(`${label}に失敗しました: ${detail}`);
  }, []);
  /**
   * REQ-DUAL-03c / ADR-16 — Workspace mode connection (Slice 3.2A, read-only).
   * Resets every piece of session state tied to the previous backend so list paging refs,
   * selection, undo history and error surfaces can never leak across the workspace boundary.
   */
  const resetBackendSessionState = useCallback(() => {
    // Backend-switch session reset (REQ-DUAL-03c review hardening): EVERY piece of state
    // derived from the previous backend must be dropped here — list session, detail,
    // filters, bundle expansion, index-rebuild tracking — and every in-flight request
    // generation invalidated so stale completions cannot write into the new session.
    checkSeqRef.current += 1;
    detailRequestSeqRef.current += 1;
    requestSeqRef.current += 1;
    activeListSeqRef.current += 1;
    rebuildSyncSeqRef.current += 1;
    rebuildSyncErrorCountRef.current = 0;
    relativeNavSeqRef.current += 1;
    setNavState('all');
    setSearchInputState('');
    setCommittedSearch('');
    // --- list filters: the previous workspace's tag/format/color filters are meaningless
    // against a different corpus and would silently hide the new workspace's items. ---
    setFilterFormats([]);
    setFilterTags([]);
    setFilterColors([]);
    setSelectedId(null);
    selectedIdRef.current = null;
    // --- detail state ---
    const emptyHash = hashTextDeterministic('');
    setSelectedItem(null);
    setSelectedMarkers([]);
    setSelectedNote('');
    setSelectedNoteBaseHash(emptyHash);
    selectedNoteBaseHashRef.current = emptyHash;
    setExternalNoteConflict(null);
    setSelectedLinks({ outgoing: [], backlinks: [] });
    setSelectedOriginalHtml(null);
    setFocusedMarkerId(null);
    loadedDetailItemIdRef.current = null;
    // --- bundle expansion / child selection ---
    setExpandedBundleIds([]);
    setBundleChildrenById({});
    setActiveBundleChild(null);
    // --- bulk selection ---
    setCheckedIds([]);
    lastCheckedIdRef.current = null;
    checkedRef.current = [];
    undoStackRef.current = clearUndoStack();
    setUndoCount(0);
    // --- paging / list cache ---
    setEntriesByIndex(new Map());
    entriesByIndexRef.current = new Map();
    loadedPagesRef.current = new Set();
    inFlightPagesRef.current = new Map();
    totalCountRef.current = 0;
    setTotalCount(0);
    lastQueryKeyRef.current = '';
    pendingRevealRef.current = null;
    setRevealRow(null);
    pendingRangeRef.current = null;
    // --- nav/meta ---
    setNavCounts(null);
    setCollections([]);
    setKnownTags([]);
    // --- index rebuild tracking (the old backend's rebuild state is irrelevant) ---
    setIndexRebuildStatus(null);
    indexRebuildStatusRef.current = null;
    prevRebuildRef.current = null;
    setQueryCompleteness('final');
    setProvisionalReason(null);
    // --- errors/notices ---
    setIngestNotice(null);
    setOperationError(null);
    setDetailErrorMessage(null);
    setErrorMessage(null);
    setStatusAnnouncement('');
    // PDF viewer session state belongs to the previous backend session (Slice 4A).
    setPdfCurrentPageState(1);
    setPdfJumpTarget(null);
    setEpubCurrentChapterState(1);
    setEpubJumpTarget(null);
    // ADR-06 — manual-unread suppression and any pending modal-blocked retry chain
    // belong to the previous backend session too.
    autoReadSuppressedIdRef.current = null;
    if (autoReadRetryTimerRef.current !== null) {
      clearTimeout(autoReadRetryTimerRef.current);
      autoReadRetryTimerRef.current = null;
    }
    hasLoadedMetaRef.current = false;
  }, []);

  const openLocalFolder = useCallback(async (): Promise<boolean> => {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
      return false;
    }
    const switchSeq = ++backendSwitchSeqRef.current;
    let dirHandle: import('../adapters/fs/fsTypes').FsDirectoryHandleLite;
    try {
      // Receiver-sensitive: the picker is a window method — call it through `window` so
      // Chromium never raises `TypeError: Illegal invocation`.
      dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (err) {
      // User cancel (AbortError) is a quiet no-op — Portable mode stays untouched.
      if (err instanceof DOMException && err.name === 'AbortError') return false;
      if (err instanceof Error && err.name === 'AbortError') return false;
      reportOperationError('ローカルフォルダーとの接続', err);
      return false;
    }
    let fsBackend: FsWorkspaceBackend;
    try {
      fsBackend = await FsWorkspaceBackend.connect(dirHandle);
    } catch (err) {
      reportOperationError('ローカルフォルダーとの接続', err);
      return false;
    }
    if (switchSeq !== backendSwitchSeqRef.current) {
      // Superseded while connecting (close-during-open, rapid re-open, unmount): this
      // backend must never reach state — dispose it so its ObjectURLs/indexing die here.
      fsBackend.dispose();
      return false;
    }
    const previous = backendRef.current;
    resetBackendSessionState();
    backendRef.current = fsBackend;
    setBackend(fsBackend);
    setWorkspaceFolderName(fsBackend.folderName);
    if (previous instanceof FsWorkspaceBackend && previous !== fsBackend) previous.dispose();
    return true;
  }, [reportOperationError, resetBackendSessionState]);

  const closeLocalFolder = useCallback(async (): Promise<void> => {
    const switchSeq = ++backendSwitchSeqRef.current;
    const previous = backendRef.current;
    resetBackendSessionState();
    setWorkspaceFolderName(null);
    // Portable mode resumes from a fresh MemoryBackend built on the embedded snapshot.
    const portable = await createBackend();
    if (switchSeq !== backendSwitchSeqRef.current) {
      // A newer open/close won the race — leave its outcome untouched. The previous
      // workspace backend is still ours to release. Both branches can reach this in
      // overlapping close/open races, but dispose() is idempotent by construction
      // (revoking an already-revoked ObjectURL is a no-op and the maps are empty).
      if (previous instanceof FsWorkspaceBackend) previous.dispose();
      return;
    }
    backendRef.current = portable;
    setBackend(portable);
    if (previous instanceof FsWorkspaceBackend) previous.dispose();
  }, [resetBackendSessionState]);

  const dismissOperationError = useCallback(() => {
    setOperationError(null);
  }, []);

  const buildListQuery = useCallback(
    (offset: number, limit = DEFAULT_LIST_PAGE_SIZE): ListQuery => ({
      nav,
      search: committedSearch,
      sort,
      ...(filterFormats.length > 0 ? { formats: filterFormats } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
      ...(filterColors.length > 0 ? { colors: filterColors } : {}),
      offset,
      limit,
    }),
    [nav, committedSearch, sort, filterFormats, filterTags, filterColors],
  );

  const queryKey = useMemo(
    () =>
      JSON.stringify({
        nav,
        search: committedSearch,
        sort,
        formats: filterFormats,
        tags: filterTags,
        colors: filterColors,
      }),
    [nav, committedSearch, sort, filterFormats, filterTags, filterColors],
  );

  const searchLinkCandidates = useCallback(
    async (sourceId: string, text: string) => {
      if (!backend) return [];
      try {
        return await backend.searchLinkCandidates(sourceId, text);
      } catch (err) {
        reportOperationError('リンク候補検索', err);
        return [];
      }
    },
    [backend, reportOperationError],
  );

  const refreshQuery = useCallback(
    async (
      options: { preserveSelection?: boolean; revealId?: string; refreshMeta?: boolean } = {},
    ): Promise<
      { readonly page: ListPage; readonly loadedEntries: readonly ListEntry[] } | undefined
    > => {
      if (!backend) return undefined;
      const seq = ++requestSeqRef.current;
      pendingRangeRef.current = null;
      setSelectionBusy(true);
      const revealId = options.revealId ?? pendingRevealRef.current;
      pendingRevealRef.current = null;
      setRevealRow(null);
      const queryChanged = lastQueryKeyRef.current !== queryKey;
      lastQueryKeyRef.current = queryKey;
      setErrorMessage(null);

      // Determine which pages to refresh: always page 0 (limit=50). On same-query mutations
      // (e.g., fav/read/tag while scrolled to page 2), also refresh the selected item's page
      // first plus the currently visible window so the viewport updates in place without
      // jumping selection back to #0.
      const pagesToFetch: number[] = [0];
      if (queryChanged) {
        visiblePageWindowRef.current = { startPage: 0, endPage: 0 };
      } else {
        const extra: number[] = [];
        const addExtra = (p: number) => {
          if (p > 0 && !extra.includes(p)) extra.push(p);
        };
        const currentSelected = selectedIdRef.current;
        if (currentSelected) {
          for (const [idx, entry] of entriesByIndexRef.current) {
            if (entry.item.id === currentSelected) {
              addExtra(Math.floor(idx / DEFAULT_LIST_PAGE_SIZE));
              break;
            }
          }
        }
        const { startPage, endPage } = visiblePageWindowRef.current;
        for (let p = startPage; p <= Math.min(endPage, startPage + 1); p += 1) {
          addExtra(p);
        }
        for (const p of extra.slice(0, 3)) {
          pagesToFetch.push(p);
        }
      }

      inFlightPagesRef.current.clear();

      // REQ-LIST-06: Show SkeletonRow only when loading exceeds 400ms
      const timer = window.setTimeout(() => {
        if (requestSeqRef.current === seq) setIsLoading(true);
      }, LOADING_SKELETON_DELAY_MS);

      const shouldFetchMeta = options.refreshMeta ?? !hasLoadedMetaRef.current;

      try {
        let cols: readonly CollectionNode[] | null = null;
        let tags: readonly string[] | null = null;
        let counts: NavCounts | null = null;
        let pages: ListPage[];

        if (shouldFetchMeta) {
          const [loadedCols, loadedTags, loadedCounts, ...loadedPages] = await Promise.all([
            backend.listCollections(),
            backend.listKnownTags(),
            backend.getNavCounts(),
            ...pagesToFetch.map((p) =>
              backend.queryItemsPage(buildListQuery(p * DEFAULT_LIST_PAGE_SIZE)),
            ),
          ]);
          cols = loadedCols;
          tags = loadedTags;
          counts = loadedCounts;
          pages = loadedPages;
        } else {
          pages = await Promise.all(
            pagesToFetch.map((p) =>
              backend.queryItemsPage(buildListQuery(p * DEFAULT_LIST_PAGE_SIZE)),
            ),
          );
        }
        if (requestSeqRef.current !== seq) return undefined;

        const firstPage = pages[0];
        if (!firstPage) return undefined;

        let nextMap: Map<number, ListEntry> = new Map();
        const loadedPageSet = new Set<number>();
        for (let i = 0; i < pages.length; i += 1) {
          const page = pages[i];
          const pageIdx = pagesToFetch[i];
          if (page && pageIdx !== undefined) {
            nextMap = mergePageIntoIndexMap(nextMap, page);
            if (page.offset < page.totalCount || pageIdx === 0) {
              loadedPageSet.add(pageIdx);
            }
          }
        }

        const findIndex = (id: string) => {
          for (const [idx, entry] of nextMap) if (entry.item.id === id) return idx;
          return null;
        };
        let revealIndex = revealId ? findIndex(revealId) : null;
        if (revealId && revealIndex === null && firstPage.totalCount > nextMap.size) {
          const [pos] = await backend.findItemPositionsInQuery(buildListQuery(0), [revealId]);
          if (requestSeqRef.current !== seq) return undefined;
          if (pos != null) {
            const pageIdx = Math.floor(pos / DEFAULT_LIST_PAGE_SIZE);
            const page = await backend.queryItemsPage(
              buildListQuery(pageIdx * DEFAULT_LIST_PAGE_SIZE),
            );
            if (requestSeqRef.current !== seq) return undefined;
            nextMap = mergePageIntoIndexMap(nextMap, page);
            loadedPageSet.add(pageIdx);
            revealIndex = findIndex(revealId);
            if (revealIndex === null) throw new Error('取り込んだ項目の表示位置が変わりました');
          }
        }

        // A missing row may have left the filter or just fallen out of the sparse cache.
        const present = new Set([...nextMap.values()].map((row) => row.item.id));
        if (firstPage.totalCount > nextMap.size) {
          const missing = checkedRef.current.filter((id) => !present.has(id));
          const positions = await selectionPositions(
            backend,
            buildListQuery(0),
            missing,
            firstPage.totalCount,
          );
          if (requestSeqRef.current !== seq) return undefined;
          missing.forEach((id, i) => {
            if (positions[i] != null) present.add(id);
          });
        }
        if (revealIndex !== null) {
          setRevealRow({ index: revealIndex });
          setIngestNotice((notice) => (notice?.itemId === revealId ? null : notice));
        }
        activeListSeqRef.current = seq;
        loadedPagesRef.current = loadedPageSet;
        entriesByIndexRef.current = nextMap;
        totalCountRef.current = firstPage.totalCount;

        const loadedEntries = [...nextMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, entry]) => entry);

        setIsLoading(false);
        if (cols !== null && tags !== null && counts !== null) {
          hasLoadedMetaRef.current = true;
          setCollections(cols);
          setKnownTags(tags);
          setNavCounts(counts);
        }
        setTotalCount(firstPage.totalCount);
        setQueryCompleteness(firstPage.completeness);
        setProvisionalReason(firstPage.provisionalReason ?? null);
        setEntriesByIndex(nextMap);
        if (
          firstPage.completeness === 'provisional' &&
          (!indexRebuildStatusRef.current ||
            !isIndexRebuildActive(indexRebuildStatusRef.current.phase))
        ) {
          syncIndexRebuildRef.current();
        }

        setCheckedIds((prev) => {
          if (prev.length === 0) return prev;
          const filtered = prev.filter((id) => present.has(id));
          return filtered.length === prev.length ? prev : filtered;
        });
        if (lastCheckedIdRef.current && !present.has(lastCheckedIdRef.current))
          lastCheckedIdRef.current = null;

        setSelectedItem((prev) => {
          if (!prev) return prev;
          const row = loadedEntries.find((r) => r.item.id === prev.id);
          if (!row) return prev;
          return {
            ...row.item,
            body: row.item.body || prev.body,
            ...(prev.originalHtml ? { originalHtml: prev.originalHtml } : {}),
          };
        });

        setSelectedId((prev) => {
          if (revealId && revealIndex !== null) return revealId;
          if (
            prev &&
            (options.preserveSelection || loadedEntries.some((r) => r.item.id === prev))
          ) {
            return prev;
          }
          return loadedEntries[0]?.item.id ?? null;
        });

        return { page: firstPage, loadedEntries };
      } catch (err) {
        if (requestSeqRef.current !== seq) return undefined;
        setCheckedIds([]);
        lastCheckedIdRef.current = null;
        setIsLoading(false);
        setErrorMessage(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        window.clearTimeout(timer);
        if (requestSeqRef.current === seq) setSelectionBusy(false);
      }
    },
    [backend, buildListQuery, queryKey],
  );

  const loadPage = useCallback(
    async (pageIdx: number): Promise<readonly ListEntry[]> => {
      if (!backend || pageIdx < 0) return [];
      const seq = activeListSeqRef.current;
      if (seq === 0 || requestSeqRef.current !== seq) return [];
      const offset = pageIdx * DEFAULT_LIST_PAGE_SIZE;
      if (offset >= totalCountRef.current) return [];

      if (loadedPagesRef.current.has(pageIdx)) {
        const cached: ListEntry[] = [];
        for (let i = 0; i < DEFAULT_LIST_PAGE_SIZE; i += 1) {
          const entry = entriesByIndexRef.current.get(offset + i);
          if (entry) cached.push(entry);
        }
        return cached;
      }

      const existing = inFlightPagesRef.current.get(pageIdx);
      if (existing) return existing;

      const req = backend
        .queryItemsPage(buildListQuery(offset, DEFAULT_LIST_PAGE_SIZE))
        .then((page) => {
          if (requestSeqRef.current !== seq || activeListSeqRef.current !== seq) {
            return [];
          }
          inFlightPagesRef.current.delete(pageIdx);
          loadedPagesRef.current.add(pageIdx);
          const merged = mergePageIntoIndexMap(entriesByIndexRef.current, page);
          entriesByIndexRef.current = merged;
          totalCountRef.current = page.totalCount;
          setTotalCount(page.totalCount);
          setQueryCompleteness(page.completeness);
          setProvisionalReason(page.provisionalReason ?? null);
          setEntriesByIndex(merged);
          return page.items;
        })
        .catch((err) => {
          if (requestSeqRef.current === seq) {
            inFlightPagesRef.current.delete(pageIdx);
            reportOperationError('一覧ページの読み込み', err);
          }
          return [];
        });

      inFlightPagesRef.current.set(pageIdx, req);
      return req;
    },
    [backend, buildListQuery, reportOperationError],
  );

  const ensureRangeLoaded = useCallback(
    (startIndex: number, endIndex: number) => {
      const total = totalCountRef.current;
      if (!backend || total <= 0) return;
      if (activeListSeqRef.current === 0 || requestSeqRef.current !== activeListSeqRef.current) {
        return;
      }
      const clampedStart = Math.max(0, Math.min(total - 1, startIndex));
      const clampedEnd = Math.max(clampedStart, Math.min(total - 1, endIndex));
      const startPage = Math.floor(clampedStart / DEFAULT_LIST_PAGE_SIZE);
      const endPage = Math.floor(clampedEnd / DEFAULT_LIST_PAGE_SIZE);
      visiblePageWindowRef.current = { startPage, endPage };

      const limitEnd = Math.min(endPage, startPage + MAX_CONCURRENT_RANGE_PAGES - 1);
      for (let pageIdx = startPage; pageIdx <= limitEnd; pageIdx += 1) {
        if (!loadedPagesRef.current.has(pageIdx) && !inFlightPagesRef.current.has(pageIdx)) {
          void loadPage(pageIdx);
        }
      }
    },
    [backend, loadPage],
  );

  // Undo entries and long-running mutations must refresh the current filter, not their captured one.
  const currentRefresh = useRef(refreshQuery);
  useEffect(() => {
    currentRefresh.current = refreshQuery;
    void refreshQuery({ refreshMeta: !hasLoadedMetaRef.current });
  }, [refreshQuery]);
  const refreshList = useCallback<typeof refreshQuery>(
    (options) => currentRefresh.current({ refreshMeta: true, ...options }),
    [],
  );

  const queryCompletenessRef = useRef<QueryCompleteness>(queryCompleteness);
  useEffect(() => {
    queryCompletenessRef.current = queryCompleteness;
  }, [queryCompleteness]);

  const applyIndexRebuildStatus = useCallback(
    (next: IndexRebuildStatus) => {
      const prev = prevRebuildRef.current;
      prevRebuildRef.current = { phase: next.phase, generation: next.generation };
      indexRebuildStatusRef.current = next;
      setIndexRebuildStatus(next);

      const wasActive = prev !== null && isIndexRebuildActive(prev.phase);
      const enteredPhaseB =
        (prev?.phase === 'queued' || prev?.phase === 'phase-a-meta') &&
        next.phase === 'phase-b-body';
      const settledReadyFromProvisional =
        next.phase === 'ready' && (wasActive || queryCompletenessRef.current === 'provisional');
      const settledFailed = next.phase === 'failed' && wasActive;

      if (enteredPhaseB) {
        void refreshList({ preserveSelection: true });
      } else if (settledReadyFromProvisional) {
        void refreshList({ preserveSelection: true });
        setStatusAnnouncement(
          next.degradedItems > 0
            ? `検索索引の再構築が完了しましたが、${next.degradedItems} 件を索引化できませんでした`
            : '検索索引の再構築が完了しました',
        );
      } else if (settledFailed) {
        void refreshList({ preserveSelection: true });
        setStatusAnnouncement('検索索引の再構築に失敗しました。再試行できます');
      }
    },
    [refreshList],
  );

  const syncIndexRebuildStatus = useCallback(async (): Promise<boolean> => {
    if (!backend) return true;
    const seq = ++rebuildSyncSeqRef.current;
    try {
      const next = await backend.getIndexRebuildStatus();
      if (rebuildSyncSeqRef.current !== seq) return true;
      rebuildSyncErrorCountRef.current = 0;
      applyIndexRebuildStatus(next);
      return true;
    } catch {
      if (rebuildSyncSeqRef.current !== seq) return true;
      // Never synthesize a backend `phase: 'failed'` rebuild state from a transient IPC read
      // error: doing so would display a false failure alert and encourage wiping a healthy index.
      // Keep the last known status and let bounded backoff retries re-sync cleanly.
      rebuildSyncErrorCountRef.current += 1;
      return false;
    }
  }, [applyIndexRebuildStatus, backend]);

  useEffect(() => {
    syncIndexRebuildRef.current = () => {
      void syncIndexRebuildStatus();
    };
  }, [syncIndexRebuildStatus]);

  // Initial status fetch once backend boots (zero timers when idle; bounded backoff only on IPC error).
  useEffect(() => {
    if (!backend) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    let attempts = 0;
    rebuildSyncErrorCountRef.current = 0;

    const run = () => {
      void syncIndexRebuildStatus().then((ok) => {
        if (cancelled || ok) return;
        if (indexRebuildStatusRef.current !== null) return;
        if (attempts >= INDEX_REBUILD_BOOT_MAX_RETRIES) return;
        attempts += 1;
        const delayMs = computeIndexRebuildPollDelayMs(attempts);
        retryTimer = window.setTimeout(() => {
          if (!cancelled) run();
        }, delayMs);
      });
    };

    run();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [backend, syncIndexRebuildStatus]);

  // Poll ONLY while a background Two-Phase rebuild is actively running (Slice 2D / TD-10).
  const isRebuildPolling =
    indexRebuildStatus !== null && isIndexRebuildActive(indexRebuildStatus.phase);
  useEffect(() => {
    if (!backend || !isRebuildPolling) return;
    let cancelled = false;
    let timer: number | null = null;

    const schedule = () => {
      const delayMs = computeIndexRebuildPollDelayMs(rebuildSyncErrorCountRef.current);
      timer = window.setTimeout(() => {
        if (cancelled) return;
        void syncIndexRebuildStatus().finally(() => {
          if (
            !cancelled &&
            indexRebuildStatusRef.current &&
            isIndexRebuildActive(indexRebuildStatusRef.current.phase)
          ) {
            schedule();
          }
        });
      }, delayMs);
    };

    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [backend, isRebuildPolling, syncIndexRebuildStatus]);

  const startIndexRebuild = useCallback(async () => {
    if (!backend) return;
    const seq = ++rebuildSyncSeqRef.current;
    const next = await backend.startIndexRebuild();
    if (rebuildSyncSeqRef.current !== seq) return;
    rebuildSyncErrorCountRef.current = 0;
    applyIndexRebuildStatus(next);
    if (next.phase === 'ready') {
      await refreshList({ preserveSelection: true });
      setStatusAnnouncement('検索索引を再構築しました');
    } else if (isIndexRebuildActive(next.phase)) {
      setStatusAnnouncement('検索索引の再構築を開始しました');
    }
  }, [applyIndexRebuildStatus, backend, refreshList]);

  const reloadSelectedDetail = useCallback(
    async (itemId: string) => {
      // A delayed reload fired for a non-selected item (e.g. a mutation of A completing
      // after the user moved on to B) must be a complete no-op: even incrementing the
      // sequence here would invalidate the current selection's in-flight request.
      if (!backend || selectedIdRef.current !== itemId) return;
      // REQ-DOC-01: every detail request is sequenced. On A -> B -> A navigations the
      // first (stale) load for A must never overwrite or error over the second load's
      // fresh result, so responses and failures are committed only when they are both
      // for the still-selected item AND the latest request issued.
      const requestSeq = ++detailRequestSeqRef.current;
      const isCurrentRequest = () =>
        selectedIdRef.current === itemId && detailRequestSeqRef.current === requestSeq;
      try {
        const [item, mks, note, html, children, links] = await Promise.all([
          backend.getItem(itemId),
          backend.getMarkers(itemId),
          backend.getNote(itemId),
          backend.getOriginalHtml(itemId),
          backend.getBundleChildren(itemId),
          backend.getItemLinks(itemId),
        ]);
        if (!isCurrentRequest()) return;
        if (!item) {
          throw new Error('選択されたアイテムが見つかりません');
        }
        const noteHash = hashTextDeterministic(note);
        selectedNoteBaseHashRef.current = noteHash;
        loadedDetailItemIdRef.current = itemId;
        setSelectedItem(item);
        setDetailErrorMessage(null);
        setSelectedMarkers(mks);
        setSelectedNote(note);
        setSelectedNoteBaseHash(noteHash);
        setSelectedLinks(links);
        setSelectedOriginalHtml(html);
        if (children.length > 0) {
          setBundleChildrenById((prev) => ({ ...prev, [itemId]: children }));
          const firstChild = children[0];
          setActiveBundleChild((prev) =>
            prev && prev.bundleId === itemId && children.some((c) => c.id === prev.childId)
              ? prev
              : firstChild
                ? { bundleId: itemId, childId: firstChild.id }
                : null,
          );
        } else {
          setActiveBundleChild(null);
        }
      } catch (err) {
        if (!isCurrentRequest()) return;
        if (loadedDetailItemIdRef.current !== itemId) {
          const emptyHash = hashTextDeterministic('');
          selectedNoteBaseHashRef.current = emptyHash;
          setSelectedItem(null);
          setSelectedMarkers([]);
          setSelectedNote('');
          setSelectedNoteBaseHash(emptyHash);
          setExternalNoteConflict(null);
          setSelectedLinks({ outgoing: [], backlinks: [] });
          setSelectedOriginalHtml(null);
          setActiveBundleChild(null);
        }
        setDetailErrorMessage(err instanceof Error ? err.message : String(err));
      }
    },
    [backend],
  );

  useEffect(() => {
    if (!backend || !selectedId) {
      const emptyHash = hashTextDeterministic('');
      selectedNoteBaseHashRef.current = emptyHash;
      loadedDetailItemIdRef.current = null;
      setSelectedItem(null);
      setDetailErrorMessage(null);
      setSelectedMarkers([]);
      setSelectedNote('');
      setSelectedNoteBaseHash(emptyHash);
      setExternalNoteConflict(null);
      setSelectedLinks({ outgoing: [], backlinks: [] });
      setSelectedOriginalHtml(null);
      setActiveBundleChild(null);
      setFocusedMarkerId(null);
      return;
    }
    // REQ-DOC-01: drop the previous item's annotations immediately — the fallback
    // `selectedListEntry.item` renders the newly selected item's body right away, so
    // leaving the old markers/note/links/html in place would display them against the
    // wrong article while the new detail is loading.
    loadedDetailItemIdRef.current = null;
    const staleHash = hashTextDeterministic('');
    selectedNoteBaseHashRef.current = staleHash;
    setSelectedItem(null);
    setDetailErrorMessage(null);
    setSelectedMarkers([]);
    setSelectedNote('');
    setSelectedNoteBaseHash(staleHash);
    setExternalNoteConflict(null);
    setSelectedLinks({ outgoing: [], backlinks: [] });
    setSelectedOriginalHtml(null);
    // Only drop the child selection of the PREVIOUS bundle. selectBundleChild() sets the
    // pair for the newly selected bundle in the same batch as the parent switch, and it
    // must survive this effect — otherwise a direct click on another bundle's child row
    // silently resets to the first child once the detail load completes.
    setActiveBundleChild((prev) => (prev && prev.bundleId === selectedId ? prev : null));
    setFocusedMarkerId(null);
    setImageZoom(100);
    void reloadSelectedDetail(selectedId);
  }, [backend, reloadSelectedDetail, selectedId]);

  // REQ-INSP-02 & REQ-DOC-03a: Auto-fallback outline tab on image/video and reset non-HTML view mode
  useEffect(() => {
    if (!selectedItem) return;
    const activeItem = selectedItem;
    if (
      (activeItem.format === 'image' || activeItem.format === 'video') &&
      inspectorTab === 'outline'
    ) {
      setInspectorTab('info');
    }
    if (activeItem.format !== 'html' && activeItem.format !== 'bundle' && docViewMode !== 'md') {
      setDocViewModeState('md');
    }
  }, [docViewMode, inspectorTab, selectedItem]);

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

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>): Promise<boolean> => {
      const previous = settingsRef.current;
      const next: AppSettings = { ...previous, ...patch };
      settingsRef.current = next;
      setSettings(next);
      if (!backend) return true;
      try {
        const saved = await backend.saveAppSettings(next);
        settingsRef.current = saved;
        setSettings(saved);
        return true;
      } catch {
        // Rolled back silently: callers with their own surface (the settings dialog)
        // report through it, and chrome-level callers (theme toggles) report through the
        // operation error banner — exactly one notification per failure (Slice 1D).
        settingsRef.current = previous;
        setSettings(previous);
        return false;
      }
    },
    [backend],
  );

  const reportFailedSettingsSave = useCallback(
    (saved: Promise<boolean>) => {
      void saved
        .then((ok) => {
          if (!ok) reportOperationError('設定保存', new Error('保存できませんでした'));
        })
        .catch(() => {
          // updateSettings never rejects by contract — swallow defensively.
        });
    },
    [reportOperationError],
  );

  const setTheme = useCallback(
    (nextTheme: ThemeMode) => {
      reportFailedSettingsSave(updateSettings({ theme: nextTheme }));
    },
    [updateSettings, reportFailedSettingsSave],
  );

  const toggleTheme = useCallback(() => {
    const nextTheme: ThemeMode = settingsRef.current.theme === 'Dark' ? 'Light' : 'Dark';
    reportFailedSettingsSave(updateSettings({ theme: nextTheme }));
  }, [updateSettings, reportFailedSettingsSave]);

  const setNav = useCallback((nextNav: NavFilter) => {
    checkSeqRef.current += 1;
    setNavState(nextNav);
    setNavDrawerOpen(false);
    setMobilePane('list');
    setCheckedIds([]);
    lastCheckedIdRef.current = null;
  }, []);

  const createCollection = useCallback(
    async (name: string, parentId?: string | null) => {
      if (!backend) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const created = await backend.createCollection(trimmed, parentId ?? null);
      await refreshList();
      setStatusAnnouncement(`コレクションを作成しました: ${created.name}`);
    },
    [backend, refreshList],
  );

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

  const docViewModeRef = useRef<DocViewMode>(docViewMode);
  useEffect(() => {
    docViewModeRef.current = docViewMode;
  }, [docViewMode]);
  const setDocViewMode = useCallback((mode: DocViewMode) => {
    const prev = docViewModeRef.current;
    if (prev === mode) return;
    docViewModeRef.current = mode;
    setDocViewModeState(mode);
    // REQ-DOC-03a: entering Split auto-collapses right inspector (can be re-opened independently).
    // Re-selecting the active mode must not collapse it again (it may have been re-opened manually).
    if (prev !== 'split' && mode === 'split') {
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

  const setPdfCurrentPage = useCallback((page: number) => {
    setPdfCurrentPageState((prev) => (prev === page ? prev : page));
  }, []);

  const jumpToPdfPage = useCallback((page: number) => {
    pdfJumpSeqRef.current += 1;
    setPdfJumpTarget({ page, seq: pdfJumpSeqRef.current });
  }, []);

  const setEpubCurrentChapter = useCallback((chapter: number) => {
    setEpubCurrentChapterState((prev) => (prev === chapter ? prev : chapter));
  }, []);

  const jumpToEpubChapter = useCallback(
    (chapter: number, opts?: { fragment?: string | null; focusMarkerId?: string | null }) => {
      epubJumpSeqRef.current += 1;
      setEpubJumpTarget({
        chapter,
        seq: epubJumpSeqRef.current,
        fragment: opts?.fragment ?? null,
        focusMarkerId: opts?.focusMarkerId ?? null,
      });
    },
    [],
  );

  // Every selection change — list auto-selection, reveal, keyboard navigation, manual
  // clicks alike — funnels through this render-time adjustment (the React-endorsed
  // pattern for derived state): page cursor and pending jump belong to the previously
  // open document and can never leak into the next one, not even for one render.
  const [prevDocSelectedId, setPrevDocSelectedId] = useState<string | null>(null);
  if (prevDocSelectedId !== selectedId) {
    setPrevDocSelectedId(selectedId);
    setPdfCurrentPageState(1);
    setPdfJumpTarget(null);
    setEpubCurrentChapterState(1);
    setEpubJumpTarget(null);
  }

  const getOriginalBinary = useCallback(
    async (itemId: string): Promise<Uint8Array | null> => {
      if (!backend?.getOriginalBinary) return null;
      try {
        return await backend.getOriginalBinary(itemId);
      } catch {
        // Missing or unreadable original payloads must never break the viewer — the
        // surface falls back to extracted text + placeholder (REQ-DOC-03d contract).
        return null;
      }
    },
    [backend],
  );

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
    relativeNavSeqRef.current += 1;
    setSelectedId(id);
    if (openMobileDoc) setMobilePane('doc');
  }, []);

  const openIngestedItem = useCallback(
    (openMobileDoc = false) => {
      if (!ingestNotice) return;
      pendingRevealRef.current = ingestNotice.itemId;
      clearAllFilters();
      relativeNavSeqRef.current += 1;
      if (openMobileDoc) setMobilePane('doc');
    },
    [clearAllFilters, ingestNotice],
  );

  const dismissIngestNotice = useCallback(() => {
    setIngestNotice(null);
  }, []);

  const selectRelative = useCallback(
    (delta: -1 | 1) => {
      const total = totalCountRef.current;
      if (total <= 0) return;

      let currentIndex = -1;
      const curId = selectedIdRef.current;
      if (curId) {
        for (const [idx, entry] of entriesByIndexRef.current) {
          if (entry.item.id === curId) {
            currentIndex = idx;
            break;
          }
        }
      }

      const nextIdx = currentIndex < 0 ? 0 : Math.max(0, Math.min(total - 1, currentIndex + delta));
      const direct = entriesByIndexRef.current.get(nextIdx);
      if (direct) {
        relativeNavSeqRef.current += 1;
        setSelectedId(direct.item.id);
        return;
      }

      // Crossing into an unloaded page boundary: load that page on demand and commit only
      // if neither the list query nor another selection action superseded this navigation.
      const navSeq = ++relativeNavSeqRef.current;
      const listSeq = activeListSeqRef.current;
      const targetPage = Math.floor(nextIdx / DEFAULT_LIST_PAGE_SIZE);
      void loadPage(targetPage).then(() => {
        if (
          requestSeqRef.current !== listSeq ||
          activeListSeqRef.current !== listSeq ||
          relativeNavSeqRef.current !== navSeq
        ) {
          return;
        }
        const loaded = entriesByIndexRef.current.get(nextIdx);
        if (loaded) {
          setSelectedId(loaded.item.id);
        }
      });
    },
    [loadPage],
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
      // ADR-06: capture the direction of this MANUAL transition — if it moves the
      // currently viewed item from read back to unread, automatic marking must not
      // re-fire for the rest of this viewing session.
      const before = await backend.getItem(id);
      await backend.toggleRead(id);
      if (before && !before.unread && id === selectedIdRef.current) {
        autoReadSuppressedIdRef.current = id;
      }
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

  // ADR-06 — idempotent automatic read marking. Unlike `toggleRead` this is
  // strictly one-way: it acts only when the item is STILL unread and untrashed at
  // fire time (validated against the backend, never a stale snapshot), so timer /
  // scroll-end races can never flip an item back to unread. Fires no undo entry —
  // automatic transitions must not spam the undo stack.
  const markReadAuto = useCallback(
    async (itemId: string) => {
      if (!backend) return;
      const item = await backend.getItem(itemId);
      // Async-race guard: the getItem await above yields — selection or even the
      // backend itself may have moved on meanwhile. Automatic marking is scoped
      // to the actively viewed item, so a stale completion must die quietly.
      if (selectedIdRef.current !== itemId || backendRef.current !== backend) return;
      if (!item?.unread || item.trashedAt) return;
      await backend.setItemsRead([itemId], false);
      await refreshList();
    },
    [backend, refreshList],
  );

  // ADR-06 — the single fire-time gate shared by both triggers (dwell timer and
  // scroll-end). Every condition is re-evaluated at fire time, never at schedule
  // time: master switch, manual-unread suppression, modal layers (settings /
  // palette / action sheets — anything with an aria-modal dialog), background
  // tabs, and the narrow list-only view. Trash state and the unread precondition
  // are re-validated inside `markReadAuto` itself.
  const requestAutoMarkRead = useCallback(
    (itemId: string) => {
      const s = settingsRef.current;
      if (!s.autoMarkRead) return;
      if (autoReadSuppressedIdRef.current === itemId) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // The narrow tier is `window.innerWidth < 900` (App.tsx getViewportTier) — the
      // controller has no viewport prop, so measure at fire time instead of trusting
      // a potentially stale closure. List-only view means the article is not open.
      if (
        typeof window !== 'undefined' &&
        window.innerWidth < 900 &&
        mobilePaneRef.current === 'list'
      )
        return;
      // Modal detection covers BOTH controller-owned layers (settings / palette /
      // import / patch / purge — the SettingsDialog is a NATIVE <dialog> carrying
      // neither role nor aria-modal, so DOM queries alone can never see it) and
      // DOM-only layers (ActionSheet / full-mode BottomSheet). Native open dialogs
      // surface as `dialog[open]`; React-managed sheets as aria-modal true.
      const domModalOpen =
        typeof document !== 'undefined' &&
        document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') !== null;
      if (controllerModalOpenRef.current || domModalOpen) {
        // A fire blocked by a modal must not be lost: controller-owned modals re-arm
        // the dwell through `dwellBlocked`, but DOM-only layers are invisible to
        // React state — schedule one re-check chain so the fire lands after close.
        scheduleAutoReadRetryRef.current?.(itemId);
        return;
      }
      void markReadAuto(itemId);
    },
    [markReadAuto],
  );

  // ADR-06 — the retry chain for modal-blocked fires. Exactly one chain exists at
  // a time; every iteration re-enters the full fire-time gate, so the chain dies
  // by itself when the master switch flips off, suppression engages, the article
  // is abandoned, or the backend switches. Re-arming never happens in those cases
  // because the re-entered gate simply returns without scheduling anything.
  useEffect(() => {
    scheduleAutoReadRetryRef.current = (itemId: string) => {
      if (autoReadRetryTimerRef.current !== null) return;
      autoReadRetryTimerRef.current = setTimeout(() => {
        autoReadRetryTimerRef.current = null;
        if (selectedIdRef.current !== itemId) return;
        if (backendRef.current !== backend) return;
        requestAutoMarkRead(itemId);
      }, 500);
    };
    return () => {
      scheduleAutoReadRetryRef.current = null;
      if (autoReadRetryTimerRef.current !== null) {
        clearTimeout(autoReadRetryTimerRef.current);
        autoReadRetryTimerRef.current = null;
      }
    };
  }, [backend, requestAutoMarkRead]);

  // ADR-06 dwell trigger — selecting an item arms the timer; switching articles,
  // unmounting, or flipping the master switch off cancels it through the effect
  // cleanup, so a pending timer can never land on a previously closed article.
  // Fire-time gating inside `requestAutoMarkRead` re-validates every抑止条件.
  useEffect(() => {
    if (!backend || !selectedId || !settings.autoMarkRead || dwellBlocked) return;
    const delayMs = clampAutoMarkReadDelaySec(settings.autoMarkReadDelaySec) * 1000;
    const targetId = selectedId;
    const timer = setTimeout(() => {
      requestAutoMarkRead(targetId);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    backend,
    selectedId,
    settings.autoMarkRead,
    settings.autoMarkReadDelaySec,
    requestAutoMarkRead,
    dwellBlocked,
  ]);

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

  const updateMarkerAnchor = useCallback(
    async (itemId: string, markerId: string, anchor: string) => {
      if (!backend) return;
      const existing = await backend.getMarkers(itemId);
      const prev = existing.find((m) => m.id === markerId);
      if (!prev) return;
      if ((prev.anchor ?? '') === anchor) return;

      const updated: Marker = { ...prev, anchor };
      await backend.upsertMarker(updated);
      pushUndo({
        label: 'アンカー再指定',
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
    async (itemId: string, markdown: string, options: SaveNoteOptions = {}): Promise<boolean> => {
      if (!backend) return false;
      try {
        const trimmed = markdown.trim();
        if (selectedIdRef.current === itemId) {
          const extCheck = await backend.checkExternalNoteChange(
            itemId,
            selectedNoteBaseHashRef.current,
          );
          if (extCheck.changed && extCheck.diskNote.trim() !== trimmed) {
            setExternalNoteConflict({
              itemId,
              externalNote: extCheck.diskNote,
              viewerDraft: trimmed,
            });
            setStatusAnnouncement('外部エディターとのメモ競合を検知しました');
            return false;
          }
        }
        const prevNote = options.previousNote ?? (await backend.getNote(itemId));
        await backend.saveNote(itemId, trimmed);
        const nextHash = hashTextDeterministic(trimmed);
        if (selectedIdRef.current === itemId) {
          selectedNoteBaseHashRef.current = nextHash;
          setSelectedNote(trimmed);
          setSelectedNoteBaseHash(nextHash);
          setExternalNoteConflict(null);
        }
        if (options.recordUndo && prevNote.trim() !== trimmed) {
          pushUndo({
            label: 'メモ編集',
            undo: async () => {
              await backend.saveNote(itemId, prevNote);
              const prevHash = hashTextDeterministic(prevNote);
              if (selectedIdRef.current === itemId) {
                selectedNoteBaseHashRef.current = prevHash;
                setSelectedNote(prevNote);
                setSelectedNoteBaseHash(prevHash);
              }
              await refreshList();
            },
          });
        }
        await refreshList();
        return true;
      } catch (err) {
        reportOperationError('メモ保存', err);
        return false;
      }
    },
    [backend, pushUndo, refreshList, reportOperationError],
  );

  const loadBundleChildren = useCallback(
    async (bundleId: string): Promise<readonly BundleChild[]> => {
      if (!backend) return [];
      const children = await backend.getBundleChildren(bundleId);
      setBundleChildrenById((prev) => ({ ...prev, [bundleId]: children }));
      return children;
    },
    [backend],
  );

  const setBundleExpanded = useCallback(
    async (bundleId: string, open: boolean) => {
      if (open) {
        await loadBundleChildren(bundleId);
        setExpandedBundleIds((prev) => (prev.includes(bundleId) ? prev : [...prev, bundleId]));
      } else {
        setExpandedBundleIds((prev) => prev.filter((id) => id !== bundleId));
      }
    },
    [loadBundleChildren],
  );

  const toggleBundleExpand = useCallback(
    async (bundleId: string) => {
      const isOpen = expandedBundleIds.includes(bundleId);
      await setBundleExpanded(bundleId, !isOpen);
    },
    [expandedBundleIds, setBundleExpanded],
  );

  const selectBundleChild = useCallback(
    (bundleId: string, childId: string, openMobileDoc = false) => {
      relativeNavSeqRef.current += 1;
      setSelectedId(bundleId);
      setActiveBundleChild({ bundleId, childId });
      if (openMobileDoc) setMobilePane('doc');
    },
    [],
  );

  const reorderBundleChildren = useCallback(
    async (bundleId: string, nextChildIds: readonly string[]) => {
      if (!backend) return;
      const prevChildren =
        bundleChildrenById[bundleId] ?? (await backend.getBundleChildren(bundleId));
      const prevOrder = prevChildren.map((c) => c.id);
      if (
        prevOrder.length === nextChildIds.length &&
        prevOrder.every((id, idx) => id === nextChildIds[idx])
      ) {
        return;
      }

      const reordered = await backend.reorderBundleChildren(bundleId, nextChildIds);
      setBundleChildrenById((prev) => ({ ...prev, [bundleId]: reordered }));
      pushUndo({
        label: 'バンドルページ並び替え',
        undo: async () => {
          const restored = await backend.reorderBundleChildren(bundleId, prevOrder);
          setBundleChildrenById((prev) => ({ ...prev, [bundleId]: restored }));
        },
      });
      setStatusAnnouncement('バンドルページの順序を更新しました');
    },
    [backend, bundleChildrenById, pushUndo],
  );

  const checkRange = useCallback(
    async (endpoints?: readonly [string, string]) => {
      if (!backend) return;
      const generation = activeListSeqRef.current;
      const seq = ++checkSeqRef.current;
      const current = () => generation === requestSeqRef.current && seq === checkSeqRef.current;
      if (!current()) return;
      pendingRangeRef.current = seq;
      setSelectionBusy(true);
      try {
        let start = 0;
        let end = totalCountRef.current - 1;
        if (endpoints) {
          const [from, to] = await backend.findItemPositionsInQuery(buildListQuery(0), endpoints);
          if (!current()) return;
          if (from == null || to == null) throw new Error('選択範囲が変わりました');
          start = Math.min(from, to);
          end = Math.max(from, to);
        }
        const limit = end - start + 1;
        const range = await backend.queryItemIds(buildListQuery(start, limit));
        if (!current()) return;
        const ids = new Set(range);
        if (range.length !== limit || ids.size !== limit || endpoints?.some((id) => !ids.has(id)))
          throw new Error('選択範囲が変わりました');
        setCheckedIds((prev) => (endpoints ? [...new Set([...prev, ...ids])] : [...ids]));
        lastCheckedIdRef.current = endpoints?.[1] ?? null;
      } finally {
        if (pendingRangeRef.current === seq) {
          pendingRangeRef.current = null;
          setSelectionBusy(false);
        }
      }
    },
    [backend, buildListQuery],
  );

  const toggleCheckItem = useCallback(
    async (id: string, opts?: { shift?: boolean }) => {
      if (opts?.shift && lastCheckedIdRef.current)
        return checkRange([lastCheckedIdRef.current, id]);
      checkSeqRef.current += 1;
      setCheckedIds((prev) => toggleInList(prev, id));
      lastCheckedIdRef.current = id;
    },
    [checkRange],
  );

  const clearChecked = useCallback(() => {
    checkSeqRef.current += 1;
    setCheckedIds([]);
    lastCheckedIdRef.current = null;
  }, []);

  const selectAllChecked = useCallback(async () => {
    if (checkedIds.length === totalCountRef.current) return clearChecked();
    await checkRange();
  }, [checkedIds, clearChecked, checkRange]);

  const requireStableSelection = useCallback(() => {
    if (pendingRangeRef.current !== null || requestSeqRef.current !== activeListSeqRef.current)
      throw new Error('一覧または選択範囲を更新中です');
  }, []);

  const selectionItems = useCallback(
    async (ids: readonly string[], order: 'input' | 'list' = 'input') => {
      requireStableSelection();
      if (!backend) throw new Error('一覧が読み込まれていません');
      const generation = requestSeqRef.current;
      const seq = checkSeqRef.current;
      if (order === 'list') {
        const positions = await selectionPositions(
          backend,
          buildListQuery(0),
          ids,
          totalCountRef.current,
        );
        const ordered = ids.map((id, i) => {
          const index = positions[i];
          if (index == null) throw new Error('選択対象が変わりました');
          return { id, index };
        });
        ids = ordered.sort((a, b) => a.index - b.index).map((row) => row.id);
      }
      const items = await selectionBatches(ids, (batch) => backend.getItemsByIds(batch));
      if (
        generation !== requestSeqRef.current ||
        seq !== checkSeqRef.current ||
        items.some((item, i) => item.id !== ids[i] || Boolean(item.trashedAt) !== (nav === 'trash'))
      ) {
        throw new Error('選択対象が変わりました');
      }
      return items;
    },
    [backend, nav, requireStableSelection, buildListQuery],
  );

  const bulkCreateBundle = useCallback(
    async (title?: string) => {
      if (!backend) return;
      const eligible = (await selectionItems(checkedIds, 'list'))
        .filter((item) => item.format !== 'bundle')
        .map((item) => item.id);
      if (eligible.length < 2) throw new Error('バンドル以外の項目を2件以上選択してください');

      const created = await backend.createBundle(eligible, title);
      if (!created) return;
      const children = await backend.getBundleChildren(created.id);
      setBundleChildrenById((prev) => ({ ...prev, [created.id]: children }));
      setExpandedBundleIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
      setCheckedIds([]);
      lastCheckedIdRef.current = null;
      await refreshList();
      setSelectedId(created.id);
      const firstCreatedChild = children[0];
      setActiveBundleChild(
        firstCreatedChild ? { bundleId: created.id, childId: firstCreatedChild.id } : null,
      );
      setStatusAnnouncement(`バンドルを作成しました: ${created.title}`);
    },
    [backend, checkedIds, selectionItems, refreshList],
  );

  const bulkAddTag = useCallback(
    async (tag: string) => {
      if (!backend || checkedIds.length === 0) return;
      const cleaned = tag.trim();
      if (!cleaned) return;

      // Match removeTagFromItems: SQLite NOCASE folds ASCII only, Memory uses Unicode.
      const tagKey =
        backend.capabilities().runtime === 'tauri'
          ? (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
          : (value: string) => value.toLowerCase();
      const folded = tagKey(cleaned);
      const addedOnly = (await selectionItems(checkedIds))
        .filter((item) => !item.tags.some((t) => tagKey(t) === folded))
        .map((item) => item.id);

      if (addedOnly.length > 0) {
        await backend.addTagToItems(addedOnly, cleaned);
        pushUndo({
          label: `タグ #${cleaned} を追加`,
          undo: async () => {
            await backend.removeTagFromItems(addedOnly, cleaned);
            await refreshList();
          },
        });
      }
      await refreshList();
      setStatusAnnouncement(`#${cleaned} を ${addedOnly.length} 件に追加しました`);
    },
    [backend, checkedIds, selectionItems, pushUndo, refreshList],
  );

  const bulkMoveCollection = useCallback(
    async (collectionNameOrId: string) => {
      if (!backend || checkedIds.length === 0) return;
      const targets = [...checkedIds];
      const prevMap = (await selectionItems(targets)).map(({ id, collection }) => ({
        id,
        collection,
      }));

      await backend.moveItemsToCollection(targets, collectionNameOrId);
      pushUndo({
        label: 'コレクション移動',
        undo: async () => {
          const byCol = new Map<string, string[]>();
          for (const prev of prevMap) {
            const list = byCol.get(prev.collection) ?? [];
            list.push(prev.id);
            byCol.set(prev.collection, list);
          }
          for (const [col, ids] of byCol) {
            await backend.moveItemsToCollection(ids, col);
          }
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`${targets.length} 件を移動しました`);
    },
    [backend, checkedIds, selectionItems, pushUndo, refreshList],
  );

  const bulkToggleRead = useCallback(async () => {
    if (!backend || checkedIds.length === 0) return;
    const targets = [...checkedIds];
    const matched = await selectionItems(targets);
    if (matched.length === 0) return;

    const prevStates = matched.map(({ id, unread }) => ({ id, unread }));
    const nextUnread = !matched.some((item) => item.unread);
    await backend.setItemsRead(targets, nextUnread);
    pushUndo({
      label: nextUnread ? '一括未読化' : '一括既読化',
      undo: async () => {
        const unreadIds = prevStates.filter((s) => s.unread).map((s) => s.id);
        const readIds = prevStates.filter((s) => !s.unread).map((s) => s.id);
        if (unreadIds.length > 0) await backend.setItemsRead(unreadIds, true);
        if (readIds.length > 0) await backend.setItemsRead(readIds, false);
        await refreshList();
      },
    });
    await refreshList();
    setStatusAnnouncement(`${targets.length} 件を${nextUnread ? '未読' : '既読'}にしました`);
  }, [backend, checkedIds, selectionItems, pushUndo, refreshList]);

  const trashItems = useCallback(
    async (ids: readonly string[]) => {
      if (!backend || ids.length === 0) return;
      requireStableSelection();
      const targets = [...ids];
      await backend.trashItems(targets);
      const removed = new Set(targets);
      setCheckedIds((prev) => prev.filter((id) => !removed.has(id)));
      pushUndo({
        label: 'ゴミ箱へ移動',
        undo: async () => {
          await backend.restoreItems(targets);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`${targets.length} 件をゴミ箱へ移動しました`);
    },
    [backend, pushUndo, refreshList, requireStableSelection],
  );

  const restoreItems = useCallback(
    async (ids: readonly string[]) => {
      if (!backend || ids.length === 0) return;
      requireStableSelection();
      const targets = [...ids];
      await backend.restoreItems(targets);
      const removed = new Set(targets);
      setCheckedIds((prev) => prev.filter((id) => !removed.has(id)));
      pushUndo({
        label: 'ゴミ箱から復元',
        undo: async () => {
          await backend.trashItems(targets);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`${targets.length} 件を復元しました`);
    },
    [backend, pushUndo, refreshList, requireStableSelection],
  );

  const requestPurgeItems = useCallback(
    async (ids: readonly string[]) => {
      if (ids.length === 0 || nav !== 'trash') return;
      setPurgeDialogItems(await selectionItems(ids));
    },
    [selectionItems, nav],
  );

  const cancelPurge = useCallback(() => {
    setPurgeDialogItems(null);
  }, []);

  const confirmPurgeItems = useCallback(async () => {
    if (!backend || !purgeDialogItems || purgeDialogItems.length === 0) return;
    const targets = purgeDialogItems.map((it) => it.id);
    await backend.purgeItems(targets);
    setPurgeDialogItems(null);
    setCheckedIds([]);
    lastCheckedIdRef.current = null;
    // REQ-KBD-02: Permanent purge clears the Undo stack
    clearUndoHistory();
    await refreshList();
    setStatusAnnouncement(`${targets.length} 件を完全削除しました`);
  }, [backend, clearUndoHistory, purgeDialogItems, refreshList]);

  const exportPatch = useCallback(async (): Promise<WebclipPatch | null> => {
    if (!backend) return null;
    return backend.exportPatch();
  }, [backend]);

  const importPatchJson = useCallback(
    async (rawJson: string): Promise<PatchApplyReport> => {
      if (!backend) {
        throw new Error('バックエンドが初期化されていません');
      }
      const patch = parseWebclipPatch(rawJson);
      const report = await backend.applyPatch(patch);
      setLastPatchReport(report);
      await refreshList();
      if (selectedIdRef.current) {
        await reloadSelectedDetail(selectedIdRef.current);
      }
      const conflictText =
        report.conflicts.length > 0 ? `（競合退避 ${report.conflicts.length} 件）` : '';
      setStatusAnnouncement(`差分パッチを適用しました（${report.appliedItems} 件）${conflictText}`);
      return report;
    },
    [backend, refreshList, reloadSelectedDetail],
  );

  const openInfoTagFocus = useCallback(() => {
    setInspectorTab('info');
    setFocusTagInputSeq((prev) => prev + 1);
  }, []);

  const findLoadedItemById = useCallback((itemId: string): ClipItem | undefined => {
    for (const entry of entriesByIndexRef.current.values()) {
      if (entry.item.id === itemId) return entry.item;
    }
    return undefined;
  }, []);

  const addItemTag = useCallback(
    async (itemId: string, tag: string) => {
      if (!backend) return;
      const cleaned = tag.trim().replace(/^#/, '');
      if (!cleaned) return;
      const current =
        findLoadedItemById(itemId) ?? (selectedItem?.id === itemId ? selectedItem : undefined);
      if (current?.tags.includes(cleaned)) return;

      await backend.addTagToItems([itemId], cleaned);
      pushUndo({
        label: `タグ #${cleaned} を追加`,
        undo: async () => {
          await backend.removeTagFromItems([itemId], cleaned);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`タグ #${cleaned} を追加しました`);
    },
    [backend, findLoadedItemById, pushUndo, refreshList, selectedItem],
  );

  const removeItemTag = useCallback(
    async (itemId: string, tag: string) => {
      if (!backend) return;
      const cleaned = tag.trim().replace(/^#/, '');
      if (!cleaned) return;

      await backend.removeTagFromItems([itemId], cleaned);
      pushUndo({
        label: `タグ #${cleaned} を削除`,
        undo: async () => {
          await backend.addTagToItems([itemId], cleaned);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`タグ #${cleaned} を削除しました`);
    },
    [backend, pushUndo, refreshList],
  );

  const moveItemCollection = useCallback(
    async (itemId: string, collectionNameOrId: string) => {
      if (!backend) return;
      const current =
        findLoadedItemById(itemId) ?? (selectedItem?.id === itemId ? selectedItem : undefined);
      const prevCol = current?.collection;
      if (!prevCol || prevCol === collectionNameOrId) return;

      await backend.moveItemsToCollection([itemId], collectionNameOrId);
      pushUndo({
        label: 'コレクション変更',
        undo: async () => {
          await backend.moveItemsToCollection([itemId], prevCol);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement(`コレクションを ${collectionNameOrId} に変更しました`);
    },
    [backend, findLoadedItemById, pushUndo, refreshList, selectedItem],
  );

  const updateItemUrl = useCallback(
    async (itemId: string, nextUrl: string) => {
      if (!backend) return;
      const trimmed = nextUrl.trim();
      const current =
        findLoadedItemById(itemId) ?? (selectedItem?.id === itemId ? selectedItem : undefined);
      const prevUrl = current?.url ?? '';
      if (!trimmed || trimmed === prevUrl) return;

      await backend.updateItemUrl(itemId, trimmed);
      pushUndo({
        label: 'URL 編集',
        undo: async () => {
          await backend.updateItemUrl(itemId, prevUrl);
          await refreshList();
        },
      });
      await refreshList();
      setStatusAnnouncement('URL を更新しました');
    },
    [backend, findLoadedItemById, pushUndo, refreshList, selectedItem],
  );

  const addItemLink = useCallback(
    async (sourceId: string, targetId: string) => {
      if (!backend || sourceId === targetId) return;
      const updated = await backend.addItemLink(sourceId, targetId);
      if (selectedIdRef.current === sourceId) {
        setSelectedLinks(updated);
      }
      pushUndo({
        label: 'リンクを追加',
        undo: async () => {
          const reverted = await backend.removeItemLink(sourceId, targetId);
          if (selectedIdRef.current === sourceId) {
            setSelectedLinks(reverted);
          } else if (selectedIdRef.current) {
            await reloadSelectedDetail(selectedIdRef.current);
          }
        },
      });
      setStatusAnnouncement('リンクを追加しました');
    },
    [backend, pushUndo, reloadSelectedDetail],
  );

  const removeItemLink = useCallback(
    async (sourceId: string, targetId: string) => {
      if (!backend) return;
      const updated = await backend.removeItemLink(sourceId, targetId);
      if (selectedIdRef.current === sourceId) {
        setSelectedLinks(updated);
      }
      pushUndo({
        label: 'リンクを解除',
        undo: async () => {
          const restored = await backend.addItemLink(sourceId, targetId);
          if (selectedIdRef.current === sourceId) {
            setSelectedLinks(restored);
          } else if (selectedIdRef.current) {
            await reloadSelectedDetail(selectedIdRef.current);
          }
        },
      });
      setStatusAnnouncement('リンクを解除しました');
    },
    [backend, pushUndo, reloadSelectedDetail],
  );

  const ingestClip = useCallback(
    async (input: IngestClipInput): Promise<IngestClipResult | null> => {
      if (!backend) return null;
      const result = await backend.ingestClip(input);
      if (result.status === 'created' || result.status === 'updated') {
        const refreshed = await refreshList({ preserveSelection: true, revealId: result.item.id });
        if (!refreshed) return result;
        const visibleInCurrentList = refreshed.loadedEntries.some(
          (row) => row.item.id === result.item.id,
        );
        const verb = result.status === 'created' ? '取り込みました' : '本文を更新しました';
        const warn = result.warning ? `（${result.warning}）` : '';
        await reloadSelectedDetail(result.item.id);
        if (visibleInCurrentList) {
          setIngestNotice(null);
          setStatusAnnouncement(`${result.item.title} を${verb}${warn}`);
        } else {
          setIngestNotice({
            itemId: result.item.id,
            title: result.item.title,
            status: result.status,
          });
          setStatusAnnouncement(
            `${result.item.title} を${verb}${warn}。現在の絞り込み対象外のため選択は保持しました`,
          );
        }
      }
      return result;
    },
    [backend, refreshList, reloadSelectedDetail],
  );

  // Slice 1B: thin pass-throughs for the ingest probe/stage/discard lifecycle. Errors are
  // surfaced by the import dialog itself, so these are intentionally not guard-wrapped.
  const checkDuplicateClip = useCallback(
    async (url: string) => {
      if (!backend) return null;
      const item = await backend.checkDuplicateClip(url);
      if (!item) return null;
      return { item, canonicalUrl: normalizeCanonicalUrl(url) };
    },
    [backend],
  );

  const stageClipAsset = useCallback(
    async (data: Blob): Promise<string | null> => {
      if (!backend) return null;
      return backend.stageClipAsset(data);
    },
    [backend],
  );

  const discardClipAsset = useCallback(
    async (token: string): Promise<void> => {
      if (!backend) return;
      await backend.discardClipAsset(token);
    },
    [backend],
  );

  const checkExternalNoteChange = useCallback(
    async (itemId: string, viewerDraft: string, isDirty: boolean) => {
      if (!backend) return;
      const check = await backend.checkExternalNoteChange(itemId, selectedNoteBaseHashRef.current);
      if (!check.changed) return;
      if (selectedIdRef.current !== itemId) return;

      if (!isDirty) {
        selectedNoteBaseHashRef.current = check.diskHash;
        setSelectedNote(check.diskNote);
        setSelectedNoteBaseHash(check.diskHash);
        setExternalNoteConflict(null);
        await refreshList();
        setStatusAnnouncement('外部エディターでの変更を再読込しました');
      } else {
        setExternalNoteConflict({
          itemId,
          externalNote: check.diskNote,
          viewerDraft,
        });
        setStatusAnnouncement('外部エディターとのメモ競合を検知しました');
      }
    },
    [backend, refreshList],
  );

  const resolveExternalConflict = useCallback(
    async (resolution: ConflictResolution) => {
      if (!backend || !externalNoteConflict) return;
      const { itemId, viewerDraft } = externalNoteConflict;
      const resolved = await backend.resolveNoteConflict(itemId, viewerDraft, resolution);
      selectedNoteBaseHashRef.current = resolved.activeHash;
      setExternalNoteConflict(null);
      if (selectedIdRef.current === itemId) {
        setSelectedNote(resolved.activeNote);
        setSelectedNoteBaseHash(resolved.activeHash);
      }
      await refreshList();
      setStatusAnnouncement(`メモ競合を解決しました（退避: ${resolved.conflictFile}）`);
    },
    [backend, externalNoteConflict, refreshList],
  );

  const dismissExternalConflict = useCallback(() => {
    setExternalNoteConflict(null);
  }, []);

  const exportBackup = useCallback(async (): Promise<BackupResult | null> => {
    if (!backend) return null;
    const result = await backend.exportBackup();
    setLastBackup(result);
    setStatusAnnouncement(`バックアップを書き出しました: ${result.destination}`);
    return result;
  }, [backend]);

  const clearCache = useCallback(async () => {
    if (!backend) return;
    await backend.clearCache();
    setStatusAnnouncement('キャッシュを削除しました');
  }, [backend]);

  const openExternalEditor = useCallback(
    async (itemId: string, kind: 'note' | 'quotation') => {
      if (!backend) return;
      try {
        const opened = await backend.openInExternalEditor(itemId, kind);
        setStatusAnnouncement(`外部エディターで開きました: ${opened}`);
      } catch (err) {
        reportOperationError('外部エディター起動', err);
      }
    },
    [backend, reportOperationError],
  );

  const revealInFinder = useCallback(
    async (itemId: string) => {
      if (!backend) return;
      try {
        const revealed = await backend.revealInFileManager(itemId);
        setStatusAnnouncement(`ファイルマネージャーで表示しました: ${revealed}`);
      } catch (err) {
        reportOperationError('ファイルマネージャー表示', err);
      }
    },
    [backend, reportOperationError],
  );

  const undo = useCallback(async () => {
    // REQ-KBD-02/03: the entry is committed out of the stack ONLY after its undo write
    // succeeds. Peeking instead of popping keeps failed undos retryable, the in-flight
    // lock prevents double execution of the same entry, and removal by id stays correct
    // even when new entries were pushed while the undo write was in flight.
    if (undoInFlightRef.current) return;
    const entry = undoStackRef.current.entries[undoStackRef.current.entries.length - 1];
    if (!entry) return;
    undoInFlightRef.current = true;
    try {
      await entry.undo();
      undoStackRef.current = {
        entries: undoStackRef.current.entries.filter((candidate) => candidate.id !== entry.id),
      };
      setUndoCount(undoStackRef.current.entries.length);
      setStatusAnnouncement(`元に戻しました: ${entry.label}`);
    } finally {
      undoInFlightRef.current = false;
    }
  }, []);

  const retry = useCallback(() => {
    void refreshList();
  }, [refreshList]);

  const retryDetail = useCallback(async () => {
    // REQ-DOC-01: the detail error band's retry re-issues the detail load for the
    // current selection only — it never revives a previously selected item.
    const itemId = selectedIdRef.current;
    if (!itemId) return;
    await reloadSelectedDetail(itemId);
  }, [reloadSelectedDetail]);

  const capabilities = useMemo(() => backend?.capabilities() ?? null, [backend]);

  const actions = useMemo<ViewerActions>(
    () => ({
      cycleLeftStage,
      setLeftStage,
      setNavDrawerOpen,
      toggleNavDrawer,
      setMobilePane,
      setPaneWidth,
      resetPaneWidths,
      toggleTheme,
      setTheme,
      updateSettings,
      setSystemFonts,
      openLocalFolder,
      closeLocalFolder,
      loadSystemFonts,
      setSettingsOpen,
      setImportDialogOpen,
      setNav,
      createCollection: guardVoidAction('コレクション作成', createCollection, reportOperationError),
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
      openInfoTagFocus,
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
      ensureRangeLoaded,
      openIngestedItem,
      dismissIngestNotice,
      toggleBundleExpand: guardVoidAction(
        'バンドル展開切替',
        toggleBundleExpand,
        reportOperationError,
      ),
      setBundleExpanded: guardVoidAction(
        'バンドル展開状態変更',
        setBundleExpanded,
        reportOperationError,
      ),
      selectBundleChild,
      reorderBundleChildren: guardVoidAction(
        'バンドル順序変更',
        reorderBundleChildren,
        reportOperationError,
      ),
      toggleCheckItem: guardVoidAction('範囲選択', toggleCheckItem, reportOperationError),
      selectAllChecked: guardVoidAction('全選択', selectAllChecked, reportOperationError),
      searchLinkCandidates,
      clearChecked,
      bulkCreateBundle: guardVoidAction('バンドル作成', bulkCreateBundle, reportOperationError),
      bulkAddTag: guardVoidAction('一括タグ追加', bulkAddTag, reportOperationError),
      bulkMoveCollection: guardVoidAction(
        '一括コレクション移動',
        bulkMoveCollection,
        reportOperationError,
      ),
      bulkToggleRead: guardVoidAction('一括既読切替', bulkToggleRead, reportOperationError),
      addItemTag: guardVoidAction('タグ追加', addItemTag, reportOperationError),
      removeItemTag: guardVoidAction('タグ削除', removeItemTag, reportOperationError),
      moveItemCollection: guardVoidAction(
        'コレクション変更',
        moveItemCollection,
        reportOperationError,
      ),
      updateItemUrl: guardVoidAction('URL 更新', updateItemUrl, reportOperationError),
      addItemLink: guardVoidAction('リンク追加', addItemLink, reportOperationError),
      removeItemLink: guardVoidAction('リンク解除', removeItemLink, reportOperationError),
      ingestClip,
      checkDuplicateClip,
      stageClipAsset,
      discardClipAsset,
      trashItems: guardVoidAction('ゴミ箱への移動', trashItems, reportOperationError),
      restoreItems: guardVoidAction('ゴミ箱からの復元', restoreItems, reportOperationError),
      requestPurgeItems: guardVoidAction('完全削除の準備', requestPurgeItems, reportOperationError),
      cancelPurge,
      confirmPurgeItems: guardVoidAction('完全削除', confirmPurgeItems, reportOperationError),
      setPatchDialogOpen,
      exportPatch: guardResultAction('差分パッチ書き出し', exportPatch, reportOperationError, null),
      importPatchJson,
      toggleFav: guardVoidAction('お気に入り切替', toggleFav, reportOperationError),
      toggleRead: guardVoidAction('既読切替', toggleRead, reportOperationError),
      requestAutoMarkRead,
      createMarker: guardResultAction('マーカー作成', createMarker, reportOperationError, null),
      updateMarkerColor: guardVoidAction('引用色変更', updateMarkerColor, reportOperationError),
      updateMarkerAnchor: guardVoidAction(
        'アンカー再指定',
        updateMarkerAnchor,
        reportOperationError,
      ),
      getOriginalBinary,
      setPdfCurrentPage,
      jumpToPdfPage,
      setEpubCurrentChapter,
      jumpToEpubChapter,
      updateMarkerNote: guardVoidAction('引用メモ保存', updateMarkerNote, reportOperationError),
      deleteMarker: guardVoidAction('引用削除', deleteMarker, reportOperationError),
      deleteAllMarkers: guardVoidAction('引用の一括削除', deleteAllMarkers, reportOperationError),
      saveNote,
      checkExternalNoteChange: guardVoidAction(
        '外部メモ変更確認',
        checkExternalNoteChange,
        reportOperationError,
      ),
      resolveExternalConflict: guardVoidAction(
        'メモ競合解決',
        resolveExternalConflict,
        reportOperationError,
      ),
      dismissExternalConflict,
      exportBackup,
      clearCache,
      startIndexRebuild: guardVoidAction(
        '検索索引の再構築',
        startIndexRebuild,
        reportOperationError,
      ),
      openExternalEditor,
      revealInFinder,
      undo: guardVoidAction('操作の取り消し', undo, reportOperationError),
      clearUndoHistory,
      announce,
      dismissOperationError,
      retry,
      retryDetail,
    }),
    [
      addItemLink,
      addItemTag,
      adjustImageZoom,
      getOriginalBinary,
      jumpToPdfPage,
      setEpubCurrentChapter,
      jumpToEpubChapter,
      setPdfCurrentPage,
      updateMarkerAnchor,
      announce,
      bulkAddTag,
      bulkCreateBundle,
      bulkMoveCollection,
      bulkToggleRead,
      cancelPurge,
      checkDuplicateClip,
      checkExternalNoteChange,
      clearAllFilters,
      clearCache,
      clearChecked,
      clearColorFilters,
      clearFormatFilters,
      clearSearch,
      clearTagFilters,
      clearUndoHistory,
      commitSearch,
      confirmPurgeItems,
      createCollection,
      createMarker,
      cycleLeftStage,
      deleteAllMarkers,
      deleteMarker,
      discardClipAsset,
      dismissExternalConflict,
      dismissIngestNotice,
      dismissOperationError,
      ensureRangeLoaded,
      exportBackup,
      exportPatch,
      focusMarker,
      importPatchJson,
      ingestClip,
      moveItemCollection,
      openExternalEditor,
      openInfoTagFocus,
      openIngestedItem,
      removeItemLink,
      removeItemTag,
      removeSearchChip,
      reorderBundleChildren,
      reportOperationError,
      requestPurgeItems,
      resetImageZoom,
      resetPaneWidths,
      resolveExternalConflict,
      restoreItems,
      retry,
      retryDetail,
      revealInFinder,
      saveNote,
      searchLinkCandidates,
      selectAllChecked,
      selectBundleChild,
      selectItem,
      selectRelative,
      setBundleExpanded,
      setDocViewMode,
      setNav,
      setPaneWidth,
      setSearchInput,
      setTheme,
      stageClipAsset,
      startIndexRebuild,
      toggleBundleExpand,
      toggleCheckItem,
      toggleColorFilter,
      toggleFav,
      toggleFormatFilter,
      toggleInspectorTab,
      toggleNavDrawer,
      toggleRead,
      requestAutoMarkRead,
      toggleTagFilter,
      toggleTheme,
      trashItems,
      undo,
      updateItemUrl,
      updateMarkerColor,
      updateMarkerNote,
      updateSettings,
      setSystemFonts,
      openLocalFolder,
      closeLocalFolder,
      loadSystemFonts,
    ],
  );

  return {
    state: {
      ready: backend !== null && navCounts !== null,
      isLoading,
      errorMessage,
      detailErrorMessage,
      operationError,
      capabilities,
      workspaceFolderName,
      theme,
      settings,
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
      focusTagInputSeq,
      imageZoom,
      pdfCurrentPage,
      pdfJumpTarget,
      epubCurrentChapter,
      epubJumpTarget,
      filterFormats,
      filterTags,
      filterColors,
      paletteOpen,
      settingsOpen,
      importDialogOpen,
      collections,
      knownTags,
      navCounts,
      entries,
      entriesByIndex,
      revealRow,
      totalCount,
      queryCompleteness,
      provisionalReason,
      indexRebuildStatus,
      selectedId,
      selectedItem,
      ingestNotice,
      selectedMarkers,
      selectedNote,
      selectedNoteBaseHash,
      externalNoteConflict,
      selectedLinks,
      selectedOriginalHtml,
      focusedMarkerId,
      expandedBundleIds,
      bundleChildrenById,
      activeBundleChildId: activeBundleChild?.childId ?? null,
      checkedIds,
      selectionBusy,
      purgeDialogItems,
      patchDialogOpen,
      lastPatchReport,
      lastBackup,
      undoCount,
      statusAnnouncement,
      systemFonts,
    },
    actions,
  };
}
