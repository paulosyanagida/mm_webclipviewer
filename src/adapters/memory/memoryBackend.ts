import {
  buildConflictBackupFileName,
  buildExcerpt,
  extractHostFromUrl,
  formatSizeLabel,
  isWebCanonicalUrl,
  normalizeCanonicalUrl,
  sanitizeSvgContent,
} from '../../core/ingest/ingestLogic';
import {
  buildWebclipPatch,
  hashTextDeterministic,
  mergeWebclipPatchInMemory,
  type SnapshotBaseline,
} from '../../core/patch/patchMerge';
import type { BackendPort } from '../../core/ports/backend';
import {
  computeNavCounts,
  flattenCollectionNodes,
  type InMemoryQueryModel,
  listQueryCacheKey,
  matchQueryEntries,
  searchLinkCandidatesInModel,
} from '../../core/query/inMemoryQuery';
import {
  buildNormalizedSearchFields,
  type NormalizedClipSearchFields,
} from '../../core/query/search';
import { normalizeAutoReadSettings } from '../../core/reading/autoRead';
import {
  type AppSettings,
  type BackupResult,
  type BundleChild,
  type ClipItem,
  type CollectionNode,
  type ConflictResolution,
  type ConflictResolutionResult,
  DEFAULT_APP_SETTINGS,
  DEFAULT_LIST_PAGE_SIZE,
  type ExternalNoteChange,
  type IndexRebuildStatus,
  type IngestClipInput,
  type IngestClipResult,
  type ItemLinkRef,
  type ItemLinksData,
  type ListEntry,
  type ListPage,
  type ListQuery,
  type Marker,
  type NavCounts,
  normalizeMarkerColor,
  normalizeReadingFontFamily,
  type PatchApplyReport,
  type PortableSnapshot,
  type RuntimeCapabilities,
  sanitizeReadingFontCustom,
  type WebclipPatch,
} from '../../core/types/clip';
import {
  FIXTURE_BUNDLE_CHILDREN,
  FIXTURE_COLLECTIONS,
  FIXTURE_ITEMS,
  FIXTURE_MARKERS,
  FIXTURE_NOTES,
} from './fixtureData';

const SETTINGS_STORAGE_KEY = 'mm-webclipviewer:settings:v1';

const flattenCollections = flattenCollectionNodes;

export function loadStoredSettings(): AppSettings {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_APP_SETTINGS;
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      theme: parsed.theme === 'Light' ? 'Light' : 'Dark',
      readingFontSize:
        parsed.readingFontSize === 16 ||
        parsed.readingFontSize === 17 ||
        parsed.readingFontSize === 18
          ? parsed.readingFontSize
          : 17,
      readingFontFamily: normalizeReadingFontFamily(parsed.readingFontFamily),
      readingFontCustom:
        typeof parsed.readingFontCustom === 'string'
          ? sanitizeReadingFontCustom(parsed.readingFontCustom)
          : '',
      externalEditorCommand:
        typeof parsed.externalEditorCommand === 'string' ? parsed.externalEditorCommand : '',
      watchDebounceMs:
        typeof parsed.watchDebounceMs === 'number'
          ? Math.max(100, Math.min(5000, Math.round(parsed.watchDebounceMs)))
          : 300,
      maxImportSizeMb:
        typeof parsed.maxImportSizeMb === 'number'
          ? Math.max(1, Math.min(2048, Math.round(parsed.maxImportSizeMb)))
          : 100,
      // ADR-06: pre-4D localStorage payloads lack these keys entirely — the
      // normalizer restores the safe defaults (master OFF / 3s / scroll-end ON).
      ...normalizeAutoReadSettings(parsed),
    };
  } catch {
    return DEFAULT_APP_SETTINGS;
  }
}

export function persistStoredSettings(settings: AppSettings): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {
    // Safari file:// opaque origin — ignore safely
  }
}

function cloneCollections(nodes: readonly CollectionNode[]): CollectionNode[] {
  return nodes.map((n) => ({
    ...n,
    children: cloneCollections(n.children),
  }));
}

/**
 * Self-contained in-memory / snapshot adapter used by Single-HTML builds and tests.
 * Supports pre-embedded `window.__WEBCLIP_SNAPSHOT__`, normalized bundles, logical soft-delete/purge,
 * deterministic `.webclip-patch.json` merge (ADR-05), item links, duplicate-safe ingest (ADR-07),
 * external edit conflict backup (ADR-09), and portable settings/backup.
 */
export class MemoryBackend implements BackendPort {
  private collections: CollectionNode[];
  private items: ClipItem[];
  private readonly bundleChildren: Map<string, BundleChild[]>;
  private readonly links: Set<string>;
  private markers: Marker[];
  private readonly markersByItem: Map<string, Marker[]>;
  private readonly notes: Map<string, string>;
  private readonly baseline: SnapshotBaseline;
  private readonly contentItemIdsSinceBaseline = new Set<string>();
  private structureChangesSinceBaseline = 0;
  private readonly conflictFiles: Map<string, string> = new Map();
  private readonly queryCache: Map<string, readonly ListEntry[]> = new Map();
  private readonly searchFieldsCache: Map<string, NormalizedClipSearchFields> = new Map();
  private readonly itemsById: Map<string, ClipItem> = new Map();
  private itemsByIdDirty = true;
  private settings: AppSettings;
  // Session-only original binary payloads (Phase 4 Slice 4A): staged ingest spool plus
  // per-item bytes. Never persisted anywhere (ADR-05) — a reload drops them and the
  // viewer falls back to extracted text + placeholder.
  private readonly stagedAssetBytes: Map<string, Uint8Array> = new Map();
  private readonly originalBinaries: Map<string, Uint8Array> = new Map();

  constructor(snapshot?: PortableSnapshot) {
    this.collections = cloneCollections(snapshot?.collections ?? FIXTURE_COLLECTIONS);
    this.items = (snapshot?.items ?? FIXTURE_ITEMS).map((item) => ({
      ...item,
      tags: [...item.tags],
    }));

    const initialChildren = snapshot?.bundleChildren ?? (snapshot ? {} : FIXTURE_BUNDLE_CHILDREN);
    this.bundleChildren = new Map(
      Object.entries(initialChildren).map(([bundleId, list]) => [
        bundleId,
        [...list].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)),
      ]),
    );

    const initialLinks =
      snapshot?.links ?? (snapshot ? [] : [['wc-20261031-0142', 'wc-20261030-0911'] as const]);
    this.links = new Set(initialLinks.map(([s, t]) => `${s}\t${t}`));

    this.markers = (snapshot?.markers ?? FIXTURE_MARKERS).map((m) => ({
      ...m,
      color: normalizeMarkerColor(m.color),
    }));
    this.markersByItem = new Map();
    for (const marker of this.markers) {
      const bucket = this.markersByItem.get(marker.itemId);
      if (bucket) bucket.push(marker);
      else this.markersByItem.set(marker.itemId, [marker]);
    }
    this.notes = new Map(Object.entries(snapshot?.notes ?? FIXTURE_NOTES));
    this.settings = loadStoredSettings();

    // Capture immutable baseline for `.webclip-patch.json` diff generation (REQ-DUAL-03a)
    this.baseline = {
      exportedAt: snapshot?.exportedAt ?? '2026-12-15T00:00:00Z',
      items: new Map(this.items.map((it) => [it.id, { ...it, tags: [...it.tags] }])),
      markers: new Map(
        [...this.markersByItem.entries()].map(([id, mks]) => [id, mks.map((m) => ({ ...m }))]),
      ),
      notes: new Map(this.notes.entries()),
    };
  }

  private invalidateCaches(itemId?: string): void {
    this.queryCache.clear();
    if (itemId) {
      this.searchFieldsCache.delete(itemId);
      if (!this.itemsByIdDirty) {
        const updated = this.items.find((i) => i.id === itemId);
        if (updated) this.itemsById.set(itemId, updated);
        else this.itemsById.delete(itemId);
      }
    } else {
      this.searchFieldsCache.clear();
      this.itemsByIdDirty = true;
    }
  }

  private lookupItemById(id: string): ClipItem | undefined {
    if (this.itemsByIdDirty) {
      this.itemsById.clear();
      for (const item of this.items) {
        this.itemsById.set(item.id, item);
      }
      this.itemsByIdDirty = false;
    }
    return this.itemsById.get(id);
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

  /** Exposes conflict backup files created during in-memory patch merges or ADR-09 external conflicts. */
  getConflictFiles(): ReadonlyMap<string, string> {
    return this.conflictFiles;
  }

  capabilities(): RuntimeCapabilities {
    return {
      runtime: 'singlehtml-memory',
      canRevealInFileManager: false,
      canOpenExternalEditor: false,
      canWatchFilesystem: false,
      canSyncRaindrop: false,
      canExportSingleHtml: false,
      // REQ-DUAL-03c / ADR-16: Chromium desktop can upgrade Portable mode into Workspace
      // mode; Safari/Firefox/jsdom without `showDirectoryPicker` stay portable-only.
      canOpenLocalFolder:
        typeof window !== 'undefined' &&
        typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker ===
          'function',
      canImportSnapshot: true,
    };
  }

  async listCollections(): Promise<readonly CollectionNode[]> {
    return this.collections;
  }

  async listKnownTags(): Promise<readonly string[]> {
    const set = new Set<string>();
    for (const item of this.activeItems()) {
      for (const tag of item.tags) set.add(tag);
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  async getNavCounts(): Promise<NavCounts> {
    return computeNavCounts(this.queryModel());
  }

  private queryModel(): InMemoryQueryModel {
    return {
      items: this.items,
      collections: this.collections,
      markersFor: (itemId) => this.markersByItem.get(itemId) ?? [],
      noteFor: (itemId) => this.notes.get(itemId) ?? '',
      searchFieldsFor: (item, itemMarkers, note) => this.getSearchFields(item, itemMarkers, note),
    };
  }

  private matchingEntries(query: ListQuery): readonly ListEntry[] {
    const cacheKey = listQueryCacheKey(query);
    const cached = this.queryCache.get(cacheKey);
    if (cached) return cached;

    // Shared engine (REQ-DUAL-03c): identical semantics drive FsWorkspaceBackend — the
    // per-item normalized-field cache hook keeps the 30k-scale performance contract.
    const sorted = matchQueryEntries(this.queryModel(), query);
    if (this.queryCache.size >= 8) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey !== undefined) this.queryCache.delete(oldestKey);
    }
    this.queryCache.set(cacheKey, sorted);
    return sorted;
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
      const item = this.lookupItemById(id);
      if (!item) throw new Error('Missing selection');
      const { originalHtml: _, ...metadata } = item;
      return { ...metadata, body: '' };
    });
  }

  async searchLinkCandidates(sourceId: string, text: string): Promise<readonly ItemLinkRef[]> {
    return searchLinkCandidatesInModel(this.queryModel(), this.links, sourceId, text);
  }

  async queryItemsPage(query: ListQuery): Promise<ListPage> {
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
      completeness: 'final',
    };
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.lookupItemById(id) ?? null;
  }

  async getOriginalHtml(itemId: string): Promise<string | null> {
    const item = this.lookupItemById(itemId);
    if (!item) return null;
    if (item.originalHtml !== undefined) return item.originalHtml;
    if (item.format === 'html' || item.format === 'bundle') {
      const escapedTitle = item.title
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const escapedBody = item.body
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      return `<article><h1>${escapedTitle}</h1><p>${escapedBody}</p></article>`;
    }
    return null;
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return [...(this.markersByItem.get(itemId) ?? [])].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
  }

  async getNote(itemId: string): Promise<string> {
    return this.notes.get(itemId) ?? '';
  }

  async getBundleChildren(bundleId: string): Promise<readonly BundleChild[]> {
    return [...(this.bundleChildren.get(bundleId) ?? [])].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
    );
  }

  async reorderBundleChildren(
    bundleId: string,
    childIds: readonly string[],
  ): Promise<readonly BundleChild[]> {
    const existing = this.bundleChildren.get(bundleId);
    if (!existing) return [];
    const byId = new Map(existing.map((c) => [c.id, c]));
    const reordered: BundleChild[] = [];
    let order = 10;
    for (const id of childIds) {
      const child = byId.get(id);
      if (child) {
        reordered.push({ ...child, sortOrder: order });
        byId.delete(id);
        order += 10;
      }
    }
    for (const leftover of byId.values()) {
      reordered.push({ ...leftover, sortOrder: order });
      order += 10;
    }
    const changed =
      existing.length !== reordered.length ||
      existing.some(
        (child, index) =>
          child.id !== reordered[index]?.id || child.sortOrder !== reordered[index]?.sortOrder,
      );
    this.bundleChildren.set(bundleId, reordered);
    if (changed) this.structureChangesSinceBaseline += 1;
    return reordered;
  }

  async createBundle(itemIds: readonly string[], title?: string): Promise<ClipItem | null> {
    const sources = itemIds
      .map((id) => this.items.find((i) => i.id === id))
      .filter((i): i is ClipItem => Boolean(i && i.format !== 'bundle' && !i.trashedAt));
    if (sources.length < 2) return null;

    const first = sources[0];
    if (!first) return null;

    const nowDate = new Date().toISOString().slice(0, 10);
    const bundleId = `wc-bundle-${Date.now().toString(36)}`;
    const bundleTitle = title?.trim() || `${first.title} ほか ${sources.length - 1} 件`;
    const mergedTags = [...new Set(sources.flatMap((s) => s.tags))];

    const children: BundleChild[] = sources.map((src, idx) => ({
      id: `${bundleId}-p${idx + 1}`,
      bundleId,
      sortOrder: (idx + 1) * 10,
      title: src.title,
      url: src.url,
      host: src.host,
      fileRelPath: src.path || `pages/p${idx + 1}.md`,
      excerpt: src.excerpt,
      headings: [],
      saved: src.saved,
      updated: src.updated,
      sizeBytes: 0,
      unread: src.unread,
      fav: src.fav,
      body: src.body,
      ...(src.originalHtml ? { originalHtml: src.originalHtml } : {}),
    }));

    const bundleItem: ClipItem = {
      id: bundleId,
      title: bundleTitle,
      host: first.host,
      url: first.url,
      format: 'bundle',
      saved: nowDate,
      updated: nowDate,
      collection: first.collection,
      tags: mergedTags,
      unread: sources.some((s) => s.unread),
      fav: sources.some((s) => s.fav),
      path: '',
      fileStem: bundleId,
      excerpt: `${sources.length} つのページをまとめたバンドル`,
      size: '—',
      pages: sources.length,
      body: sources.map((s) => s.body).join('\n\n'),
    };

    const removeSet = new Set(sources.map((s) => s.id));
    this.items = [bundleItem, ...this.items.filter((i) => !removeSet.has(i.id))];
    this.bundleChildren.set(bundleId, children);
    this.structureChangesSinceBaseline += 1;
    this.invalidateCaches();
    return bundleItem;
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx];
    if (!prev) return null;
    const next: ClipItem = { ...prev, fav: !prev.fav };
    this.items[idx] = next;
    this.invalidateCaches(id);
    return next;
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx];
    if (!prev) return null;
    const next: ClipItem = { ...prev, unread: !prev.unread };
    this.items[idx] = next;
    this.invalidateCaches(id);
    return next;
  }

  async setItemsRead(ids: readonly string[], unread: boolean): Promise<void> {
    const target = new Set(ids);
    this.items = this.items.map((it) => (target.has(it.id) ? { ...it, unread } : it));
    this.invalidateCaches();
  }

  async addTagToItems(ids: readonly string[], tag: string): Promise<void> {
    const cleaned = tag.trim();
    if (!cleaned) return;
    const target = new Set(ids);
    this.items = this.items.map((it) => {
      if (!target.has(it.id) || it.tags.includes(cleaned)) return it;
      return { ...it, tags: [...it.tags, cleaned] };
    });
    this.invalidateCaches();
  }

  async removeTagFromItems(ids: readonly string[], tag: string): Promise<void> {
    const cleaned = tag.trim().toLowerCase();
    if (!cleaned) return;
    const target = new Set(ids);
    this.items = this.items.map((it) => {
      if (!target.has(it.id)) return it;
      return { ...it, tags: it.tags.filter((t) => t.toLowerCase() !== cleaned) };
    });
    this.invalidateCaches();
  }

  async moveItemsToCollection(ids: readonly string[], collectionNameOrId: string): Promise<void> {
    const flat = flattenCollections(this.collections);
    const col = flat.find((c) => c.id === collectionNameOrId || c.name === collectionNameOrId);
    const nextName = col?.name ?? collectionNameOrId;
    const target = new Set(ids);
    this.items = this.items.map((it) => (target.has(it.id) ? { ...it, collection: nextName } : it));
    this.invalidateCaches();
  }

  async trashItems(ids: readonly string[]): Promise<void> {
    const ts = new Date().toISOString();
    const target = new Set(ids);
    this.items = this.items.map((it) =>
      target.has(it.id) ? { ...it, trashedAt: ts, trashedBy: 'local' } : it,
    );
    this.invalidateCaches();
  }

  async restoreItems(ids: readonly string[]): Promise<void> {
    const target = new Set(ids);
    this.items = this.items.map((it) => {
      if (!target.has(it.id)) return it;
      const { trashedAt: _t, trashedBy: _b, ...rest } = it;
      return rest;
    });
    this.invalidateCaches();
  }

  async purgeItems(ids: readonly string[]): Promise<void> {
    const target = new Set(ids);
    this.items = this.items.filter((it) => !target.has(it.id));
    this.markers = this.markers.filter((m) => !target.has(m.itemId));
    for (const id of target) {
      this.markersByItem.delete(id);
      this.notes.delete(id);
      this.bundleChildren.delete(id);
      this.originalBinaries.delete(id);
    }
    this.invalidateCaches();
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    const trimmed = markdown.trim();
    if (trimmed) this.notes.set(itemId, trimmed);
    else this.notes.delete(itemId);
    this.invalidateCaches(itemId);
  }

  async upsertMarker(marker: Marker): Promise<Marker> {
    const colorNormalized: Marker = {
      ...marker,
      color: normalizeMarkerColor(marker.color),
    };
    const owner = this.markers.find((m) => m.id === colorNormalized.id);
    const normalized: Marker =
      owner && owner.itemId !== colorNormalized.itemId
        ? { ...colorNormalized, id: this.collisionFreeSingleMarkerId(colorNormalized.id) }
        : colorNormalized;
    const idx = this.markers.findIndex((m) => m.id === normalized.id);
    if (idx >= 0) this.markers[idx] = normalized;
    else this.markers.push(normalized);
    this.rebuildMarkerBucket(normalized.itemId);
    this.invalidateCaches(normalized.itemId);
    return normalized;
  }

  async deleteMarker(itemId: string, markerId: string): Promise<void> {
    const idx = this.markers.findIndex((m) => m.itemId === itemId && m.id === markerId);
    if (idx >= 0) {
      this.markers.splice(idx, 1);
      this.rebuildMarkerBucket(itemId);
      this.invalidateCaches(itemId);
    }
  }

  async replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]> {
    for (let i = this.markers.length - 1; i >= 0; i -= 1) {
      if (this.markers[i]?.itemId === itemId) {
        this.markers.splice(i, 1);
      }
    }
    const normalized = this.uniquifyMarkersForItem(itemId, markers);
    this.markers.push(...normalized);
    this.rebuildMarkerBucket(itemId);
    this.invalidateCaches(itemId);
    return this.getMarkers(itemId);
  }

  async exportPatch(): Promise<WebclipPatch> {
    return buildWebclipPatch({
      baseline: this.baseline,
      currentItems: this.items,
      currentMarkersByItem: this.markersByItem,
      currentNotes: this.notes,
      sourceRuntime: this.capabilities().runtime,
      contentItemIds: this.contentItemIdsSinceBaseline,
      structureChanges: this.structureChangesSinceBaseline,
    });
  }

  async applyPatch(patch: WebclipPatch): Promise<PatchApplyReport> {
    const merged = mergeWebclipPatchInMemory({
      patch,
      items: this.items,
      markersByItem: this.markersByItem,
      notes: this.notes,
    });
    this.items = [...merged.items];
    this.markersByItem.clear();
    this.markers = [];
    for (const [itemId, mks] of merged.markersByItem.entries()) {
      const list = [...mks];
      this.markersByItem.set(itemId, list);
      this.markers.push(...list);
    }
    this.notes.clear();
    for (const [itemId, text] of merged.notes.entries()) {
      this.notes.set(itemId, text);
    }
    for (const [file, content] of merged.conflictFiles.entries()) {
      this.conflictFiles.set(file, content);
    }
    this.invalidateCaches();
    return merged.report;
  }

  async createCollection(name: string, parentId?: string | null): Promise<CollectionNode> {
    const cleaned = name.trim();
    const id = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const node: CollectionNode = { id, name: cleaned, children: [] };

    if (parentId) {
      const attach = (list: readonly CollectionNode[]): CollectionNode[] =>
        list.map((col) =>
          col.id === parentId
            ? { ...col, children: [...col.children, node] }
            : { ...col, children: attach(col.children) },
        );
      this.collections = attach(this.collections);
    } else {
      this.collections = [...this.collections, node];
    }
    this.structureChangesSinceBaseline += 1;
    this.invalidateCaches();
    return node;
  }

  async getItemLinks(itemId: string): Promise<ItemLinksData> {
    const activeById = new Map(this.activeItems().map((it) => [it.id, it]));
    const outgoing: ItemLinkRef[] = [];
    const backlinks: ItemLinkRef[] = [];

    for (const pair of this.links) {
      const [src, dst] = pair.split('\t');
      if (src === itemId && dst) {
        const target = activeById.get(dst);
        if (target) {
          outgoing.push({
            id: target.id,
            title: target.title,
            host: target.host,
            format: target.format,
          });
        }
      } else if (dst === itemId && src) {
        const source = activeById.get(src);
        if (source) {
          backlinks.push({
            id: source.id,
            title: source.title,
            host: source.host,
            format: source.format,
          });
        }
      }
    }
    return { outgoing, backlinks };
  }

  async addItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    if (sourceId && targetId && sourceId !== targetId) {
      const key = `${sourceId}\t${targetId}`;
      if (!this.links.has(key)) {
        this.links.add(key);
        this.structureChangesSinceBaseline += 1;
      }
    }
    return this.getItemLinks(sourceId);
  }

  async removeItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    if (this.links.delete(`${sourceId}\t${targetId}`)) {
      this.structureChangesSinceBaseline += 1;
    }
    return this.getItemLinks(sourceId);
  }

  async updateItemUrl(itemId: string, url: string): Promise<ClipItem | null> {
    const idx = this.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return null;
    const prev = this.items[idx];
    if (!prev) return null;
    const trimmed = url.trim();
    const next: ClipItem = {
      ...prev,
      url: trimmed,
      host: extractHostFromUrl(trimmed),
      updated: new Date().toISOString().slice(0, 10),
    };
    this.items[idx] = next;
    if (next.url !== prev.url || next.host !== prev.host) {
      this.contentItemIdsSinceBaseline.add(itemId);
    }
    this.invalidateCaches(itemId);
    return next;
  }

  async checkDuplicateClip(url: string): Promise<ClipItem | null> {
    const canonicalUrl = normalizeCanonicalUrl(url);
    if (!canonicalUrl || !isWebCanonicalUrl(canonicalUrl)) return null;
    return (
      this.items.find((it) => !it.trashedAt && normalizeCanonicalUrl(it.url) === canonicalUrl) ??
      null
    );
  }

  async stageClipAsset(data: Blob): Promise<string | null> {
    // Session-memory staging (Slice 4A): bytes live exactly until ingest commit or
    // discardClipAsset — never written to disk or IndexedDB (ADR-05).
    const bytes = new Uint8Array(await data.arrayBuffer());
    const token = `mem-stage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.stagedAssetBytes.set(token, bytes);
    return token;
  }

  async discardClipAsset(token: string): Promise<void> {
    this.stagedAssetBytes.delete(token);
  }

  /** Moves staged bytes into the item-owned payload slot, consuming the token exactly once. */
  private consumeStagedAsset(itemId: string, assetToken: string | undefined): void {
    if (!assetToken) return;
    const bytes = this.stagedAssetBytes.get(assetToken);
    // Always consume — a missing/expired token must not linger for a later ingest.
    this.stagedAssetBytes.delete(assetToken);
    if (bytes && bytes.byteLength > 0) {
      this.originalBinaries.set(itemId, bytes);
    }
  }

  async getOriginalBinary(itemId: string): Promise<Uint8Array | null> {
    const bytes = this.originalBinaries.get(itemId);
    // Defensive copy: callers (pdf.js) transfer/detach buffers, which must never
    // corrupt the stored payload.
    return bytes ? bytes.slice() : null;
  }

  async ingestClip(input: IngestClipInput): Promise<IngestClipResult> {
    const canonicalUrl = normalizeCanonicalUrl(input.url);
    const today = new Date().toISOString().slice(0, 10);
    const maxBytes = this.settings.maxImportSizeMb * 1024 * 1024;
    const rawHtml =
      input.originalHtml && input.fileName?.toLowerCase().endsWith('.svg')
        ? sanitizeSvgContent(input.originalHtml)
        : input.originalHtml;
    const body = input.body ?? '';
    const sizeBytes =
      input.sizeBytes ??
      Math.max(body.length, rawHtml?.length ?? 0, input.originalFileBytes?.byteLength ?? 0);

    let warning = input.failureReason;
    const linkOnly = Boolean(input.linkOnly) || sizeBytes > maxBytes;
    if (sizeBytes > maxBytes && !warning) {
      warning = `ファイルサイズが上限（${this.settings.maxImportSizeMb} MB）を超えたためリンクのみ保存しました`;
    }

    const policy = input.duplicatePolicy ?? 'detect';
    if (canonicalUrl && isWebCanonicalUrl(canonicalUrl)) {
      const existingIdx = this.items.findIndex(
        (it) => !it.trashedAt && normalizeCanonicalUrl(it.url) === canonicalUrl,
      );
      if (existingIdx >= 0) {
        const existing = this.items[existingIdx];
        if (existing) {
          if (policy === 'detect') {
            return {
              status: 'duplicate_found',
              item: existing,
              canonicalUrl,
              ...(warning ? { warning } : {}),
            };
          }
          if (policy === 'update') {
            const mergedTags = [...new Set([...existing.tags, ...(input.tags ?? [])])];
            const hasPayload = Boolean(body || rawHtml || input.originalFileBytes);
            const acceptsPayload = hasPayload && !linkOnly;
            const nextLinkOnly = acceptsPayload ? false : Boolean(existing.linkOnly);
            const updated: ClipItem = {
              ...existing,
              title: input.title.trim() || existing.title,
              tags: mergedTags,
              updated: today,
              path:
                acceptsPayload && !existing.path
                  ? `clips/${today.replace(/-/g, '/')}/${existing.id}/`
                  : existing.path,
              body: acceptsPayload ? body || existing.body : existing.body,
              ...(rawHtml !== undefined && acceptsPayload ? { originalHtml: rawHtml } : {}),
              excerpt: input.excerpt?.trim() || (body ? buildExcerpt(body) : existing.excerpt),
              size: sizeBytes > 0 ? formatSizeLabel(sizeBytes) : existing.size,
              linkOnly: nextLinkOnly,
            };
            this.items[existingIdx] = updated;
            if (acceptsPayload) this.consumeStagedAsset(existing.id, input.assetToken);
            this.contentItemIdsSinceBaseline.add(existing.id);
            this.invalidateCaches(existing.id);
            return {
              status: 'updated',
              item: updated,
              canonicalUrl,
              ...(warning ? { warning } : {}),
            };
          }
        }
      }
    }

    const nowStamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
    const id = `wc-${nowStamp}-${Math.random().toString(36).slice(2, 6)}`;
    const title =
      input.title.trim() || input.fileName?.trim() || input.url.trim() || '無題のクリップ';
    const host = extractHostFromUrl(input.url);
    const excerpt =
      input.excerpt?.trim() ||
      (warning ? `リンクのみ保存（${warning}）` : buildExcerpt(body || rawHtml || title));

    const item: ClipItem = {
      id,
      title,
      host,
      url: input.url.trim(),
      format: input.format,
      saved: today,
      updated: today,
      collection: input.collection?.trim() || '未分類',
      tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))],
      unread: true,
      fav: false,
      path: linkOnly ? '' : `clips/${today.replace(/-/g, '/')}/${id}/`,
      fileStem: id,
      excerpt,
      size: formatSizeLabel(sizeBytes),
      body: linkOnly ? excerpt : body || excerpt,
      ...(rawHtml && !linkOnly ? { originalHtml: rawHtml } : {}),
      ...(linkOnly ? { linkOnly: true } : {}),
    };

    this.items = [item, ...this.items];
    if (!linkOnly) this.consumeStagedAsset(item.id, input.assetToken);
    this.invalidateCaches(item.id);
    return {
      status: 'created',
      item,
      canonicalUrl,
      ...(warning ? { warning } : {}),
    };
  }

  async checkExternalNoteChange(
    itemId: string,
    lastKnownHash: string,
  ): Promise<ExternalNoteChange> {
    const diskNote = this.notes.get(itemId) ?? '';
    const diskHash = hashTextDeterministic(diskNote);
    return {
      itemId,
      diskNote,
      diskHash,
      changed: Boolean(lastKnownHash) && diskHash !== lastKnownHash,
    };
  }

  async resolveNoteConflict(
    itemId: string,
    viewerNote: string,
    resolution: ConflictResolution,
  ): Promise<ConflictResolutionResult> {
    const item = this.lookupItemById(itemId);
    const stem = item?.fileStem || itemId;
    const externalNote = this.notes.get(itemId) ?? '';
    const cleanedViewer = viewerNote.trim();
    const conflictFile = buildConflictBackupFileName(stem);

    const winner = resolution === 'keep_external' ? externalNote : cleanedViewer;
    const loser = resolution === 'keep_external' ? cleanedViewer : externalNote;
    this.conflictFiles.set(conflictFile, loser);

    if (winner) this.notes.set(itemId, winner);
    else this.notes.delete(itemId);
    this.invalidateCaches(itemId);

    return {
      activeNote: winner,
      activeHash: hashTextDeterministic(winner),
      conflictFile,
    };
  }

  async getAppSettings(): Promise<AppSettings> {
    return { ...this.settings };
  }

  async saveAppSettings(settings: AppSettings): Promise<AppSettings> {
    const next: AppSettings = {
      theme: settings.theme === 'Light' ? 'Light' : 'Dark',
      readingFontSize:
        settings.readingFontSize === 16 ||
        settings.readingFontSize === 17 ||
        settings.readingFontSize === 18
          ? settings.readingFontSize
          : 17,
      readingFontFamily: normalizeReadingFontFamily(settings.readingFontFamily),
      readingFontCustom: sanitizeReadingFontCustom(settings.readingFontCustom),
      externalEditorCommand: settings.externalEditorCommand.trim(),
      watchDebounceMs: Math.max(100, Math.min(5000, Math.round(settings.watchDebounceMs))),
      maxImportSizeMb: Math.max(1, Math.min(2048, Math.round(settings.maxImportSizeMb))),
      ...normalizeAutoReadSettings(settings),
    };
    this.settings = next;
    persistStoredSettings(next);
    return { ...next };
  }

  async exportBackup(): Promise<BackupResult> {
    const createdAt = new Date().toISOString();
    const bundleChildrenObj: Record<string, readonly BundleChild[]> = {};
    for (const [bundleId, children] of this.bundleChildren.entries()) {
      bundleChildrenObj[bundleId] = children;
    }
    const notesObj: Record<string, string> = {};
    for (const [id, text] of this.notes.entries()) {
      notesObj[id] = text;
    }
    const linksArr: [string, string][] = [...this.links].map((pair) => {
      const [s, t] = pair.split('\t');
      return [s ?? '', t ?? ''];
    });
    const snapshot: PortableSnapshot = {
      schema: 1,
      exportedAt: createdAt,
      collections: this.collections,
      items: this.items,
      bundleChildren: bundleChildrenObj,
      links: linksArr,
      markers: this.markers,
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

  async clearCache(): Promise<void> {
    // Disposable UI cache reset (never mutates items, notes, or markers)
    this.invalidateCaches();
  }

  async getIndexRebuildStatus(): Promise<IndexRebuildStatus> {
    const total = this.items.length;
    return {
      phase: 'idle',
      generation: 0,
      totalItems: total,
      metaIndexed: total,
      bodyIndexed: total,
      degradedItems: 0,
      canRetry: false,
    };
  }

  async startIndexRebuild(): Promise<IndexRebuildStatus> {
    const total = this.items.length;
    return {
      phase: 'ready',
      generation: 1,
      totalItems: total,
      metaIndexed: total,
      bodyIndexed: total,
      degradedItems: 0,
      canRetry: false,
    };
  }

  async openInExternalEditor(itemId: string, kind: 'note' | 'quotation'): Promise<string> {
    const item = this.items.find((i) => i.id === itemId);
    const stem = item?.fileStem || itemId;
    return `${stem}_${kind}.md`;
  }

  async revealInFileManager(itemId: string): Promise<string> {
    const item = this.items.find((i) => i.id === itemId);
    return item?.path || '';
  }

  private collisionFreeSingleMarkerId(baseId: string): string {
    const reserved = new Set(this.markers.map((marker) => marker.id));
    for (let attempt = 1; ; attempt += 1) {
      const candidate = `${baseId}-restored-${attempt}`;
      if (!reserved.has(candidate)) return candidate;
    }
  }

  private uniquifyMarkersForItem(itemId: string, markers: readonly Marker[]): Marker[] {
    const reservedOutsideItem = new Set(
      this.markers.filter((marker) => marker.itemId !== itemId).map((marker) => marker.id),
    );
    const importOriginalIds = new Set(markers.map((marker) => marker.id));
    const seen = new Set<string>();
    return markers.map((marker) => {
      let id = marker.id;
      const firstInImport = !seen.has(id);
      seen.add(id);
      if (!firstInImport || reservedOutsideItem.has(id)) {
        for (let attempt = 1; ; attempt += 1) {
          const candidate = `${marker.id}-rescued-${attempt}`;
          if (
            !reservedOutsideItem.has(candidate) &&
            !seen.has(candidate) &&
            !importOriginalIds.has(candidate)
          ) {
            seen.add(candidate);
            id = candidate;
            break;
          }
        }
      }
      return {
        ...marker,
        id,
        itemId,
        color: normalizeMarkerColor(marker.color),
      };
    });
  }

  private rebuildMarkerBucket(itemId: string): void {
    const next = this.markers
      .filter((m) => m.itemId === itemId)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    if (next.length > 0) this.markersByItem.set(itemId, next);
    else this.markersByItem.delete(itemId);
  }

  private activeItems(): ClipItem[] {
    return this.items.filter((i) => !i.trashedAt);
  }
}
