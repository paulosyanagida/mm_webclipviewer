/**
 * REQ-DUAL-03c / ADR-16 — Slice 3.2A read-only `FsWorkspaceBackend` (runtime `singlehtml-fs`).
 *
 * Reads an existing Desktop workspace folder directly through File System Access handles:
 * `catalog.jsonl` schema v1.1 metadata + `workspace-state.json` schema v1 mutable-state mirror
 * + companion Markdown (`<stem>_note.md` / `<stem>_quotation.md` in TD-12 canonical and
 * pre-TD-12 compatibility locations). Content indexing runs in the background so connecting
 * a large folder stays fast; queries report `body-index-pending` until it completes.
 *
 * Slice 3.2A is read-only: every persistent mutation rejects with an explicit error instead
 * of silently dropping user intent. Original binaries are served as temporary ObjectURLs
 * only — never persisted to IndexedDB — and revoked on item switch / `dispose()`.
 */
import { isWebCanonicalUrl, normalizeCanonicalUrl } from '../../core/ingest/ingestLogic';
import { parseQuotationMarkdown, stripNoteDiskHeader } from '../../core/markdown/companion';
import { hashTextDeterministic } from '../../core/patch/patchMerge';
import type { BackendPort } from '../../core/ports/backend';
import {
  activeItemsOf,
  computeNavCounts,
  type InMemoryQueryModel,
  listQueryCacheKey,
  matchQueryEntries,
  searchLinkCandidatesInModel,
} from '../../core/query/inMemoryQuery';
import {
  buildNormalizedSearchFields,
  type NormalizedClipSearchFields,
} from '../../core/query/search';
import {
  type AppSettings,
  type BackupResult,
  type BundleChild,
  type ClipItem,
  type CollectionNode,
  DEFAULT_LIST_PAGE_SIZE,
  type ExternalNoteChange,
  type IndexRebuildStatus,
  type IngestClipInput,
  type IngestClipResult,
  type ItemLinksData,
  type ListEntry,
  type ListQuery,
  type Marker,
  type NavCounts,
  type PatchApplyReport,
  type RuntimeCapabilities,
  type WebclipPatch,
} from '../../core/types/clip';
import { loadStoredSettings, persistStoredSettings } from '../memory/memoryBackend';
import { parseCatalogJsonl, wireToBundleChildren, wireToClipItem } from './catalogRead';
import {
  readBinaryFile,
  readTextFile,
  resolveCoverImageRelPath,
  splitSafeRelativePath,
} from './fsPath';
import type { FsDirectoryHandleLite } from './fsTypes';
import {
  DEFAULT_WORKSPACE_COLLECTIONS,
  parseWorkspaceState,
  resolveCollectionName,
  type WorkspaceItemStateWire,
} from './workspaceState';

const READ_ONLY_MESSAGE =
  'Workspace mode は Slice 3.2A 時点では読取専用です（書込み・取込は 3.2B で有効化されます）';

/** Binary originals probed per format, in likelihood order (fail-closed: misses are cheap). */
const IMAGE_ORIGINAL_CANDIDATES = [
  'original.png',
  'original.jpg',
  'original.jpeg',
  'original.webp',
  'original.gif',
  'original.avif',
  'original.svg',
] as const;

function readOnlyError(): Error {
  return new Error(READ_ONLY_MESSAGE);
}

/** Per-item lazily-loaded content caches shared by the index pass and detail reads. */
interface ItemContentCache {
  body?: string | null;
  note?: string;
  markers?: readonly Marker[];
  originalHtml?: string | null;
}

export class FsWorkspaceBackend implements BackendPort {
  readonly folderName: string;
  private readonly root: FsDirectoryHandleLite;
  private items: ClipItem[];
  private readonly itemsById: Map<string, ClipItem>;
  private readonly collections: readonly CollectionNode[];
  private readonly links: Set<string>;
  private readonly bundleChildren: Map<string, readonly BundleChild[]>;
  private readonly contentCache = new Map<string, ItemContentCache>();
  private readonly objectUrls = new Map<string, string>();
  private readonly queryCache: Map<string, readonly ListEntry[]> = new Map();
  private readonly searchFieldsCache: Map<string, NormalizedClipSearchFields> = new Map();
  private activeImageRequestSeq = 0;
  private indexingComplete = false;
  private bodyIndexedCount = 0;
  private disposed = false;
  private settings: AppSettings;
  private readonly indexPromise: Promise<void>;

  private constructor(
    root: FsDirectoryHandleLite,
    items: ClipItem[],
    collections: readonly CollectionNode[],
    links: readonly (readonly [string, string])[],
    bundleChildren: Map<string, readonly BundleChild[]>,
  ) {
    this.root = root;
    this.folderName = root.name;
    this.items = items;
    this.itemsById = new Map(items.map((i) => [i.id, i]));
    this.collections = collections;
    this.links = new Set(links.map(([s, t]) => `${s}\t${t}`));
    this.bundleChildren = bundleChildren;
    this.settings = loadStoredSettings();
    this.indexPromise = this.buildContentIndex();
  }

  /**
   * Connects to a workspace folder: reads `catalog.jsonl` + `workspace-state.json`, then
   * kicks off background content indexing. Never throws for missing optional files — a
   * pre-existing Desktop folder without the state mirror must load losslessly (ADR-16).
   */
  static async connect(root: FsDirectoryHandleLite): Promise<FsWorkspaceBackend> {
    const catalogText = await readTextFile(root, 'catalog.jsonl');
    if (catalogText === null) {
      throw new Error(
        'catalog.jsonl が見つかりません。Webclip ワークスペースフォルダーを選択してください',
      );
    }
    const { records } = parseCatalogJsonl(catalogText);

    const stateText = await readTextFile(root, 'workspace-state.json');
    const state = stateText !== null ? parseWorkspaceState(stateText) : null;
    const itemStates = state?.items ?? new Map<string, WorkspaceItemStateWire>();
    const collections = state?.collections ?? DEFAULT_WORKSPACE_COLLECTIONS;
    const itemLinks = state?.itemLinks ?? [];

    const collectionNames = state?.collectionNames ?? new Map([['unsorted', '未分類']]);
    // Duplicate catalog ids collapse last-write-wins: `items` and `itemsById` must never
    // disagree about which record an id carries (a hand-edited or concurrently appended
    // catalog can otherwise resurrect stale metadata depending on the read path).
    const itemsByIdOrdered = new Map<string, ClipItem>();
    const bundleChildren = new Map<string, readonly BundleChild[]>();
    for (const rec of records) {
      const itemState = itemStates.get(rec.id);
      itemsByIdOrdered.set(
        rec.id,
        wireToClipItem(rec, {
          ...itemState,
          collection: resolveCollectionName(itemState, collectionNames),
        }),
      );
      if (rec.format === 'bundle') {
        bundleChildren.set(rec.id, wireToBundleChildren(rec.id, rec.children));
      }
    }
    const items: ClipItem[] = [...itemsByIdOrdered.values()];

    return new FsWorkspaceBackend(root, items, collections, itemLinks, bundleChildren);
  }

  /** Revokes every outstanding ObjectURL and stops further indexing work. */
  dispose(): void {
    this.disposed = true;
    for (const url of this.objectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.objectUrls.clear();
    this.queryCache.clear();
    this.searchFieldsCache.clear();
    this.contentCache.clear();
  }

  /**
   * Query-cache invalidation (Fix: cached results must never outlive the content they
   * were computed from). Read-only items never mutate after their first content load,
   * so invalidation is a one-time event per item — chunk-wise during indexing, then
   * never again in steady state.
   */
  private invalidateQueryCaches(itemId?: string): void {
    this.queryCache.clear();
    if (itemId) {
      this.searchFieldsCache.delete(itemId);
    } else {
      this.searchFieldsCache.clear();
    }
  }

  private getSearchFields(
    item: ClipItem,
    itemMarkers: readonly Marker[],
    note: string,
  ): NormalizedClipSearchFields {
    const cached = this.searchFieldsCache.get(item.id);
    if (cached) return cached;
    const built = buildNormalizedSearchFields(item, itemMarkers, note);
    this.searchFieldsCache.set(item.id, built);
    return built;
  }

  /** Shared query-result memoization — identical keying to MemoryBackend (30k contract). */
  private matchingEntries(query: ListQuery): readonly ListEntry[] {
    const cacheKey = listQueryCacheKey(query);
    const cached = this.queryCache.get(cacheKey);
    if (cached) return cached;
    const sorted = matchQueryEntries(this.queryModel(), query);
    if (this.queryCache.size >= 8) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey !== undefined) this.queryCache.delete(oldestKey);
    }
    this.queryCache.set(cacheKey, sorted);
    return sorted;
  }

  private queryModel(): InMemoryQueryModel {
    return {
      items: this.items,
      collections: this.collections,
      markersFor: (itemId) => this.contentCache.get(itemId)?.markers ?? [],
      noteFor: (itemId) => this.contentCache.get(itemId)?.note ?? '',
      searchFieldsFor: (item, itemMarkers, note) => this.getSearchFields(item, itemMarkers, note),
    };
  }

  private cacheFor(itemId: string): ItemContentCache {
    let cache = this.contentCache.get(itemId);
    if (!cache) {
      cache = {};
      this.contentCache.set(itemId, cache);
    }
    return cache;
  }

  /**
   * Companion Markdown locations (ADR-16 / TD-12):
   * - normal clips live inside `clips/.../<id>-<stem>/` next to the original;
   * - link-only notes live in `notes/<id>/`, quotations canonically in `quotes/<id>/`
   *   with the pre-TD-12 `notes/<id>/` location as a compatibility fallback.
   */
  private companionRelPaths(item: ClipItem, kind: 'note' | 'quotation'): readonly string[] {
    const stem = item.fileStem ?? item.id;
    const fileName = `${stem}_${kind}.md`;
    const isLinkOnly = item.linkOnly === true || !item.path;
    if (!isLinkOnly) {
      return [`${item.path}${fileName}`];
    }
    if (kind === 'note') {
      return [`notes/${item.id}/${fileName}`];
    }
    return [`quotes/${item.id}/${fileName}`, `notes/${item.id}/${fileName}`];
  }

  private async readCompanion(item: ClipItem, kind: 'note' | 'quotation'): Promise<string | null> {
    for (const rel of this.companionRelPaths(item, kind)) {
      if (!splitSafeRelativePath(rel)) continue;
      const text = await readTextFile(this.root, rel);
      if (text !== null) return text;
    }
    return null;
  }

  private async readArticleBody(item: ClipItem): Promise<string | null> {
    if (!item.path || !splitSafeRelativePath(item.path)) return null;
    return readTextFile(this.root, `${item.path}article.md`);
  }

  /** Background content indexing: article bodies + companion Markdown, in yielding chunks. */
  private async buildContentIndex(): Promise<void> {
    const CHUNK = 8;
    for (let i = 0; i < this.items.length; i += CHUNK) {
      if (this.disposed) return;
      const chunk = this.items.slice(i, i + CHUNK);
      await Promise.all(
        chunk.map(async (item) => {
          await this.ensureItemContent(item.id);
        }),
      );
      this.bodyIndexedCount = Math.min(i + CHUNK, this.items.length);
      // Yield to the event loop so large folders never block first paint.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (this.disposed) return;
    // Reflect indexed bodies into the item objects so list search sees them.
    this.items = this.items.map((item) => {
      const body = this.contentCache.get(item.id)?.body;
      return body ? { ...item, body } : item;
    });
    this.itemsById.clear();
    for (const item of this.items) this.itemsById.set(item.id, item);
    // Bodies just materialized into the items array wholesale — drop every derived cache.
    this.invalidateQueryCaches();
    this.indexingComplete = true;
  }

  /** Loads body + companions for one item once, caching the result for both paths. */
  private async ensureItemContent(itemId: string): Promise<ItemContentCache | null> {
    const item = this.itemsById.get(itemId);
    if (!item) return null;
    const cache = this.cacheFor(itemId);
    const jobs: Promise<void>[] = [];
    if (cache.body === undefined) {
      jobs.push(
        this.readArticleBody(item).then((body) => {
          cache.body = body ?? '';
        }),
      );
    }
    if (cache.note === undefined) {
      jobs.push(
        this.readCompanion(item, 'note').then((raw) => {
          cache.note = raw !== null ? stripNoteDiskHeader(raw) : '';
        }),
      );
    }
    if (cache.markers === undefined) {
      jobs.push(
        this.readCompanion(item, 'quotation').then((raw) => {
          cache.markers = raw !== null ? parseQuotationMarkdown(itemId, raw) : [];
        }),
      );
    }
    try {
      await Promise.all(jobs);
    } finally {
      if (jobs.length > 0) {
        // Fresh content changes what searches can hit — cached normalized fields and
        // query results computed from the pre-load state are no longer trustworthy.
        // This must run even when a read rejects: sibling jobs may already have
        // materialized their fields into the cache.
        this.invalidateQueryCaches(itemId);
      }
    }
    return cache;
  }

  capabilities(): RuntimeCapabilities {
    return {
      runtime: 'singlehtml-fs',
      canRevealInFileManager: false,
      canOpenExternalEditor: false,
      canWatchFilesystem: false,
      canSyncRaindrop: false,
      canExportSingleHtml: false,
      canOpenLocalFolder: true,
      canImportSnapshot: false,
    };
  }

  async listCollections(): Promise<readonly CollectionNode[]> {
    return this.collections;
  }

  async listKnownTags(): Promise<readonly string[]> {
    const set = new Set<string>();
    for (const item of activeItemsOf(this.queryModel())) {
      for (const tag of item.tags) set.add(tag);
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  async getNavCounts(): Promise<NavCounts> {
    return computeNavCounts(this.queryModel());
  }

  private completeness(): {
    readonly completeness: 'final' | 'provisional';
    readonly provisionalReason?: 'body-index-pending';
  } {
    return this.indexingComplete
      ? { completeness: 'final' }
      : { completeness: 'provisional', provisionalReason: 'body-index-pending' };
  }

  async queryItemsPage(query: ListQuery) {
    const sorted = this.matchingEntries(query);
    const totalCount = sorted.length;
    const offset = Math.max(0, query.offset ?? 0);
    const limit = query.limit !== undefined ? Math.max(0, query.limit) : DEFAULT_LIST_PAGE_SIZE;
    const items = limit === 0 ? [] : sorted.slice(offset, offset + limit);
    return {
      items,
      totalCount,
      offset,
      limit,
      hasMore: offset + items.length < totalCount,
      ...this.completeness(),
    };
  }

  async queryItemIds(query: ListQuery) {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? DEFAULT_LIST_PAGE_SIZE;
    return this.matchingEntries(query)
      .slice(offset, offset + limit)
      .map((e) => e.item.id);
  }

  async findItemPositionsInQuery(query: ListQuery, ids: readonly string[]) {
    const byId = new Map(this.matchingEntries(query).map((entry, i) => [entry.item.id, i]));
    return ids.map((id) => byId.get(id) ?? null);
  }

  async getItemsByIds(ids: readonly string[]) {
    const wanted = new Set(ids);
    if (wanted.size !== ids.length) throw new Error('Duplicate selection');
    return ids.map((id) => {
      const item = this.itemsById.get(id);
      if (!item) throw new Error('Missing selection');
      const { originalHtml: _originalHtml, ...metadata } = item;
      return { ...metadata, body: '' };
    });
  }

  async searchLinkCandidates(sourceId: string, text: string) {
    return searchLinkCandidatesInModel(this.queryModel(), this.links, sourceId, text);
  }

  async getItem(id: string): Promise<ClipItem | null> {
    const item = this.itemsById.get(id);
    if (!item) return null;
    // Item-switch release (ADR-16): original ObjectURLs belong to the currently viewed item;
    // navigating away revokes them so large binaries never accumulate in memory.
    for (const [otherId, url] of this.objectUrls) {
      if (otherId !== id) {
        URL.revokeObjectURL(url);
        this.objectUrls.delete(otherId);
      }
    }
    const cache = await this.ensureItemContent(id);
    const body = cache?.body ?? item.body;
    let result: ClipItem = body && body !== item.body ? { ...item, body } : { ...item };

    // Image originals: vend a temporary ObjectURL for direct display (ADR-16 — the binary
    // itself never enters IndexedDB; URLs are revoked on item switch and dispose()).
    if (item.format === 'image') {
      const url = await this.imageObjectUrl(item);
      if (url) result = { ...result, coverUrl: url };
    } else {
      // Selecting a non-image item also supersedes any in-flight image read: without this
      // bump a stale completion could register a blob for an item nobody is viewing.
      this.activeImageRequestSeq += 1;
    }
    return result;
  }

  /** Locates the original binary for an image item and returns a tracked ObjectURL. */
  private async imageObjectUrl(item: ClipItem): Promise<string | null> {
    if (!item.path || !splitSafeRelativePath(item.path)) return null;
    // Generation guard (race fix): every new request invalidates in-flight older reads.
    // A stale completion must neither revoke the live item's URL nor register its own.
    const seq = ++this.activeImageRequestSeq;
    const cached = this.objectUrls.get(item.id);
    if (cached) return cached;

    let file: File | null = null;
    for (const candidate of IMAGE_ORIGINAL_CANDIDATES) {
      file = await readBinaryFile(this.root, `${item.path}${candidate}`);
      if (file) break;
    }
    if (!file && item.coverPath) {
      // Cover paths follow the Slice 1F-1 ownership rules: clip-relative names resolve
      // inside the owning clip; workspace-relative paths must stay within it. Anything
      // reaching outside (other clips, workspace-state.json, traversal) is refused.
      const coverRel = resolveCoverImageRelPath(item.path, item.coverPath);
      if (coverRel && splitSafeRelativePath(coverRel)) {
        file = await readBinaryFile(this.root, coverRel);
      }
    }
    if (!file) return null;
    if (seq !== this.activeImageRequestSeq || this.disposed) {
      // Superseded while reading — touch nothing: no revocation, no new URL, no leak.
      return null;
    }

    // Item-switch release: only the most recently requested item keeps its URLs alive.
    for (const [otherId, url] of this.objectUrls) {
      if (otherId !== item.id) {
        URL.revokeObjectURL(url);
        this.objectUrls.delete(otherId);
      }
    }
    const url = URL.createObjectURL(file);
    this.objectUrls.set(item.id, url);
    return url;
  }

  async getOriginalHtml(itemId: string): Promise<string | null> {
    const item = this.itemsById.get(itemId);
    if (!item) return null;
    const cache = this.cacheFor(itemId);
    if (cache.originalHtml !== undefined) return cache.originalHtml;
    let html: string | null = null;
    if (
      (item.format === 'html' || item.format === 'bundle') &&
      item.path &&
      splitSafeRelativePath(item.path)
    ) {
      html = await readTextFile(this.root, `${item.path}original.html`);
    }
    cache.originalHtml = html;
    return html;
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    const cache = await this.ensureItemContent(itemId);
    return [...(cache?.markers ?? [])].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
  }

  async getNote(itemId: string): Promise<string> {
    const cache = await this.ensureItemContent(itemId);
    return cache?.note ?? '';
  }

  async getItemLinks(itemId: string): Promise<ItemLinksData> {
    const refFor = (id: string) => {
      const item = this.itemsById.get(id);
      return item ? { id: item.id, title: item.title, host: item.host, format: item.format } : null;
    };
    const outgoing = [];
    const backlinks = [];
    for (const key of this.links) {
      const sep = key.indexOf('\t');
      const source = key.slice(0, sep);
      const target = key.slice(sep + 1);
      if (source === itemId) {
        const ref = refFor(target);
        if (ref) outgoing.push(ref);
      }
      if (target === itemId) {
        const ref = refFor(source);
        if (ref) backlinks.push(ref);
      }
    }
    return { outgoing, backlinks };
  }

  async getBundleChildren(bundleId: string): Promise<readonly BundleChild[]> {
    const children = [...(this.bundleChildren.get(bundleId) ?? [])].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
    );
    // Child pages render from their stored HTML — read lazily per expansion, fail-closed.
    return Promise.all(
      children.map(async (child) => {
        if (!splitSafeRelativePath(child.fileRelPath)) return child;
        const html = await readTextFile(this.root, child.fileRelPath);
        return html !== null ? { ...child, originalHtml: html } : child;
      }),
    );
  }

  async checkDuplicateClip(url: string): Promise<ClipItem | null> {
    // Duplicate detection is a read — same canonical-URL semantics as the memory backend.
    const canonicalUrl = normalizeCanonicalUrl(url);
    if (!canonicalUrl || !isWebCanonicalUrl(canonicalUrl)) return null;
    return (
      this.items.find((it) => !it.trashedAt && normalizeCanonicalUrl(it.url) === canonicalUrl) ??
      null
    );
  }

  async exportPatch(): Promise<WebclipPatch> {
    // Read-only sessions cannot diverge from the workspace, so the honest diff is empty.
    return {
      schema: 1,
      exportedAt: new Date().toISOString(),
      baseSnapshotAt: new Date().toISOString(),
      sourceRuntime: 'singlehtml-fs',
      items: [],
      outOfScope: { newItems: 0, contentItems: 0, removedItems: 0, structureChanges: 0 },
    };
  }

  async getAppSettings(): Promise<AppSettings> {
    return this.settings;
  }

  async saveAppSettings(settings: AppSettings): Promise<AppSettings> {
    this.settings = settings;
    persistStoredSettings(settings);
    return this.settings;
  }

  async getIndexRebuildStatus(): Promise<IndexRebuildStatus> {
    // The content index rides the existing Two-Phase rebuild channel (Slice 2D): while the
    // background pass runs the controller keeps polling and refreshes the list the moment
    // the phase settles to `ready`, so provisional search results never stay stale.
    const total = this.items.length;
    const done = this.indexingComplete;
    return {
      phase: done ? 'ready' : 'phase-b-body',
      generation: 0,
      totalItems: total,
      metaIndexed: total,
      bodyIndexed: done ? total : this.bodyIndexedCount,
      degradedItems: 0,
      canRetry: false,
    };
  }

  async checkExternalNoteChange(
    itemId: string,
    lastKnownHash: string,
  ): Promise<ExternalNoteChange> {
    const diskNote = await this.getNote(itemId);
    const diskHash = hashTextDeterministic(diskNote);
    return {
      itemId,
      diskNote,
      diskHash,
      changed: diskHash !== lastKnownHash,
    };
  }

  async clearCache(): Promise<void> {
    // No reconstructable cache exists in Slice 3.2A — nothing to clear, honestly a no-op.
  }

  // ---- Slice 3.2A read-only boundary: every persistent mutation fails explicitly. ----

  async createCollection(_name: string, _parentId?: string | null): Promise<never> {
    throw readOnlyError();
  }

  async addItemLink(_sourceId: string, _targetId: string): Promise<never> {
    throw readOnlyError();
  }

  async removeItemLink(_sourceId: string, _targetId: string): Promise<never> {
    throw readOnlyError();
  }

  async updateItemUrl(_itemId: string, _url: string): Promise<never> {
    throw readOnlyError();
  }

  async ingestClip(_input: IngestClipInput): Promise<IngestClipResult> {
    throw readOnlyError();
  }

  async stageClipAsset(_data: Blob): Promise<never> {
    throw readOnlyError();
  }

  async discardClipAsset(_token: string): Promise<never> {
    throw readOnlyError();
  }

  async reorderBundleChildren(_bundleId: string, _orderedIds: readonly string[]): Promise<never> {
    throw readOnlyError();
  }

  async createBundle(_itemIds: readonly string[], _title?: string): Promise<never> {
    throw readOnlyError();
  }

  async toggleFav(_id: string): Promise<never> {
    throw readOnlyError();
  }

  async toggleRead(_id: string): Promise<never> {
    throw readOnlyError();
  }

  async setItemsRead(_ids: readonly string[], _unread: boolean): Promise<never> {
    throw readOnlyError();
  }

  async addTagToItems(_ids: readonly string[], _tag: string): Promise<never> {
    throw readOnlyError();
  }

  async removeTagFromItems(_ids: readonly string[], _tag: string): Promise<never> {
    throw readOnlyError();
  }

  async moveItemsToCollection(
    _ids: readonly string[],
    _collectionNameOrId: string,
  ): Promise<never> {
    throw readOnlyError();
  }

  async trashItems(_ids: readonly string[]): Promise<never> {
    throw readOnlyError();
  }

  async restoreItems(_ids: readonly string[]): Promise<never> {
    throw readOnlyError();
  }

  async purgeItems(_ids: readonly string[]): Promise<never> {
    throw readOnlyError();
  }

  async saveNote(_itemId: string, _markdown: string): Promise<never> {
    throw readOnlyError();
  }

  async resolveNoteConflict(
    _itemId: string,
    _resolution: 'keep_external' | 'keep_viewer',
    _viewerNote?: string,
  ): Promise<never> {
    throw readOnlyError();
  }

  async upsertMarker(_marker: Marker): Promise<never> {
    throw readOnlyError();
  }

  async deleteMarker(_itemId: string, _markerId: string): Promise<never> {
    throw readOnlyError();
  }

  async replaceMarkers(_itemId: string, _markers: readonly Marker[]): Promise<never> {
    throw readOnlyError();
  }

  async applyPatch(_patch: WebclipPatch): Promise<PatchApplyReport> {
    throw readOnlyError();
  }

  async exportBackup(): Promise<BackupResult> {
    // Backup export is a READ-side snapshot, not a workspace mutation — implement it
    // honestly. Content must be complete before serializing, so settle the background
    // index first; a partial snapshot would silently drop markers/notes the user has.
    await this.whenIndexed();
    if (this.disposed) throw readOnlyError();
    const createdAt = new Date().toISOString();
    const notesObj: Record<string, string> = {};
    const markersFlat: Marker[] = [];
    for (const item of this.items) {
      const cache = this.contentCache.get(item.id);
      if (cache?.note) notesObj[item.id] = cache.note;
      if (cache?.markers) markersFlat.push(...cache.markers);
    }
    const bundleChildrenObj: Record<string, readonly BundleChild[]> = {};
    for (const bundleId of this.bundleChildren.keys()) {
      // Include child page HTML so the snapshot is a faithful content copy.
      bundleChildrenObj[bundleId] = await this.getBundleChildren(bundleId);
    }
    const linksArr: [string, string][] = [...this.links].map((pair) => {
      const [s, t] = pair.split('\t');
      return [s ?? '', t ?? ''];
    });
    const snapshot = {
      schema: 1 as const,
      exportedAt: createdAt,
      collections: this.collections,
      items: this.items,
      bundleChildren: bundleChildrenObj,
      links: linksArr,
      markers: markersFlat,
      notes: notesObj,
    };
    const snapshotJson = JSON.stringify(snapshot, null, 2);
    const stamp = createdAt.slice(0, 10).replace(/-/g, '');
    return {
      destination: `mm-webclipviewer-backup-${stamp}.json`,
      sizeBytes: new TextEncoder().encode(snapshotJson).length,
      createdAt,
      snapshotJson,
    };
  }

  async startIndexRebuild(): Promise<IndexRebuildStatus> {
    throw readOnlyError();
  }

  async openInExternalEditor(_itemId: string, _kind: 'note' | 'quotation'): Promise<never> {
    throw readOnlyError();
  }

  async revealInFileManager(_itemId: string): Promise<never> {
    throw readOnlyError();
  }

  /** Test/diagnostic hook: resolves when background content indexing has completed. */
  async whenIndexed(): Promise<void> {
    await this.indexPromise;
  }
}
