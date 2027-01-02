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
import {
  buildConflictBackupFileName,
  buildExcerpt,
  extractHostFromUrl,
  formatSizeLabel,
  isWebCanonicalUrl,
  normalizeCanonicalUrl,
  nowIsoSeconds,
  originalFileName,
  sanitizeSlug,
  sanitizeSvgContent,
} from '../../core/ingest/ingestLogic';
import {
  formatNoteForDisk,
  parseQuotationMarkdown,
  serializeQuotationMarkdown,
  stripNoteDiskHeader,
} from '../../core/markdown/companion';
import { hashTextDeterministic, mergeWebclipPatchInMemory } from '../../core/patch/patchMerge';
import type { BackendPort } from '../../core/ports/backend';
import {
  activeItemsOf,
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
  normalizeMarkerColor,
  type PatchApplyReport,
  type RuntimeCapabilities,
  type WebclipPatch,
} from '../../core/types/clip';
import { loadStoredSettings, persistStoredSettings } from '../memory/memoryBackend';
import {
  type CatalogRecordWire,
  parseCatalogJsonl,
  wireToBundleChildren,
  wireToClipItem,
} from './catalogRead';
import { serializeCatalogJsonl } from './catalogWrite';
import {
  readBinaryFile,
  readTextFile,
  removeWorkspaceEntry,
  resolveCoverImageRelPath,
  splitSafeRelativePath,
  writeBinaryFile,
  writeTextFile,
} from './fsPath';
import type { FsDirectoryHandleLite } from './fsTypes';
import {
  DEFAULT_WORKSPACE_COLLECTIONS,
  parseWorkspaceState,
  resolveCollectionName,
  serializeWorkspaceState,
  type WorkspaceItemStateWire,
} from './workspaceState';

const DISPOSED_MESSAGE = 'Workspace mode のこの操作は実行できません（フォルダーが切断されました）';

/**
 * TD-13 optimistic concurrency: an external writer (Desktop, another Viewer, a text
 * editor) changed `catalog.jsonl` / `workspace-state.json` since our last known
 * fingerprint. Never overwrite external edits implicitly — the user must reconnect.
 */
export class WorkspaceWriteConflictError extends Error {
  readonly fileName: 'catalog.jsonl' | 'workspace-state.json';
  constructor(fileName: 'catalog.jsonl' | 'workspace-state.json') {
    super(
      `${fileName} が外部（Desktop 等）で変更されています。競合を避けるため上書きせず中断しました — フォルダーを再接続してください`,
    );
    this.name = 'WorkspaceWriteConflictError';
    this.fileName = fileName;
  }
}

/** Byte-length + raw FNV-1a fingerprint of file content; `<absent>` sentinel for missing files. */
interface FileFingerprint {
  readonly bytes: number;
  readonly hash: string;
}

const ABSENT_FINGERPRINT: FileFingerprint = { bytes: -1, hash: '<absent>' };

/**
 * Raw FNV-1a over UTF-8 bytes — deliberately NOT `hashTextDeterministic` (which trims
 * input): trailing-newline-only external edits must still trip conflict detection.
 */
function fnv1aRawHex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function fingerprintOf(text: string | null): FileFingerprint {
  if (text === null) return ABSENT_FINGERPRINT;
  return { bytes: new TextEncoder().encode(text).length, hash: fnv1aRawHex(text) };
}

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

/** Directory-exists probe that never throws (id allocation collision check). */
async function resolveDirectoryExists(root: FsDirectoryHandleLite, rel: string): Promise<boolean> {
  const segments = splitSafeRelativePath(rel);
  if (!segments) return false;
  let current: FsDirectoryHandleLite = root;
  try {
    for (const seg of segments) {
      current = await current.getDirectoryHandle(seg);
    }
    return true;
  } catch {
    return false;
  }
}

function disposedError(): Error {
  return new Error(DISPOSED_MESSAGE);
}

/** Per-item lazily-loaded content caches shared by the index pass and detail reads. */
interface ItemContentCache {
  body?: string | null;
  note?: string;
  markers?: readonly Marker[];
  originalHtml?: string | null;
  /**
   * Exact on-disk companion bytes this backend last read or wrote — the expected
   * projection for ADR-09 divergence detection. `undefined` = never observed,
   * `null` = known absent.
   */
  noteDiskProjection?: string | null;
  quotationDiskProjection?: string | null;
}

export class FsWorkspaceBackend implements BackendPort {
  readonly folderName: string;
  private readonly root: FsDirectoryHandleLite;
  private items: ClipItem[];
  private readonly itemsById: Map<string, ClipItem>;
  private collections: readonly CollectionNode[];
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
  private indexPromise: Promise<void>;
  // ---- Slice 3.2B write state ----
  /** Full wire records retained at connect — mutation never loses unmodified fields. */
  private readonly wireRecords = new Map<string, CatalogRecordWire>();
  /** `source\ttarget` → `created_at` preserved from the mirror (new links get now-ISO). */
  private readonly linkCreatedAt = new Map<string, string>();
  private catalogFingerprint: FileFingerprint;
  /**
   * Item id → workspace-state `collection_id` row. Display names are ambiguous (duplicate
   * names across parents), so the authoritative wire linkage is preserved id-for-id and
   * only falls back to name resolution for items never seen in the mirror (Codex P2).
   */
  private readonly itemCollectionIds = new Map<string, string>();
  private stateFingerprint: FileFingerprint;
  /**
   * `true` when `workspace-state.json` existed at connect but failed to parse (Slice 3.2C
   * final review, Codex P2): the in-memory state is a fail-soft DEFAULT projection, so any
   * mirror write would overwrite the user's corrupt-but-recoverable bytes with empty
   * defaults and wipe Desktop-side state on next open. Every write path refuses while this
   * is set; reads/browsing/backup stay fail-soft.
   */
  private readonly stateMirrorCorrupt: boolean;
  /** Single mutation queue: persistent writes never interleave (TD-13 in-process). */
  private mutationQueue: Promise<unknown> = Promise.resolve();
  /** Session-memory-only staged original binaries — NEVER IndexedDB (ADR-05/REQ-DUAL-03c). */
  private readonly stagedAssets = new Map<string, Blob>();
  private stagedAssetSeq = 0;
  private rebuildRunning = false;

  private constructor(
    root: FsDirectoryHandleLite,
    items: ClipItem[],
    collections: readonly CollectionNode[],
    links: readonly (readonly [string, string])[],
    bundleChildren: Map<string, readonly BundleChild[]>,
    wireRecords: Map<string, CatalogRecordWire>,
    linkCreatedAt: Map<string, string>,
    catalogFingerprint: FileFingerprint,
    stateFingerprint: FileFingerprint,
    stateMirrorCorrupt: boolean,
  ) {
    this.root = root;
    this.folderName = root.name;
    this.items = items;
    this.itemsById = new Map(items.map((i) => [i.id, i]));
    this.collections = collections;
    this.links = new Set(links.map(([s, t]) => `${s}\t${t}`));
    this.bundleChildren = bundleChildren;
    this.wireRecords = wireRecords;
    this.linkCreatedAt = linkCreatedAt;
    this.catalogFingerprint = catalogFingerprint;
    this.stateFingerprint = stateFingerprint;
    this.stateMirrorCorrupt = stateMirrorCorrupt;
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
    const wireRecords = new Map<string, CatalogRecordWire>();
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
      // Full wire fidelity: mutations rewrite these records, so the original ISO
      // timestamps and untouched optional fields must survive every round-trip.
      wireRecords.set(rec.id, rec);
      if (rec.format === 'bundle') {
        bundleChildren.set(rec.id, wireToBundleChildren(rec.id, rec.children));
      }
    }
    const items: ClipItem[] = [...itemsByIdOrdered.values()];

    const linkCreatedAt = new Map<string, string>();
    if (state) {
      for (const [pair, createdAt] of state.itemLinkCreatedAt.entries()) {
        linkCreatedAt.set(pair, createdAt);
      }
    }

    const backend = new FsWorkspaceBackend(
      root,
      items,
      collections,
      itemLinks,
      bundleChildren,
      wireRecords,
      linkCreatedAt,
      fingerprintOf(catalogText),
      fingerprintOf(stateText),
      stateText !== null && state === null,
    );
    // Duplicate display names make name-based resolution lossy — preserve the authoritative
    // `collection_id` row linkage for every item the mirror knows about (Codex P2).
    for (const rec of records) {
      const wire = itemStates.get(rec.id);
      backend.itemCollectionIds.set(rec.id, wire?.collectionId ?? 'unsorted');
    }
    return backend;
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
    this.stagedAssets.clear();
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
    let sawAny = false;
    let firstBytes: string | null = null;
    for (const rel of this.companionRelPaths(item, kind)) {
      if (!splitSafeRelativePath(rel)) continue;
      const text = await readTextFile(this.root, rel);
      if (text !== null) {
        if (!sawAny) {
          sawAny = true;
          firstBytes = text;
        }
        break;
      }
    }
    // Record the exact bytes as the ADR-09 expected projection — a later write can then
    // detect external edits precisely instead of guessing.
    const cache = this.cacheFor(item.id);
    const projection = sawAny ? firstBytes : null;
    if (kind === 'note') cache.noteDiskProjection = projection;
    else cache.quotationDiskProjection = projection;
    return firstBytes;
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
          // ADR-09 needs the RAW disk bytes as the divergence baseline — without this,
          // the first write after connect cannot detect an external edit made behind the
          // backend's back (the projection would stay `undefined` = "unknown").
          cache.noteDiskProjection = raw;
        }),
      );
    }
    if (cache.markers === undefined) {
      jobs.push(
        this.readCompanion(item, 'quotation').then((raw) => {
          cache.markers = raw !== null ? parseQuotationMarkdown(itemId, raw) : [];
          cache.quotationDiskProjection = raw;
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

  // -------------------------------------------------------------------------
  // Slice 3.2B — write infrastructure: single mutation queue, TD-13 optimistic
  // fingerprint concurrency, catalog/state persistence with rollback.
  // -------------------------------------------------------------------------

  private assertLive(): void {
    if (this.disposed) throw disposedError();
  }

  /**
   * Serializes every persistent mutation through one promise chain — concurrent saves,
   * rapid-fire toggles, and overlapping imports can never interleave their multi-file
   * write sequences (in-process half of the TD-13 protection).
   */
  private enqueueMutation<T>(op: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(op);
    this.mutationQueue = result.catch(() => undefined);
    return result;
  }

  private rebuildItemsById(): void {
    this.itemsById.clear();
    for (const item of this.items) this.itemsById.set(item.id, item);
  }

  private replaceItem(next: ClipItem): void {
    this.items = this.items.map((it) => (it.id === next.id ? next : it));
    this.itemsById.set(next.id, next);
    this.invalidateQueryCaches(next.id);
  }

  /**
   * Re-reads a shared file and verifies it still matches the fingerprint we recorded at
   * connect / after our own last write. A mismatch means an external writer touched the
   * workspace — refuse to overwrite instead of silently clobbering their edits.
   */
  private async assertUnchanged(
    fileName: 'catalog.jsonl' | 'workspace-state.json',
    expected: FileFingerprint,
  ): Promise<void> {
    const current = fingerprintOf(await readTextFile(this.root, fileName));
    if (current.bytes !== expected.bytes || current.hash !== expected.hash) {
      throw new WorkspaceWriteConflictError(fileName);
    }
  }

  /** Rewrites `catalog.jsonl` from the wire records, with pre-write conflict detection. */
  private async persistCatalog(): Promise<void> {
    await this.assertUnchanged('catalog.jsonl', this.catalogFingerprint);
    const records = [...this.wireRecords.values()];
    const text = serializeCatalogJsonl(records);
    await writeTextFile(this.root, 'catalog.jsonl', text);
    this.catalogFingerprint = fingerprintOf(text);
  }

  /**
   * Byte-faithful catalog rollback: rewrites the exact pre-mutation bytes (reserialization
   * would normalize optional fields and break byte equality) and re-aligns the fingerprint
   * so subsequent mutations do not false-conflict. Best-effort callers catch failures.
   */
  private async restoreCatalogBytes(text: string | null): Promise<void> {
    if (text === null) return;
    await writeTextFile(this.root, 'catalog.jsonl', text);
    this.catalogFingerprint = fingerprintOf(text);
  }

  /** Reads the live catalog bytes for pre-mutation rollback snapshots. */
  private async readCatalogBytes(): Promise<string | null> {
    return readTextFile(this.root, 'catalog.jsonl');
  }

  /** Rewrites `workspace-state.json` from the live in-memory projection. */
  private async persistWorkspaceState(): Promise<void> {
    this.assertStateMirrorIntact();
    await this.assertUnchanged('workspace-state.json', this.stateFingerprint);
    const items = new Map<
      string,
      {
        readonly collection: string;
        readonly tags: readonly string[];
        readonly unread: boolean;
        readonly fav: boolean;
        readonly trashedAt?: string;
      }
    >();
    for (const item of this.items) {
      items.set(item.id, {
        collection: item.collection,
        ...(this.itemCollectionIds.has(item.id)
          ? { collectionId: this.itemCollectionIds.get(item.id) as string }
          : {}),
        tags: item.tags,
        unread: item.unread,
        fav: item.fav,
        ...(item.trashedAt ? { trashedAt: item.trashedAt } : {}),
      });
    }
    const text = serializeWorkspaceState({
      collections: this.collections,
      items,
      itemLinks: this.linkCreatedAt,
      updatedAt: nowIsoSeconds(),
    });
    await writeTextFile(this.root, 'workspace-state.json', text);
    this.stateFingerprint = fingerprintOf(text);
  }

  /**
   * Companion-edit mirror touch (Slice 3.2C): notes/quotations live OUTSIDE the state mirror,
   * so a pure companion edit never changed its bytes — and Desktop's O(1) fingerprint check
   * would skip the companion resync forever. Rewriting the mirror refreshes `updated_at`,
   * flipping the fingerprint so `LibraryWorkspace::open` provably re-syncs companions.
   * Runs inside the same serialized mutation queue, so TD-13 conflict detection applies
   * exactly as it does for structural edits.
   */
  private async touchWorkspaceStateForCompanion(): Promise<void> {
    await this.persistWorkspaceState();
  }

  /**
   * State-only transaction: apply the memory mutation, persist `workspace-state.json`,
   * and roll the memory back wholesale when the write fails — the user-facing state
   * never diverges from what is actually on disk.
   */
  private async transactStateOnly<T>(mutate: () => T): Promise<T> {
    const prevItems = this.items;
    const prevCollections = this.collections;
    const prevLinks = new Map(this.linkCreatedAt);
    const prevLinkSet = new Set(this.links);
    const prevCollectionIds = new Map(this.itemCollectionIds);
    const result = mutate();
    try {
      await this.persistWorkspaceState();
    } catch (err) {
      this.items = prevItems;
      this.collections = prevCollections;
      this.linkCreatedAt.clear();
      for (const [k, v] of prevLinks) this.linkCreatedAt.set(k, v);
      this.links.clear();
      for (const k of prevLinkSet) this.links.add(k);
      this.itemCollectionIds.clear();
      for (const [k, v] of prevCollectionIds) this.itemCollectionIds.set(k, v);
      this.rebuildItemsById();
      this.invalidateQueryCaches();
      throw err;
    }
    return result;
  }

  /** Catalog transaction: same rollback discipline for `catalog.jsonl` mutations. */
  private async transactCatalog<T>(mutate: () => T): Promise<T> {
    const prevItems = this.items;
    const prevWire = new Map(this.wireRecords);
    const prevChildren = new Map(this.bundleChildren);
    const result = mutate();
    try {
      await this.persistCatalog();
    } catch (err) {
      this.items = prevItems;
      this.wireRecords.clear();
      for (const [k, v] of prevWire) this.wireRecords.set(k, v);
      this.bundleChildren.clear();
      for (const [k, v] of prevChildren) this.bundleChildren.set(k, v);
      this.rebuildItemsById();
      this.invalidateQueryCaches();
      throw err;
    }
    return result;
  }

  /** Preflight both shared files before a multi-file transaction (ingest/purge/patch). */
  private async assertSharedFilesUnchanged(): Promise<void> {
    this.assertStateMirrorIntact();
    await this.assertUnchanged('catalog.jsonl', this.catalogFingerprint);
    await this.assertUnchanged('workspace-state.json', this.stateFingerprint);
  }

  /**
   * Write refusal while the state mirror is corrupt (Slice 3.2C final review): the corrupt
   * file is user data we cannot parse but must never destroy — overwriting it with the
   * fail-soft default projection would reset every collection/tag/link in Desktop's
   * `state.db` on next open. The user must repair or move the file aside and reconnect.
   */
  private assertStateMirrorIntact(): void {
    if (this.stateMirrorCorrupt) {
      throw new Error(
        'workspace-state.json が破損しているため保存できません。ファイルを修復または退避してから再接続してください',
      );
    }
  }

  /** Canonical companion write location — first candidate of the read list (TD-12). */
  private companionWriteRelPath(item: ClipItem, kind: 'note' | 'quotation'): string | null {
    const rel = this.companionRelPaths(item, kind)[0];
    return rel && splitSafeRelativePath(rel) ? rel : null;
  }

  /** Legacy pre-TD-12 quotation location eligible for safe retirement (link-only items). */
  private legacyQuotationRelPath(item: ClipItem): string | null {
    if (!item.linkOnly && item.path) return null;
    const stem = item.fileStem ?? item.id;
    const rel = `notes/${item.id}/${stem}_quotation.md`;
    return splitSafeRelativePath(rel) ? rel : null;
  }

  /**
   * Writes `<stem>_note.md` (`# <title>_note` disk format) or deletes it for an empty
   * body, then mirrors the result into the content cache. File first, memory second —
   * a failed write leaves both memory and disk untouched.
   */
  private async persistNoteFile(item: ClipItem, bodyMarkdown: string): Promise<void> {
    const rel = this.companionWriteRelPath(item, 'note');
    if (!rel) throw new Error('メモの書込み先を解決できません（不正なクリップパス）');
    const trimmed = bodyMarkdown.trim();
    const nextDisk = trimmed ? formatNoteForDisk(item.title, trimmed) : null;
    const cache = this.cacheFor(item.id);

    // ADR-09: before overwriting or deleting, compare the live disk bytes against the
    // projection this backend last read or wrote. Externally diverged bytes are user
    // data — rescue them to `<stem>_note.conflict-<ts>.md` first, mirroring the
    // quotation-path contract (PR #14).
    const diskNow = await readTextFile(this.root, rel);
    const expected = cache.noteDiskProjection;
    const diverged =
      diskNow !== null && expected !== undefined && diskNow !== expected && diskNow !== nextDisk;
    if (diverged && diskNow !== null) {
      const stem = item.fileStem || item.id;
      const backupName = buildConflictBackupFileName(stem, nowIsoSeconds());
      const backupRel = rel.replace(/[^/]+$/, backupName);
      if (splitSafeRelativePath(backupRel)) {
        await writeTextFile(this.root, backupRel, diskNow);
      }
    }

    if (nextDisk !== null) {
      await writeTextFile(this.root, rel, nextDisk);
    } else {
      await removeWorkspaceEntry(this.root, rel);
    }
    cache.note = trimmed;
    cache.noteDiskProjection = nextDisk;
    this.invalidateQueryCaches(item.id);
  }

  /**
   * Writes `<stem>_quotation.md` with ADR-09 byte preservation: when the on-disk content
   * diverges from the projection this backend last read or wrote, the diverged bytes are
   * first rescued to `<stem>_quotation.conflict-<ts>.md` — external edits are never
   * silently overwritten. Zero markers delete the file (both canonical and legacy).
   * After a successful canonical write the pre-TD-12 legacy file is retired (TD-12).
   */
  /**
   * PR #14 retirement test: legacy pre-TD-12 bytes count as merely unmirrored — and retire
   * silently — when they match ANY expected pre-change projection: the serialization of the
   * marker set just written, whitespace-only content, the empty template, or the exact bytes
   * this backend last read/wrote (`quotationDiskProjection` before this write). Anything
   * else is externally diverged user data and must be preserved before retirement.
   */
  private isExpectedLegacyProjection(
    legacyContent: string,
    serialized: string,
    projectionBeforeWrite: string | null | undefined,
    item: ClipItem,
  ): boolean {
    if (legacyContent === serialized) return true;
    if (!legacyContent.trim()) return true;
    if (legacyContent === serializeQuotationMarkdown(item.title, [])) return true;
    if (projectionBeforeWrite !== undefined && legacyContent === projectionBeforeWrite) return true;
    return false;
  }

  private async persistQuotationFile(item: ClipItem, markers: readonly Marker[]): Promise<void> {
    const rel = this.companionWriteRelPath(item, 'quotation');
    if (!rel) throw new Error('引用の書込み先を解決できません（不正なクリップパス）');
    const cache = this.cacheFor(item.id);
    const serialized = serializeQuotationMarkdown(item.title, markers);
    // Pre-write projection — the baseline for judging whether legacy pre-TD-12 bytes are
    // merely unmirrored (silent retirement) or externally diverged user data (preserve).
    const projectionBeforeWrite = cache.quotationDiskProjection;

    const diskNow = await readTextFile(this.root, rel);
    const expected = cache.quotationDiskProjection;
    const diverged =
      diskNow !== null && expected !== undefined && diskNow !== expected && diskNow !== serialized;
    if (diverged && diskNow !== null) {
      const stem = item.fileStem ?? item.id;
      const backupName = buildConflictBackupFileName(stem, nowIsoSeconds()).replace(
        '_note.conflict-',
        '_quotation.conflict-',
      );
      const backupRel = rel.replace(/[^/]+$/, backupName);
      if (splitSafeRelativePath(backupRel)) {
        await writeTextFile(this.root, backupRel, diskNow);
      }
    }

    if (markers.length > 0) {
      await writeTextFile(this.root, rel, serialized);
      cache.quotationDiskProjection = serialized;
      // Canonical write succeeded — the pre-TD-12 compatibility file can retire safely.
      // PR #14 contract: retirement is SILENT when the legacy bytes match any expected
      // pre-change projection (they carry no unmirrored user data); only truly divergent
      // external bytes are preserved to `.conflict-*.md`.
      const legacy = this.legacyQuotationRelPath(item);
      if (legacy && legacy !== rel) {
        const legacyContent = await readTextFile(this.root, legacy);
        if (legacyContent !== null) {
          if (
            !this.isExpectedLegacyProjection(legacyContent, serialized, projectionBeforeWrite, item)
          ) {
            const stem = item.fileStem ?? item.id;
            const backupName = buildConflictBackupFileName(stem, nowIsoSeconds()).replace(
              '_note.conflict-',
              '_quotation.conflict-',
            );
            const backupRel = legacy.replace(/[^/]+$/, backupName);
            if (splitSafeRelativePath(backupRel)) {
              await writeTextFile(this.root, backupRel, legacyContent);
            }
          }
          await removeWorkspaceEntry(this.root, legacy);
        }
      }
    } else {
      await removeWorkspaceEntry(this.root, rel);
      cache.quotationDiskProjection = null;
      const legacy = this.legacyQuotationRelPath(item);
      if (legacy && legacy !== rel) {
        const legacyContent = await readTextFile(this.root, legacy);
        if (legacyContent !== null) {
          if (
            !this.isExpectedLegacyProjection(legacyContent, serialized, projectionBeforeWrite, item)
          ) {
            const stem = item.fileStem ?? item.id;
            const backupName = buildConflictBackupFileName(stem, nowIsoSeconds()).replace(
              '_note.conflict-',
              '_quotation.conflict-',
            );
            const backupRel = legacy.replace(/[^/]+$/, backupName);
            if (splitSafeRelativePath(backupRel)) {
              await writeTextFile(this.root, backupRel, legacyContent);
            }
          }
          await removeWorkspaceEntry(this.root, legacy);
        }
      }
    }
    cache.markers = [...markers];
    this.invalidateQueryCaches(item.id);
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
    // Synchronous generation capture (Slice 3.2A review finish): the sequence must be
    // taken BEFORE any await — a rapid A→B switch is then superseded even while the
    // content load is still in flight, not just after it settles.
    const selectionSeq = ++this.activeImageRequestSeq;
    const cache = await this.ensureItemContent(id);
    const body = cache?.body ?? item.body;
    let result: ClipItem = body && body !== item.body ? { ...item, body } : { ...item };

    // Image originals: vend a temporary ObjectURL for direct display (ADR-16 — the binary
    // itself never enters IndexedDB; URLs are revoked on item switch and dispose()).
    if (item.format === 'image') {
      const url = await this.imageObjectUrl(item, selectionSeq);
      if (url) result = { ...result, coverUrl: url };
    }
    return result;
  }

  /** Locates the original binary for an image item and returns a tracked ObjectURL. */
  private async imageObjectUrl(item: ClipItem, seq: number): Promise<string | null> {
    if (!item.path || !splitSafeRelativePath(item.path)) return null;
    // Generation guard (race fix): `seq` was captured synchronously by the caller before
    // its first await — a stale completion must neither revoke the live item's URL nor
    // register its own.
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

  /**
   * Original binary payload for the PDF/EPUB advanced viewers (REQ-DOC-03d, Slice 4A).
   * Reads `<clipDir>/original.pdf|original.epub` through the same traversal-validated
   * `readBinaryFile` path as every other workspace file — never IndexedDB.
   */
  async getOriginalBinary(itemId: string): Promise<Uint8Array | null> {
    const item = this.itemsById.get(itemId);
    if (!item?.path || !splitSafeRelativePath(item.path)) return null;
    // item.path canonically ends with '/' but nothing enforces it — normalize so a
    // trailing-slash-less path never produces 'clips/abcoriginal.pdf' lookups.
    const baseDir = item.path.replace(/\/+$/, '');
    for (const name of ['original.pdf', 'original.epub']) {
      const file = await readBinaryFile(this.root, `${baseDir}/${name}`);
      if (file) {
        // Defensive copy semantics come free here: arrayBuffer() always allocates fresh.
        return new Uint8Array(await file.arrayBuffer());
      }
    }
    return null;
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
    // Child pages render from their stored content — read lazily per expansion, fail-closed.
    // webclip-core copies the SOURCE CLIP'S DIRECTORY into `file_rel_path` (state.rs), so
    // a directory reference resolves through `original.html` / `article.md` inside it;
    // a direct file reference reads as-is (.md → body, otherwise originalHtml).
    return Promise.all(
      children.map(async (child) => {
        if (!splitSafeRelativePath(child.fileRelPath)) return child;
        const direct = await readTextFile(this.root, child.fileRelPath);
        if (direct !== null) {
          if (/\.md$/i.test(child.fileRelPath)) {
            return { ...child, body: direct };
          }
          return { ...child, originalHtml: direct };
        }
        const dir = child.fileRelPath.replace(/\/$/, '');
        const [originalHtml, article] = await Promise.all([
          readTextFile(this.root, `${dir}/original.html`),
          readTextFile(this.root, `${dir}/article.md`),
        ]);
        return {
          ...child,
          ...(originalHtml !== null ? { originalHtml } : {}),
          ...(article !== null ? { body: article } : {}),
        };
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
    // ADR-06 boundary normalization — the same clamp/coercion contract as every
    // other adapter, so a corrupt or hand-edited payload can never persist
    // out-of-range values regardless of which runtime wrote them.
    const next: AppSettings = { ...settings, ...normalizeAutoReadSettings(settings) };
    this.settings = next;
    persistStoredSettings(next);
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
    // ADR-09 detection must compare against the REAL disk bytes — the cached `getNote`
    // projection is exactly what goes stale when the file is edited externally.
    const item = this.itemsById.get(itemId);
    const raw = item ? await this.readCompanion(item, 'note') : null;
    const diskNote = raw !== null ? stripNoteDiskHeader(raw) : '';
    const diskHash = hashTextDeterministic(diskNote);
    // Refresh the projection baseline too: the divergent-bytes rescue in
    // persistNoteFile keys off this snapshot, so detection and preservation agree.
    if (item) this.cacheFor(itemId).noteDiskProjection = raw;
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

  // ---- Persistent mutations: every method below writes through the serialized queue ----

  async createCollection(name: string, parentId?: string | null): Promise<CollectionNode> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const cleaned = name.trim();
      if (!cleaned) throw new Error('コレクション名が空です');
      const id = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const node: CollectionNode = { id, name: cleaned, children: [] };
      return this.transactStateOnly(() => {
        const attach = (list: readonly CollectionNode[]): CollectionNode[] =>
          list.map((col) =>
            col.id === parentId
              ? { ...col, children: [...col.children, node] }
              : { ...col, children: attach(col.children) },
          );
        this.collections = parentId ? attach(this.collections) : [...this.collections, node];
        return node;
      });
    });
  }

  async addItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      if (sourceId && targetId && sourceId !== targetId) {
        await this.transactStateOnly(() => {
          const key = `${sourceId}\t${targetId}`;
          if (!this.links.has(key)) {
            this.links.add(key);
            this.linkCreatedAt.set(key, nowIsoSeconds());
          }
        });
      }
      return this.getItemLinks(sourceId);
    });
  }

  async removeItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.transactStateOnly(() => {
        const key = `${sourceId}\t${targetId}`;
        this.links.delete(key);
        this.linkCreatedAt.delete(key);
      });
      return this.getItemLinks(sourceId);
    });
  }

  async updateItemUrl(itemId: string, url: string): Promise<ClipItem | null> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const item = this.itemsById.get(itemId);
      const wire = this.wireRecords.get(itemId);
      if (!item || !wire) return null;
      const trimmed = url.trim();
      const nextHost = extractHostFromUrl(trimmed);
      const next: ClipItem = {
        ...item,
        url: trimmed,
        host: nextHost,
        updated: nowIsoSeconds().slice(0, 10),
      };
      return this.transactCatalog(() => {
        // Catalog-first ordering (Slice 2E): memory changes only travel with a committed
        // catalog write; on failure the rollback restores both untouched.
        this.wireRecords.set(itemId, {
          ...wire,
          url: trimmed,
          host: nextHost,
          updated_at: nowIsoSeconds(),
        });
        this.replaceItem(next);
        return next;
      });
    });
  }

  async ingestClip(input: IngestClipInput): Promise<IngestClipResult> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // Preflight both shared files before touching anything — a conflict detected here
      // means zero bytes were written and zero memory changed.
      await this.assertSharedFilesUnchanged();

      const canonicalUrl = normalizeCanonicalUrl(input.url);
      const nowIso = nowIsoSeconds();
      const today = nowIso.slice(0, 10);
      const maxBytes = this.settings.maxImportSizeMb * 1024 * 1024;
      const rawHtml =
        input.originalHtml && input.fileName?.toLowerCase().endsWith('.svg')
          ? sanitizeSvgContent(input.originalHtml)
          : input.originalHtml;
      const body = input.body ?? '';

      // Resolve the original binary payload: inline bytes or a session-staged asset.
      let assetBytes: Uint8Array | null = null;
      if (input.originalFileBytes) {
        assetBytes = input.originalFileBytes;
      } else if (input.assetToken) {
        const staged = this.stagedAssets.get(input.assetToken);
        if (staged) assetBytes = new Uint8Array(await staged.arrayBuffer());
      }

      const sizeBytes =
        input.sizeBytes ?? Math.max(body.length, rawHtml?.length ?? 0, assetBytes?.byteLength ?? 0);

      let warning = input.failureReason;
      const linkOnly = Boolean(input.linkOnly) || sizeBytes > maxBytes;
      if (sizeBytes > maxBytes && !warning) {
        warning = `ファイルサイズが上限（${this.settings.maxImportSizeMb} MB）を超えたためリンクのみ保存しました`;
      }

      // ---- rollback journal: created paths removed, overwritten bytes restored ----
      const createdPaths: string[] = [];
      const overwritten = new Map<string, string | Uint8Array>();
      const rollback = async (): Promise<void> => {
        for (const rel of [...createdPaths].reverse()) {
          try {
            await removeWorkspaceEntry(this.root, rel);
          } catch {
            // best-effort cleanup — the original error is the meaningful one.
          }
        }
        for (const [rel, bytes] of overwritten) {
          try {
            if (typeof bytes === 'string') await writeTextFile(this.root, rel, bytes);
            else await writeBinaryFile(this.root, rel, bytes);
          } catch {
            // best-effort restore.
          }
        }
      };
      const writeNew = async (
        rel: string,
        data: string | Uint8Array,
        binary = false,
      ): Promise<void> => {
        const existing = binary
          ? await readBinaryFile(this.root, rel)
          : await readTextFile(this.root, rel);
        if (existing !== null && !overwritten.has(rel)) {
          overwritten.set(
            rel,
            binary ? new Uint8Array(await (existing as File).arrayBuffer()) : (existing as string),
          );
        }
        if (binary) await writeBinaryFile(this.root, rel, data as Uint8Array);
        else await writeTextFile(this.root, rel, data as string);
        if (!overwritten.has(rel)) createdPaths.push(rel);
      };

      const policy = input.duplicatePolicy ?? 'detect';
      if (canonicalUrl && isWebCanonicalUrl(canonicalUrl)) {
        const existing = this.items.find(
          (it) => !it.trashedAt && normalizeCanonicalUrl(it.url) === canonicalUrl,
        );
        if (existing && policy !== 'create_new') {
          if (policy === 'detect') {
            return {
              status: 'duplicate_found',
              item: existing,
              canonicalUrl,
              ...(warning ? { warning } : {}),
            };
          }
          // ---- update path: merge into the existing clip ----
          const wire = this.wireRecords.get(existing.id);
          if (!wire) throw new Error('既存レコードの wire 情報が見つかりません');
          try {
            const hasPayload = Boolean(body || rawHtml || assetBytes);
            const acceptsPayload = hasPayload && !linkOnly;
            const targetPath =
              acceptsPayload && !existing.path
                ? `clips/${today.replace(/-/g, '/')}/${existing.id}-${sanitizeSlug(existing.title)}/`
                : existing.path;
            if (acceptsPayload && targetPath) {
              if (body) await writeNew(`${targetPath}article.md`, body);
              if (rawHtml) await writeNew(`${targetPath}original.html`, rawHtml);
              if (assetBytes) {
                await writeNew(
                  `${targetPath}${originalFileName(input.format, input.fileName)}`,
                  assetBytes,
                  true,
                );
              }
            }
            const mergedTags = [...new Set([...existing.tags, ...(input.tags ?? [])])];
            const assetPersisted = Boolean(assetBytes) && acceptsPayload;
            const nextLinkOnly = acceptsPayload ? false : Boolean(existing.linkOnly);
            const updatedWire: CatalogRecordWire = {
              ...wire,
              title: input.title.trim() || wire.title,
              excerpt: input.excerpt?.trim() || (body ? buildExcerpt(body) : wire.excerpt),
              size_bytes: sizeBytes > 0 ? sizeBytes : wire.size_bytes,
              updated_at: nowIso,
              path: acceptsPayload && !wire.path ? targetPath : wire.path,
              link_only: nextLinkOnly,
              ...(input.format === 'image' && assetPersisted
                ? { cover_path: originalFileName(input.format, input.fileName) }
                : {}),
            };
            const updated: ClipItem = {
              ...existing,
              title: updatedWire.title,
              tags: mergedTags,
              updated: today,
              path: updatedWire.path,
              excerpt: updatedWire.excerpt,
              size: sizeBytes > 0 ? formatSizeLabel(sizeBytes) : existing.size,
              linkOnly: nextLinkOnly,
              ...(input.format === 'image' && assetPersisted
                ? { coverPath: originalFileName(input.format, input.fileName) }
                : {}),
            };
            // Full rollback discipline (independent review #1): snapshot memory AND the
            // pre-mutation catalog bytes before touching either file.
            const catalogBytesBefore = await this.readCatalogBytes();
            const prevItems = this.items;
            const prevCollectionIds = new Map(this.itemCollectionIds);
            const restoreUpdateMemory = () => {
              this.wireRecords.set(existing.id, wire);
              this.items = prevItems;
              this.rebuildItemsById();
              this.itemCollectionIds.clear();
              for (const [k, v] of prevCollectionIds) this.itemCollectionIds.set(k, v);
              this.invalidateQueryCaches();
            };
            this.wireRecords.set(existing.id, updatedWire);
            let catalogCommitted = false;
            try {
              try {
                await this.persistCatalog();
                catalogCommitted = true;
              } catch (err) {
                // The catalog write itself failed — possibly a conflict, in which case the
                // externally edited file MUST NOT be rewritten by recovery. Restore memory
                // only; payload cleanup still runs in the shared catch below.
                restoreUpdateMemory();
                throw err;
              }
              if (mergedTags.length > 0 || acceptsPayload) {
                this.items = this.items.map((it) => (it.id === existing.id ? updated : it));
                this.rebuildItemsById();
                await this.persistWorkspaceState();
              }
            } catch (err) {
              restoreUpdateMemory();
              if (catalogCommitted && !(err instanceof WorkspaceWriteConflictError)) {
                try {
                  await this.restoreCatalogBytes(catalogBytesBefore);
                } catch {
                  // best-effort — the original error is surfaced regardless.
                }
              }
              // Payload files written by THIS ingest must never orphan — cleanup runs even
              // for conflict errors.
              await rollback();
              throw err;
            }
            this.items = this.items.map((it) => (it.id === existing.id ? updated : it));
            this.rebuildItemsById();
            const cache = this.contentCache.get(existing.id);
            if (cache) {
              delete cache.body;
              delete cache.originalHtml;
            }
            // Image overwrite invalidates the old ObjectURL — otherwise viewers keep
            // rendering the pre-update bytes until reconnect (independent review #1).
            if (acceptsPayload && existing.format === 'image') {
              const oldUrl = this.objectUrls.get(existing.id);
              if (oldUrl) {
                URL.revokeObjectURL(oldUrl);
                this.objectUrls.delete(existing.id);
              }
            }
            this.invalidateQueryCaches(existing.id);
            if (input.assetToken) this.stagedAssets.delete(input.assetToken);
            return {
              status: 'updated',
              item: updated,
              canonicalUrl,
              ...(warning ? { warning } : {}),
            };
          } catch (err) {
            await rollback();
            throw err;
          }
        }
      }

      // ---- create path: collision-free id + Desktop-identical directory layout ----
      const slug = sanitizeSlug(input.title.trim() || 'clip');
      const ymd = today.split('-');
      const yyyy = ymd[0] ?? '2026';
      const mm = ymd[1] ?? '01';
      const dd = ymd[2] ?? '01';
      const hhmm = nowIso.slice(11, 16).replace(':', '');
      const baseEntropy = hashTextDeterministic(`${nowIso}|${input.url}|${input.title}`);
      let attempt = 0;
      let id = '';
      for (;;) {
        const entropy =
          attempt === 0 ? baseEntropy : hashTextDeterministic(`${baseEntropy}|${attempt}`);
        const candidate = `wc-${yyyy}${mm}${dd}-${hhmm}-${entropy.slice(0, 4)}`;
        const dirRel = `clips/${yyyy}/${mm}/${dd}/${candidate}-${slug}`;
        const dirTaken =
          (await readTextFile(this.root, `${dirRel}/article.md`)) !== null ||
          (await readBinaryFile(this.root, `${dirRel}/original.html`)) !== null ||
          (await resolveDirectoryExists(this.root, dirRel));
        if (!dirTaken && !this.itemsById.has(candidate) && !this.wireRecords.has(candidate)) {
          id = candidate;
          break;
        }
        attempt += 1;
      }

      const relPath = linkOnly ? '' : `clips/${yyyy}/${mm}/${dd}/${id}-${slug}/`;
      const title =
        input.title.trim() || input.fileName?.trim() || input.url.trim() || '無題のクリップ';
      const host = extractHostFromUrl(input.url);
      const excerpt =
        input.excerpt?.trim() ||
        (warning ? `リンクのみ保存（${warning}）` : buildExcerpt(body || rawHtml || title));

      let assetPersisted = false;
      try {
        if (relPath) {
          if (body) await writeNew(`${relPath}article.md`, body);
          const assetCoversHtml =
            assetBytes !== null &&
            originalFileName(input.format, input.fileName) === 'original.html';
          if (rawHtml && !assetCoversHtml) {
            await writeNew(`${relPath}original.html`, rawHtml);
          }
          if (assetBytes) {
            await writeNew(
              `${relPath}${originalFileName(input.format, input.fileName)}`,
              assetBytes,
              true,
            );
            assetPersisted = true;
          }
        }

        const wire: CatalogRecordWire = {
          schema: 1,
          id,
          title,
          url: input.url.trim(),
          host,
          format: input.format,
          path: relPath,
          file_stem: slug,
          saved_at: nowIso,
          updated_at: nowIso,
          size_bytes: sizeBytes,
          excerpt,
          link_only: linkOnly,
          ...(input.format === 'image' && assetPersisted
            ? { cover_path: originalFileName(input.format, input.fileName) }
            : {}),
        };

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
          path: relPath,
          fileStem: slug,
          excerpt,
          size: formatSizeLabel(sizeBytes),
          body: linkOnly ? excerpt : body || excerpt,
          ...(linkOnly ? { linkOnly: true } : {}),
          ...(input.format === 'image' && assetPersisted
            ? { coverPath: originalFileName(input.format, input.fileName) }
            : {}),
        };

        // Commit sequence: catalog first, then the state mirror, then memory. Any failure
        // before the memory commit rolls the whole ingest back best-effort — byte-faithful
        // catalog restoration, and NEVER rewriting a catalog whose own write failed
        // (a conflict means the disk copy carries external edits that must survive).
        const catalogBytesBefore = await this.readCatalogBytes();
        const newCollectionId =
          flattenCollectionNodes(this.collections).find((c) => c.name === item.collection)?.id ??
          'unsorted';
        this.wireRecords.set(id, wire);
        let catalogCommitted = false;
        try {
          try {
            await this.persistCatalog();
            catalogCommitted = true;
          } catch (err) {
            this.wireRecords.delete(id);
            throw err;
          }
          this.items = [...this.items, item];
          this.itemCollectionIds.set(id, newCollectionId);
          this.rebuildItemsById();
          await this.persistWorkspaceState();
        } catch (err) {
          this.wireRecords.delete(id);
          this.items = this.items.filter((it) => it.id !== id);
          this.itemCollectionIds.delete(id);
          if (catalogCommitted && !(err instanceof WorkspaceWriteConflictError)) {
            try {
              await this.restoreCatalogBytes(catalogBytesBefore);
            } catch {
              // best-effort catalog rollback.
            }
          }
          // Payload cleanup runs even for conflict errors — orphans are never acceptable.
          await rollback();
          this.rebuildItemsById();
          this.invalidateQueryCaches();
          throw err;
        }

        this.invalidateQueryCaches(id);
        if (input.assetToken) this.stagedAssets.delete(input.assetToken);
        return {
          status: 'created',
          item,
          canonicalUrl,
          ...(warning ? { warning } : {}),
        };
      } catch (err) {
        // Outer safety net: payload files written by this ingest never orphan, even when
        // the failure was a shared-file conflict.
        await rollback();
        throw err;
      }
    });
  }

  async stageClipAsset(data: Blob): Promise<string | null> {
    // Session-memory-only staging (ADR-05 / REQ-DUAL-03c): the bytes never touch
    // IndexedDB — they live exactly until ingest commit, discard, or dispose().
    this.stagedAssetSeq += 1;
    const token = `fs-stage-${Date.now().toString(36)}-${this.stagedAssetSeq}`;
    this.stagedAssets.set(token, data);
    return token;
  }

  async discardClipAsset(token: string): Promise<void> {
    this.stagedAssets.delete(token);
  }

  async reorderBundleChildren(
    bundleId: string,
    childIds: readonly string[],
  ): Promise<readonly BundleChild[]> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const existing = this.bundleChildren.get(bundleId);
      const wire = this.wireRecords.get(bundleId);
      if (!existing || !wire) return [];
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
      return this.transactCatalog(() => {
        // The wire child order IS the sort order on disk — rewrite the children array in
        // the new order while preserving every per-child timestamp byte (Rust parity).
        const wireChildren = [...(wire.children ?? [])];
        const wireById = new Map(wireChildren.map((c) => [c.id, c]));
        const nextWireChildren = [];
        for (const child of reordered) {
          const wc = wireById.get(child.id);
          if (wc) nextWireChildren.push(wc);
        }
        this.wireRecords.set(bundleId, {
          ...wire,
          updated_at: nowIsoSeconds(),
          children: nextWireChildren,
        });
        this.bundleChildren.set(bundleId, reordered);
        return reordered;
      });
    });
  }

  async createBundle(itemIds: readonly string[], title?: string): Promise<ClipItem | null> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const sources = itemIds
        .map((id) => this.itemsById.get(id))
        .filter((i): i is ClipItem => Boolean(i && i.format !== 'bundle' && !i.trashedAt));
      if (sources.length < 2) return null;

      const first = sources[0];
      if (!first) return null;
      const nowIso = nowIsoSeconds();
      const stamp = nowIso.replace(/[-:TZ]/g, '');
      const bundleId = `wc-bundle-${stamp.slice(0, 14)}`;
      if (this.itemsById.has(bundleId)) return null;
      const bundleTitle = title?.trim() || `${first.title} ほか ${sources.length - 1} 件`;
      const mergedTags = [...new Set(sources.flatMap((s) => s.tags))];
      const today = nowIso.slice(0, 10);

      const children: BundleChild[] = sources.map((src, idx) => ({
        id: `${bundleId}-p${idx + 1}`,
        bundleId,
        sortOrder: (idx + 1) * 10,
        title: src.title,
        url: src.url,
        host: src.host,
        // Rust parity: the child points at the source clip DIRECTORY — the original
        // files stay in place when the source rows leave the catalog.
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
        saved: today,
        updated: today,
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
      const childWires = sources.map((src, idx) => {
        const srcWire = this.wireRecords.get(src.id);
        return {
          id: `${bundleId}-p${idx + 1}`,
          title: src.title,
          url: src.url,
          host: src.host,
          file_rel_path: src.path || `pages/p${idx + 1}.md`,
          saved_at: srcWire?.saved_at ?? `${src.saved}T00:00:00Z`,
          updated_at: srcWire?.updated_at ?? `${src.updated}T00:00:00Z`,
          size_bytes: srcWire?.size_bytes ?? 0,
          excerpt: src.excerpt,
          headings: [],
        };
      });

      const bundleWire: CatalogRecordWire = {
        schema: 1,
        id: bundleId,
        title: bundleTitle,
        url: first.url,
        host: first.host,
        format: 'bundle',
        path: '',
        file_stem: bundleId,
        saved_at: nowIso,
        updated_at: nowIso,
        size_bytes: childWires.reduce((sum, c) => sum + (c.size_bytes ?? 0), 0),
        excerpt: `${sources.length} つのページをまとめたバンドル`,
        link_only: false,
        pages: sources.length,
        children: childWires,
      };

      // Catalog AND state both change: sources vanish (their rows and links must not
      // linger) while the bundle inherits collection/tags/fav/unread. Persist both files
      // with full rollback — memory and disk never diverge (Codex P2 5106428580).
      await this.assertSharedFilesUnchanged();
      const snapshot = {
        wire: new Map(this.wireRecords),
        items: this.items,
        children: new Map(this.bundleChildren),
        collectionIds: new Map(this.itemCollectionIds),
        links: new Set(this.links),
        linkCreatedAt: new Map(this.linkCreatedAt),
      };
      let catalogCommitted = false;
      const catalogBytesBefore = await this.readCatalogBytes();
      try {
        for (const id of removeSet) {
          this.wireRecords.delete(id);
        }
        this.wireRecords.set(bundleId, bundleWire);
        this.items = [bundleItem, ...this.items.filter((i) => !removeSet.has(i.id))];
        this.rebuildItemsById();
        this.bundleChildren.set(bundleId, children);
        // The bundle inherits the first source's collection row linkage.
        const inheritedCollection = this.itemCollectionIds.get(first.id) ?? 'unsorted';
        for (const id of removeSet) this.itemCollectionIds.delete(id);
        this.itemCollectionIds.set(bundleId, inheritedCollection);
        // Links pointing at merged-away sources dangle — drop every edge touching them.
        for (const pair of [...this.links]) {
          const sep = pair.indexOf('\t');
          const s = pair.slice(0, sep);
          const t = pair.slice(sep + 1);
          if (removeSet.has(s) || removeSet.has(t)) {
            this.links.delete(pair);
            this.linkCreatedAt.delete(pair);
          }
        }
        this.invalidateQueryCaches();
        await this.persistCatalog();
        catalogCommitted = true;
        await this.persistWorkspaceState();
        return bundleItem;
      } catch (err) {
        this.wireRecords.clear();
        for (const [k, v] of snapshot.wire) this.wireRecords.set(k, v);
        this.items = snapshot.items;
        this.rebuildItemsById();
        this.bundleChildren.clear();
        for (const [k, v] of snapshot.children) this.bundleChildren.set(k, v);
        this.itemCollectionIds.clear();
        for (const [k, v] of snapshot.collectionIds) this.itemCollectionIds.set(k, v);
        this.links.clear();
        for (const k of snapshot.links) this.links.add(k);
        this.linkCreatedAt.clear();
        for (const [k, v] of snapshot.linkCreatedAt) this.linkCreatedAt.set(k, v);
        this.invalidateQueryCaches();
        // Best-effort catalog restoration only when the catalog commit actually landed —
        // if persistCatalog itself failed (incl. conflict), the disk file must not be
        // touched again.
        if (catalogCommitted && !(err instanceof WorkspaceWriteConflictError)) {
          try {
            await this.restoreCatalogBytes(catalogBytesBefore);
          } catch {
            // best-effort — the original error is surfaced regardless.
          }
        }
        throw err;
      }
    });
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const item = this.itemsById.get(id);
      if (!item) return null;
      const next: ClipItem = { ...item, fav: !item.fav };
      return this.transactStateOnly(() => {
        this.replaceItem(next);
        return next;
      });
    });
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const item = this.itemsById.get(id);
      if (!item) return null;
      const next: ClipItem = { ...item, unread: !item.unread };
      return this.transactStateOnly(() => {
        this.replaceItem(next);
        return next;
      });
    });
  }

  async setItemsRead(ids: readonly string[], unread: boolean): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.transactStateOnly(() => {
        const target = new Set(ids);
        this.items = this.items.map((it) => (target.has(it.id) ? { ...it, unread } : it));
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async addTagToItems(ids: readonly string[], tag: string): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const cleaned = tag.trim();
      if (!cleaned) return;
      await this.transactStateOnly(() => {
        const target = new Set(ids);
        this.items = this.items.map((it) => {
          if (!target.has(it.id) || it.tags.includes(cleaned)) return it;
          return { ...it, tags: [...it.tags, cleaned] };
        });
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async removeTagFromItems(ids: readonly string[], tag: string): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      const cleaned = tag.trim().toLowerCase();
      if (!cleaned) return;
      await this.transactStateOnly(() => {
        const target = new Set(ids);
        this.items = this.items.map((it) => {
          if (!target.has(it.id)) return it;
          return { ...it, tags: it.tags.filter((t) => t.toLowerCase() !== cleaned) };
        });
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async moveItemsToCollection(ids: readonly string[], collectionNameOrId: string): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.transactStateOnly(() => {
        const flat = flattenCollectionNodes(this.collections);
        // Id match wins over name match — duplicate display names must never pull an item
        // into the wrong row (Codex P2).
        const col =
          flat.find((c) => c.id === collectionNameOrId) ??
          flat.find((c) => c.name === collectionNameOrId);
        const nextName = col?.name ?? collectionNameOrId;
        const target = new Set(ids);
        this.items = this.items.map((it) => {
          if (!target.has(it.id)) return it;
          if (col) this.itemCollectionIds.set(it.id, col.id);
          else this.itemCollectionIds.delete(it.id);
          return { ...it, collection: nextName };
        });
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async trashItems(ids: readonly string[]): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.transactStateOnly(() => {
        const ts = nowIsoSeconds();
        const target = new Set(ids);
        this.items = this.items.map((it) =>
          target.has(it.id) ? { ...it, trashedAt: ts, trashedBy: 'local' } : it,
        );
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async restoreItems(ids: readonly string[]): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.transactStateOnly(() => {
        const target = new Set(ids);
        this.items = this.items.map((it) => {
          if (!target.has(it.id)) return it;
          const { trashedAt: _t, trashedBy: _b, ...rest } = it;
          return rest;
        });
        this.rebuildItemsById();
        this.invalidateQueryCaches();
      });
    });
  }

  async purgeItems(ids: readonly string[]): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.assertSharedFilesUnchanged();
      const target = new Set(ids);
      const purged = this.items.filter((it) => target.has(it.id));

      // Full rollback snapshot (Codex P2 5106428585): every mutation below must be
      // reversible so memory and disk never diverge on either file's write failure.
      const snapshot = {
        wire: new Map(this.wireRecords),
        items: this.items,
        collectionIds: new Map(this.itemCollectionIds),
        links: new Set(this.links),
        linkCreatedAt: new Map(this.linkCreatedAt),
      };
      const restoreMemory = () => {
        this.wireRecords.clear();
        for (const [k, v] of snapshot.wire) this.wireRecords.set(k, v);
        this.items = snapshot.items;
        this.rebuildItemsById();
        this.itemCollectionIds.clear();
        for (const [k, v] of snapshot.collectionIds) this.itemCollectionIds.set(k, v);
        this.links.clear();
        for (const k of snapshot.links) this.links.add(k);
        this.linkCreatedAt.clear();
        for (const [k, v] of snapshot.linkCreatedAt) this.linkCreatedAt.set(k, v);
        this.invalidateQueryCaches();
      };

      // Catalog first, state second, memory last — the memory commit only happens for a
      // fully persisted purge (Slice 2E ordering).
      const catalogBytesBefore = await this.readCatalogBytes();
      for (const id of target) this.wireRecords.delete(id);
      try {
        await this.persistCatalog();
      } catch (err) {
        // The catalog write itself failed (possibly a conflict) — restore memory only;
        // the on-disk catalog must not be touched again.
        restoreMemory();
        throw err;
      }
      this.items = this.items.filter((it) => !target.has(it.id));
      this.rebuildItemsById();
      for (const id of target) this.itemCollectionIds.delete(id);
      // Purged items must not leave dangling edges in the mirror.
      for (const pair of [...this.links]) {
        const sep = pair.indexOf('\t');
        if (target.has(pair.slice(0, sep)) || target.has(pair.slice(sep + 1))) {
          this.links.delete(pair);
          this.linkCreatedAt.delete(pair);
        }
      }
      try {
        await this.persistWorkspaceState();
      } catch (err) {
        restoreMemory();
        // The catalog commit DID land — byte-restore it best-effort so disk agrees with
        // memory. Never touch the file again when the state failure was itself a conflict.
        if (!(err instanceof WorkspaceWriteConflictError)) {
          try {
            await this.restoreCatalogBytes(catalogBytesBefore);
          } catch {
            // best-effort — the original error is surfaced regardless.
          }
        }
        throw err;
      }

      // Owned-directory deletion is strictly validated: only the item's own clip dir plus
      // its link-only companion dirs — path validation is fail-closed, so a corrupt
      // catalog path can never delete outside the workspace.
      for (const item of purged) {
        const rels = [`notes/${item.id}`, `quotes/${item.id}`];
        if (item.path) rels.unshift(item.path.replace(/\/$/, ''));
        for (const rel of rels) {
          if (!splitSafeRelativePath(rel)) continue;
          try {
            await removeWorkspaceEntry(this.root, rel, { recursive: true });
          } catch {
            // Best-effort: the catalog row is already gone — leftover files are inert.
          }
        }
        const url = this.objectUrls.get(item.id);
        if (url) {
          URL.revokeObjectURL(url);
          this.objectUrls.delete(item.id);
        }
        this.contentCache.delete(item.id);
        this.bundleChildren.delete(item.id);
      }
      this.invalidateQueryCaches();
    });
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // Preflight BEFORE touching companion bytes: the mirror touch at the end is the
      // conflict-detection point, and a conflict discovered only after the companion
      // write would leave shared user data altered by a rejected operation (TD-13).
      await this.assertSharedFilesUnchanged();
      const item = this.itemsById.get(itemId);
      if (!item) return;
      await this.persistNoteFile(item, markdown);
      await this.touchWorkspaceStateForCompanion();
    });
  }

  async resolveNoteConflict(
    itemId: string,
    viewerNote: string,
    resolution: ConflictResolution,
  ): Promise<ConflictResolutionResult> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // TD-13 preflight before any companion byte is written — a conflict found
      // only at the mirror touch would leave shared data altered by a rejected write.
      await this.assertSharedFilesUnchanged();
      const item = this.itemsById.get(itemId);
      if (!item) throw new Error('対象アイテムが見つかりません');
      const stem = item.fileStem ?? item.id;
      // Read the CURRENT disk bytes — the conflict resolution must decide against what
      // is actually there, not against a possibly stale cache (ADR-09).
      const rel = this.companionWriteRelPath(item, 'note');
      if (!rel) throw new Error('メモの書込み先を解決できません（不正なクリップパス）');
      const diskRaw = await readTextFile(this.root, rel);
      const externalNote = diskRaw !== null ? stripNoteDiskHeader(diskRaw) : '';
      const cleanedViewer = viewerNote.trim();
      const conflictFile = buildConflictBackupFileName(stem, nowIsoSeconds());

      const winner = resolution === 'keep_external' ? externalNote : cleanedViewer;
      const loser = resolution === 'keep_external' ? cleanedViewer : externalNote;

      // The losing side is byte-preserved next to the note before anything is written.
      const backupRel = rel.replace(/[^/]+$/, conflictFile);
      if (loser && splitSafeRelativePath(backupRel)) {
        await writeTextFile(this.root, backupRel, loser);
      }

      if (winner) {
        await writeTextFile(this.root, rel, formatNoteForDisk(item.title, winner));
      } else {
        await removeWorkspaceEntry(this.root, rel);
      }
      const cache = this.cacheFor(item.id);
      cache.note = winner;
      cache.noteDiskProjection = winner ? formatNoteForDisk(item.title, winner) : null;
      this.invalidateQueryCaches(item.id);
      await this.touchWorkspaceStateForCompanion();

      return {
        activeNote: winner,
        activeHash: hashTextDeterministic(winner),
        conflictFile,
      };
    });
  }

  async upsertMarker(marker: Marker): Promise<Marker> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // TD-13 preflight before any companion byte is written — a conflict found
      // only at the mirror touch would leave shared data altered by a rejected write.
      await this.assertSharedFilesUnchanged();
      const item = this.itemsById.get(marker.itemId);
      if (!item) throw new Error('対象アイテムが見つかりません');
      await this.ensureItemContent(marker.itemId);
      const cache = this.cacheFor(marker.itemId);
      const current = [...(cache.markers ?? [])];
      const normalized: Marker = { ...marker, color: normalizeMarkerColor(marker.color) };
      const idx = current.findIndex((m) => m.id === normalized.id);
      if (idx >= 0) current[idx] = normalized;
      else current.push(normalized);
      await this.persistQuotationFile(item, current);
      await this.touchWorkspaceStateForCompanion();
      return normalized;
    });
  }

  async deleteMarker(itemId: string, markerId: string): Promise<void> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // TD-13 preflight before any companion byte is written — a conflict found
      // only at the mirror touch would leave shared data altered by a rejected write.
      await this.assertSharedFilesUnchanged();
      const item = this.itemsById.get(itemId);
      if (!item) return;
      await this.ensureItemContent(itemId);
      const cache = this.cacheFor(itemId);
      const next = (cache.markers ?? []).filter((m) => m.id !== markerId);
      await this.persistQuotationFile(item, next);
      await this.touchWorkspaceStateForCompanion();
    });
  }

  async replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      // TD-13 preflight before any companion byte is written — a conflict found
      // only at the mirror touch would leave shared data altered by a rejected write.
      await this.assertSharedFilesUnchanged();
      const item = this.itemsById.get(itemId);
      if (!item) return [];
      await this.ensureItemContent(itemId);
      const normalized = markers.map((m) => ({
        ...m,
        itemId,
        color: normalizeMarkerColor(m.color),
      }));
      await this.persistQuotationFile(item, normalized);
      await this.touchWorkspaceStateForCompanion();
      return this.getMarkers(itemId);
    });
  }

  async applyPatch(patch: WebclipPatch): Promise<PatchApplyReport> {
    return this.enqueueMutation(async () => {
      this.assertLive();
      await this.assertSharedFilesUnchanged();
      // The merge runs against the full in-memory projection — lazy content must be
      // materialized first so notes/markers compare against real current state.
      await this.whenIndexed();
      for (const change of patch.items) {
        await this.ensureItemContent(change.itemId);
      }

      const markersByItem = new Map<string, readonly Marker[]>();
      const notes = new Map<string, string>();
      for (const item of this.items) {
        const cache = this.contentCache.get(item.id);
        if (cache?.markers) markersByItem.set(item.id, cache.markers);
        if (cache?.note) notes.set(item.id, cache.note);
      }

      const merged = mergeWebclipPatchInMemory({
        patch,
        items: this.items,
        markersByItem,
        notes,
      });

      // Persist per-item companion changes first, then the state mirror wholesale.
      const prevNotes = notes;
      const itemIds = new Set(patch.items.map((c) => c.itemId));
      // ALL rollback snapshots capture here — before ANY write. The companion writes below
      // mutate the shared cache objects in place (`persistNoteFile` sets `cache.note`), so
      // snapshots taken afterwards would hold post-patch values and rollback would restore
      // exactly what it was meant to undo.
      const priorItems = this.items;
      const priorCollectionIds = new Map(this.itemCollectionIds);
      const priorCache = new Map<string, ItemContentCache>();
      for (const [id, cache] of this.contentCache) {
        const copy: ItemContentCache = { ...cache };
        if (cache.markers) copy.markers = [...cache.markers];
        else delete copy.markers;
        priorCache.set(id, copy);
      }
      const companionRollback = new Map<
        string,
        { note: string | null | undefined; quotation: string | null | undefined }
      >();
      for (const itemId of itemIds) {
        const cache = this.contentCache.get(itemId);
        if (cache) {
          companionRollback.set(itemId, {
            note: cache.noteDiskProjection,
            quotation: cache.quotationDiskProjection,
          });
        }
      }
      for (const itemId of itemIds) {
        const item = this.itemsById.get(itemId);
        if (!item) continue;
        const nextMarkers = merged.markersByItem.get(itemId) ?? [];
        const prevMarkers = markersByItem.get(itemId) ?? [];
        const markersChanged =
          nextMarkers.length !== prevMarkers.length ||
          JSON.stringify(nextMarkers) !== JSON.stringify(prevMarkers);
        if (markersChanged) {
          await this.persistQuotationFile(item, nextMarkers);
        }
        const nextNote = merged.notes.get(itemId) ?? '';
        const prevNote = prevNotes.get(itemId) ?? '';
        if (nextNote !== prevNote) {
          await this.persistNoteFile(item, nextNote);
        }
      }

      // ADR-09 conflict backups produced by the merge become real files next to the note.
      // Ownership must resolve through the itemId that actually conflicted (recorded in
      // the merge report) — duplicate fileStems across different clips make any
      // stem-prefix lookup ambiguous (independent review #2).
      const conflictOwnerByFile = new Map<string, string>();
      for (const conflict of merged.report.conflicts) {
        if (conflict.conflictFile) conflictOwnerByFile.set(conflict.conflictFile, conflict.itemId);
      }
      for (const [fileName, content] of merged.conflictFiles.entries()) {
        const ownerId = conflictOwnerByFile.get(fileName);
        const owner = ownerId ? this.itemsById.get(ownerId) : undefined;
        const rel = owner
          ? (this.companionWriteRelPath(owner, 'note') ?? '').replace(/[^/]+$/, fileName)
          : '';
        if (rel && splitSafeRelativePath(rel)) {
          await writeTextFile(this.root, rel, content);
        }
      }

      // Item-level state changes ride the state mirror — memory commits last, and any
      // failure restores the pre-patch projections so memory never diverges from disk.
      this.items = [...merged.items];
      this.rebuildItemsById();
      for (const itemId of itemIds) {
        const cache = this.contentCache.get(itemId);
        if (cache) {
          cache.note = merged.notes.get(itemId) ?? cache.note ?? '';
          cache.markers = [...(merged.markersByItem.get(itemId) ?? cache.markers ?? [])];
        }
        // Collection changes in the patch re-link the authoritative row id.
        const patched = this.itemsById.get(itemId);
        if (patched) {
          const flat = flattenCollectionNodes(this.collections);
          const col = flat.find((c) => c.name === patched.collection);
          if (col) this.itemCollectionIds.set(itemId, col.id);
        }
      }
      try {
        await this.persistWorkspaceState();
      } catch (err) {
        this.items = priorItems;
        this.rebuildItemsById();
        this.itemCollectionIds.clear();
        for (const [k, v] of priorCollectionIds) this.itemCollectionIds.set(k, v);
        this.contentCache.clear();
        for (const [id, cache] of priorCache) this.contentCache.set(id, cache);
        // Best-effort companion byte restoration: the companion files were written before
        // the state mirror, so a state failure must not leave disk ahead of memory.
        for (const [itemId, proj] of companionRollback) {
          const item = this.itemsById.get(itemId);
          if (!item) continue;
          try {
            const noteRel = this.companionWriteRelPath(item, 'note');
            if (noteRel && proj.note !== undefined) {
              if (proj.note === null) await removeWorkspaceEntry(this.root, noteRel);
              else await writeTextFile(this.root, noteRel, proj.note);
            }
            const quoteRel = this.companionWriteRelPath(item, 'quotation');
            if (quoteRel && proj.quotation !== undefined) {
              if (proj.quotation === null) await removeWorkspaceEntry(this.root, quoteRel);
              else await writeTextFile(this.root, quoteRel, proj.quotation);
            }
          } catch {
            // best-effort — the original error is surfaced regardless.
          }
        }
        this.invalidateQueryCaches();
        throw err;
      }
      this.invalidateQueryCaches();
      return merged.report;
    });
  }

  async exportBackup(): Promise<BackupResult> {
    // Backup export is a READ-side snapshot, not a workspace mutation — implement it
    // honestly. Content must be complete before serializing, so settle the background
    // index first; a partial snapshot would silently drop markers/notes the user has.
    await this.whenIndexed();
    this.assertLive();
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
    // Workspace mode has no `index.db` — the "rebuild" is a full content re-scan of the
    // in-memory index: companion Markdown and article bodies are re-read from disk so
    // external edits become searchable. Idempotent while a pass is already running.
    if (!this.rebuildRunning) {
      this.rebuildRunning = true;
      this.indexingComplete = false;
      this.bodyIndexedCount = 0;
      this.contentCache.clear();
      this.invalidateQueryCaches();
      this.indexPromise = this.buildContentIndex().finally(() => {
        this.rebuildRunning = false;
      });
    }
    return this.getIndexRebuildStatus();
  }

  async openInExternalEditor(itemId: string, kind: 'note' | 'quotation'): Promise<string> {
    // No external editor can be launched from a browser sandbox — return the honest
    // workspace-relative path so the UI can display it, matching MemoryBackend semantics.
    const item = this.itemsById.get(itemId);
    const stem = item?.fileStem ?? itemId;
    return `${stem}_${kind}.md`;
  }

  async revealInFileManager(itemId: string): Promise<string> {
    // Browsers cannot shell out to a file manager — the honest answer is the path itself.
    const item = this.itemsById.get(itemId);
    return item?.path ?? '';
  }

  /** Test/diagnostic hook: resolves when background content indexing has completed. */
  async whenIndexed(): Promise<void> {
    await this.indexPromise;
  }
}
