import { Channel, type InvokeArgs, type InvokeOptions, invoke } from '@tauri-apps/api/core';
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
  type IndexRebuildPhase,
  type IndexRebuildStatus,
  type IngestClipInput,
  type IngestClipResult,
  type ItemLinkRef,
  type ItemLinksData,
  type ListPage,
  type ListQuery,
  MAX_LIST_PAGE_SIZE,
  type Marker,
  type NavCounts,
  normalizeMarkerColor,
  type PatchApplyReport,
  type RaindropConnectionErrorKind,
  type RaindropConnectionTestResult,
  type RaindropSyncConflict,
  type RaindropSyncRunResult,
  type RaindropSyncStatus,
  type SetRaindropTokenOutcome,
  type WebclipPatch,
} from '../../core/types/clip';

/**
 * Typed Tauri 2 Read/Write IPC bindings & runtime boundary validators (Phase 1A + 2A + 2B + 3).
 *
 * Strategy (docs/exec-plans/active/00-master-development-plan.md):
 * - Mirrors `src-tauri/src/commands.rs` 1:1 (camelCase wire DTOs from `webclip-core::model`).
 * - Keeps all `@tauri-apps/*` imports strictly inside `src/adapters/tauri/` (REQ-DUAL-01).
 * - Enforces runtime boundary validation on every IPC payload.
 */

export type IpcInvokeFn = <T>(
  cmd: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
) => Promise<T>;

export type BundleChildDto = BundleChild;

const INGEST_ASSET_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Streams an asset to the desktop disk-spool staging area in bounded chunks so neither
 * the WebView nor the Rust side ever holds the whole payload in memory at once (Slice 1B).
 * Frame format: `[1 byte token_len][token utf-8][chunk bytes]` because raw IPC bodies
 * cannot carry sideband metadata.
 */
async function stageAssetChunked(invoker: IpcInvokeFn, data: Blob): Promise<string> {
  const token = assertString(
    await invoker<unknown>('begin_ingest_asset', { sizeBytes: data.size }),
    'begin_ingest_asset',
  );
  const tokenBytes = new TextEncoder().encode(token);
  try {
    for (let offset = 0; offset < data.size; offset += INGEST_ASSET_CHUNK_BYTES) {
      const slice = data.slice(offset, Math.min(offset + INGEST_ASSET_CHUNK_BYTES, data.size));
      const chunk = new Uint8Array(await slice.arrayBuffer());
      const frame = new Uint8Array(1 + tokenBytes.length + chunk.length);
      frame[0] = tokenBytes.length;
      frame.set(tokenBytes, 1);
      frame.set(chunk, 1 + tokenBytes.length);
      await invoker<unknown>('append_ingest_asset_chunk', frame);
    }
  } catch (err) {
    try {
      await invoker<void>('discard_ingest_asset', { token });
    } catch {
      // best-effort release of the partial spool
    }
    throw err;
  }
  return token;
}

export interface TauriIpcBindings {
  ping(): Promise<string>;
  listCollections(): Promise<readonly CollectionNode[]>;
  createCollection(name: string, parentId?: string | null): Promise<CollectionNode>;
  listKnownTags(): Promise<readonly string[]>;
  getNavCounts(): Promise<NavCounts>;
  queryItemsPage(query: ListQuery): Promise<ListPage>;
  queryItemIds(query: ListQuery): Promise<readonly string[]>;
  findItemPositionsInQuery(
    query: ListQuery,
    ids: readonly string[],
  ): Promise<readonly (number | null)[]>;
  getItemsByIds(ids: readonly string[]): Promise<readonly ClipItem[]>;
  searchLinkCandidates(sourceId: string, text: string): Promise<readonly ItemLinkRef[]>;
  getItem(id: string): Promise<ClipItem | null>;
  getOriginalHtml(itemId: string): Promise<string | null>;
  getOriginalBinary(itemId: string): Promise<Uint8Array | null>;
  getMarkers(itemId: string): Promise<readonly Marker[]>;
  getNote(itemId: string): Promise<string>;
  getItemLinks(itemId: string): Promise<ItemLinksData>;
  addItemLink(sourceId: string, targetId: string): Promise<ItemLinksData>;
  removeItemLink(sourceId: string, targetId: string): Promise<ItemLinksData>;
  updateItemUrl(itemId: string, url: string): Promise<ClipItem | null>;
  ingestClip(input: IngestClipInput): Promise<IngestClipResult>;
  checkDuplicateClip(url: string): Promise<ClipItem | null>;
  stageClipAsset(data: Blob): Promise<string>;
  discardClipAsset(token: string): Promise<void>;
  getBundleChildren(bundleId: string): Promise<readonly BundleChild[]>;
  reorderBundleChildren(
    bundleId: string,
    childIds: readonly string[],
  ): Promise<readonly BundleChild[]>;
  createBundle(itemIds: readonly string[], title?: string): Promise<ClipItem | null>;
  toggleFav(id: string): Promise<ClipItem | null>;
  toggleRead(id: string): Promise<ClipItem | null>;
  setItemsRead(ids: readonly string[], unread: boolean): Promise<void>;
  addTagToItems(ids: readonly string[], tag: string): Promise<void>;
  removeTagFromItems(ids: readonly string[], tag: string): Promise<void>;
  moveItemsToCollection(ids: readonly string[], collectionNameOrId: string): Promise<void>;
  trashItems(ids: readonly string[]): Promise<void>;
  restoreItems(ids: readonly string[]): Promise<void>;
  purgeItems(ids: readonly string[]): Promise<void>;
  saveNote(itemId: string, markdown: string): Promise<void>;
  checkExternalNoteChange(itemId: string, lastKnownHash: string): Promise<ExternalNoteChange>;
  resolveNoteConflict(
    itemId: string,
    viewerNote: string,
    resolution: ConflictResolution,
  ): Promise<ConflictResolutionResult>;
  upsertMarker(marker: Marker): Promise<Marker>;
  deleteMarker(itemId: string, markerId: string): Promise<void>;
  replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]>;
  exportPatch(): Promise<WebclipPatch>;
  applyPatch(patch: WebclipPatch): Promise<PatchApplyReport>;
  getAppSettings(): Promise<AppSettings>;
  saveAppSettings(settings: AppSettings): Promise<AppSettings>;
  listSystemFonts(): Promise<readonly string[]>;
  exportBackup(): Promise<BackupResult>;
  clearCache(): Promise<void>;
  getIndexRebuildStatus(): Promise<IndexRebuildStatus>;
  startIndexRebuild(): Promise<IndexRebuildStatus>;
  openInExternalEditor(itemId: string, kind: 'note' | 'quotation'): Promise<string>;
  revealInFileManager(itemId: string): Promise<string>;
  getRaindropSyncStatus(): Promise<RaindropSyncStatus>;
  setRaindropToken(token: string, verify?: boolean): Promise<SetRaindropTokenOutcome>;
  clearRaindropToken(): Promise<RaindropSyncStatus>;
  testRaindropConnection(): Promise<RaindropConnectionTestResult>;
  runRaindropSync(fullReconcile?: boolean): Promise<RaindropSyncRunResult>;
  listSyncConflicts(): Promise<readonly RaindropSyncConflict[]>;
  resolveSyncConflict(conflictId: string, resolution: string): Promise<RaindropSyncStatus>;
}

/** @deprecated Alias kept for backward compatibility with Phase 1A imports. */
export type ReadOnlyIpcBindings = TauriIpcBindings;

function assertArray<T>(val: unknown, label: string): readonly T[] {
  if (!Array.isArray(val)) {
    throw new Error(`[IPC-CONTRACT] Expected array for ${label}`);
  }
  return val as readonly T[];
}

function assertNavCounts(val: unknown): NavCounts {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected NavCounts object');
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.all !== 'number' || typeof obj.trash !== 'number') {
    throw new Error('[IPC-CONTRACT] Malformed NavCounts payload');
  }
  return val as NavCounts;
}

function idBatch(value: unknown, limit: number): readonly string[] {
  const ids = assertArray<unknown>(value, 'query_item_ids');
  if (
    ids.length > Math.min(limit, MAX_LIST_PAGE_SIZE) ||
    !ids.every((id): id is string => typeof id === 'string' && id.length > 0) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('[IPC-CONTRACT] Malformed query_item_ids');
  return ids;
}

async function streamItemIds(invoker: IpcInvokeFn, query: ListQuery, limit: number) {
  const ids = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const channel = new Channel<unknown>();
  const complete = new Promise<void>((resolve, reject) => {
    channel.onmessage = (value) => {
      try {
        const batch = idBatch(value, limit - ids.size);
        if (!batch.length) return resolve();
        for (const id of batch) {
          if (ids.has(id)) throw new Error('[IPC-CONTRACT] Duplicate selection ID');
          ids.add(id);
        }
      } catch (error) {
        reject(error);
      }
    };
    timer = setTimeout(() => reject(new Error('[IPC-CONTRACT] Incomplete ID stream')), 60000);
  });
  try {
    await Promise.all([complete, invoker('stream_item_ids', { query, channel })]);
    return [...ids];
  } finally {
    clearTimeout(timer);
    channel.onmessage = () => {};
  }
}

function isLinkRef(value: unknown): value is ItemLinkRef {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.title === 'string' &&
    typeof v.host === 'string' &&
    typeof v.format === 'string' &&
    ['html', 'pdf', 'video', 'image', 'epub', 'bundle'].includes(v.format)
  );
}

function isSelectionItem(value: unknown): value is ClipItem {
  if (!isLinkRef(value)) return false;
  const v = value as Partial<ClipItem>;
  return (
    [v.url, v.saved, v.updated, v.collection, v.path, v.excerpt, v.size].every(
      (x) => typeof x === 'string',
    ) &&
    v.body === '' &&
    typeof v.fav === 'boolean' &&
    typeof v.unread === 'boolean' &&
    Array.isArray(v.tags) &&
    v.tags.every((t) => typeof t === 'string') &&
    (v.trashedAt === undefined || typeof v.trashedAt === 'string')
  );
}

function assertListPage(val: unknown): ListPage {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected ListPage object for query_items_page');
  }
  const obj = val as Record<string, unknown>;
  const validReason =
    obj.provisionalReason === undefined ||
    obj.provisionalReason === 'index-rebuilding' ||
    obj.provisionalReason === 'body-index-pending' ||
    obj.provisionalReason === 'index-degraded';
  if (
    !Array.isArray(obj.items) ||
    typeof obj.totalCount !== 'number' ||
    typeof obj.offset !== 'number' ||
    typeof obj.limit !== 'number' ||
    typeof obj.hasMore !== 'boolean' ||
    (obj.completeness !== 'final' && obj.completeness !== 'provisional') ||
    !validReason
  ) {
    throw new Error('[IPC-CONTRACT] Malformed ListPage payload for query_items_page');
  }
  return val as ListPage;
}

function assertPatchReport(val: unknown): PatchApplyReport {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected PatchApplyReport object');
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.appliedItems !== 'number' || !Array.isArray(obj.conflicts)) {
    throw new Error('[IPC-CONTRACT] Malformed PatchApplyReport payload');
  }
  return val as PatchApplyReport;
}

function assertWebclipPatch(val: unknown): WebclipPatch {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected WebclipPatch object');
  }
  const obj = val as Record<string, unknown>;
  const outOfScope = obj.outOfScope as Record<string, unknown> | undefined;
  if (
    obj.schema !== 1 ||
    typeof obj.exportedAt !== 'string' ||
    typeof obj.baseSnapshotAt !== 'string' ||
    typeof obj.sourceRuntime !== 'string' ||
    !Array.isArray(obj.items) ||
    !outOfScope ||
    typeof outOfScope.newItems !== 'number' ||
    typeof outOfScope.contentItems !== 'number' ||
    typeof outOfScope.removedItems !== 'number' ||
    typeof outOfScope.structureChanges !== 'number'
  ) {
    throw new Error('[IPC-CONTRACT] Malformed WebclipPatch payload');
  }
  return val as WebclipPatch;
}

function assertItemLinks(val: unknown): ItemLinksData {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected ItemLinksData object');
  }
  const obj = val as Record<string, unknown>;
  if (!Array.isArray(obj.outgoing) || !Array.isArray(obj.backlinks)) {
    throw new Error('[IPC-CONTRACT] Malformed ItemLinksData payload');
  }
  return val as ItemLinksData;
}

function assertAppSettings(val: unknown): AppSettings {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected AppSettings object');
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.theme !== 'string' || typeof obj.readingFontSize !== 'number') {
    throw new Error('[IPC-CONTRACT] Malformed AppSettings payload');
  }
  // ADR-06 boundary normalization: a pre-4D desktop shell (or a hand-edited
  // state.db) may answer with the three auto-read keys missing entirely — the
  // normalizer restores safe defaults instead of leaking undefined downstream.
  return { ...(val as AppSettings), ...normalizeAutoReadSettings(obj) };
}

function assertIngestResult(val: unknown): IngestClipResult {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected IngestClipResult object');
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.status !== 'string' || !obj.item || typeof obj.item !== 'object') {
    throw new Error('[IPC-CONTRACT] Malformed IngestClipResult payload');
  }
  return val as IngestClipResult;
}

function assertBackupResult(val: unknown): BackupResult {
  if (!val || typeof val !== 'object') {
    throw new Error('[IPC-CONTRACT] Expected BackupResult object');
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.destination !== 'string' || typeof obj.sizeBytes !== 'number') {
    throw new Error('[IPC-CONTRACT] Malformed BackupResult payload');
  }
  return val as BackupResult;
}

function assertString(val: unknown, label: string): string {
  if (typeof val !== 'string') {
    throw new Error(`[IPC-CONTRACT] ${label} must return string`);
  }
  return val;
}

function normalizeMarker(val: unknown, label: string): Marker {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected Marker object for ${label}`);
  }
  const m = val as Marker;
  if (typeof m.id !== 'string' || typeof m.itemId !== 'string') {
    throw new Error(`[IPC-CONTRACT] Malformed Marker payload for ${label}`);
  }
  return {
    ...m,
    color: normalizeMarkerColor(m.color),
  };
}

function normalizeMarkers(val: unknown, label: string): readonly Marker[] {
  const arr = assertArray<unknown>(val, label);
  return arr.map((item) => normalizeMarker(item, label));
}

// ——— Raindrop sync foundation validators (Phase 5A, REQ-SYNC-04 / ADR-04) ———

const RAINDROP_ERROR_KINDS: ReadonlySet<RaindropConnectionErrorKind> = new Set([
  'auth',
  'retryable',
  'client',
  'invalid_payload',
  'not_configured',
]);

/**
 * Field names that must never appear on this IPC surface. The token is write-only:
 * any payload carrying credential-shaped fields is refused outright rather than
 * forwarded into the renderer (ADR-04 defense in depth — the structural guarantee
 * is primary, this scan is the tripwire).
 */
const CREDENTIAL_FIELD_NAMES: readonly string[] = ['token', 'secret', 'password', 'authorization'];

function assertNoCredentialFields(obj: Record<string, unknown>, label: string): void {
  // recursive — credential-shaped keys are forbidden at ANY depth (Slice 5B contract
  // hardening): a nested echo inside `statusSnapshot` or a conflict row must trip the
  // boundary exactly like a top-level one would.
  for (const key of Object.keys(obj)) {
    if (CREDENTIAL_FIELD_NAMES.includes(key.toLowerCase())) {
      throw new Error(`[IPC-CONTRACT] Credential-shaped field '${key}' forbidden in ${label}`);
    }
    const value = obj[key];
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (entry && typeof entry === 'object') {
            assertNoCredentialFields(entry as Record<string, unknown>, label);
          }
        }
      } else {
        assertNoCredentialFields(value as Record<string, unknown>, label);
      }
    }
  }
}

function assertNullableString(val: unknown): val is string | null {
  return val === null || typeof val === 'string';
}

function assertRaindropConnectionTestResult(
  val: unknown,
  label: string,
): RaindropConnectionTestResult {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected connection result object for ${label}`);
  }
  const obj = val as Record<string, unknown>;
  assertNoCredentialFields(obj, label);
  if (
    typeof obj.ok !== 'boolean' ||
    !assertNullableString(obj.userDisplayName) ||
    !assertNullableString(obj.errorMessage) ||
    !(obj.errorKind === null || RAINDROP_ERROR_KINDS.has(obj.errorKind as never))
  ) {
    throw new Error(`[IPC-CONTRACT] Malformed connection result payload for ${label}`);
  }
  return val as RaindropConnectionTestResult;
}

function assertRaindropSyncStatus(val: unknown, label: string): RaindropSyncStatus {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected sync status object for ${label}`);
  }
  const obj = val as Record<string, unknown>;
  assertNoCredentialFields(obj, label);
  if (
    typeof obj.configured !== 'boolean' ||
    typeof obj.pendingOutbox !== 'number' ||
    !Number.isSafeInteger(obj.pendingOutbox) ||
    (obj.pendingOutbox as number) < 0 ||
    typeof obj.unresolvedConflicts !== 'number' ||
    !Number.isSafeInteger(obj.unresolvedConflicts) ||
    (obj.unresolvedConflicts as number) < 0 ||
    !assertNullableString(obj.syncCursor) ||
    !assertNullableString(obj.lastReconcileAt) ||
    !Array.isArray(obj.history) ||
    !obj.history.every(
      (row) =>
        row &&
        typeof row === 'object' &&
        typeof (row as Record<string, unknown>).status === 'string' &&
        typeof (row as Record<string, unknown>).summary === 'string' &&
        typeof (row as Record<string, unknown>).createdAt === 'string',
    )
  ) {
    throw new Error(`[IPC-CONTRACT] Malformed sync status payload for ${label}`);
  }
  return val as RaindropSyncStatus;
}

const RAINDROP_RUN_STATUSES: ReadonlySet<string> = new Set(['ok', 'partial', 'error']);

function assertRaindropSyncRunResult(val: unknown, label: string): RaindropSyncRunResult {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected sync run result object for ${label}`);
  }
  const obj = val as Record<string, unknown>;
  assertNoCredentialFields(obj, label);
  const counters = ['pulledCollections', 'pulledItems', 'pushedEntries', 'newConflicts'] as const;
  if (
    typeof obj.status !== 'string' ||
    !RAINDROP_RUN_STATUSES.has(obj.status) ||
    typeof obj.reconciled !== 'boolean' ||
    typeof obj.summary !== 'string' ||
    !counters.every(
      (key) =>
        typeof obj[key] === 'number' && Number.isSafeInteger(obj[key]) && (obj[key] as number) >= 0,
    )
  ) {
    throw new Error(`[IPC-CONTRACT] Malformed sync run result payload for ${label}`);
  }
  if (!obj.statusSnapshot || typeof obj.statusSnapshot !== 'object') {
    throw new Error(`[IPC-CONTRACT] Missing status snapshot in ${label}`);
  }
  assertRaindropSyncStatus(obj.statusSnapshot, `${label}.statusSnapshot`);
  return val as RaindropSyncRunResult;
}

function assertRaindropSyncConflict(val: unknown, label: string): RaindropSyncConflict {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected conflict object for ${label}`);
  }
  const obj = val as Record<string, unknown>;
  assertNoCredentialFields(obj, label);
  if (
    typeof obj.id !== 'string' ||
    obj.id.length === 0 ||
    typeof obj.kind !== 'string' ||
    obj.kind.length === 0 ||
    typeof obj.createdAt !== 'string' ||
    !(obj.itemId === null || typeof obj.itemId === 'string') ||
    !(obj.raindropId === null || typeof obj.raindropId === 'number') ||
    !(obj.fieldName === null || typeof obj.fieldName === 'string') ||
    !(obj.localValue === null || typeof obj.localValue === 'string') ||
    !(obj.remoteValue === null || typeof obj.remoteValue === 'string') ||
    !(obj.localUpdatedAt === null || typeof obj.localUpdatedAt === 'string') ||
    !(obj.remoteUpdatedAt === null || typeof obj.remoteUpdatedAt === 'string')
  ) {
    throw new Error(`[IPC-CONTRACT] Malformed conflict payload for ${label}`);
  }
  return val as RaindropSyncConflict;
}

export function createTauriIpcBindings(invoker: IpcInvokeFn = invoke): TauriIpcBindings {
  return {
    async ping() {
      return assertString(await invoker<unknown>('ping'), 'ping');
    },
    async listCollections() {
      return assertArray<CollectionNode>(
        await invoker<unknown>('list_collections'),
        'list_collections',
      );
    },
    async createCollection(name: string, parentId?: string | null) {
      const res = await invoker<unknown>('create_collection', {
        name,
        ...(parentId !== undefined ? { parentId } : {}),
      });
      if (!res || typeof res !== 'object' || typeof (res as CollectionNode).id !== 'string') {
        throw new Error('[IPC-CONTRACT] Malformed CollectionNode payload');
      }
      return res as CollectionNode;
    },
    async listKnownTags() {
      return assertArray<string>(await invoker<unknown>('list_known_tags'), 'list_known_tags');
    },
    async getNavCounts() {
      return assertNavCounts(await invoker<unknown>('get_nav_counts'));
    },
    async queryItemsPage(query: ListQuery) {
      const boundedQuery: ListQuery = {
        ...query,
        offset: query.offset ?? 0,
        limit: query.limit ?? DEFAULT_LIST_PAGE_SIZE,
      };
      return assertListPage(await invoker<unknown>('query_items_page', { query: boundedQuery }));
    },
    async queryItemIds(query) {
      const limit = query.limit ?? DEFAULT_LIST_PAGE_SIZE;
      if (limit > MAX_LIST_PAGE_SIZE) return streamItemIds(invoker, query, limit);
      return idBatch(await invoker('query_item_ids', { query }), limit);
    },
    async findItemPositionsInQuery(query, ids) {
      const positions = assertArray<unknown>(
        await invoker('find_item_positions_in_query', { query, ids }),
        'find_item_positions_in_query',
      );
      if (
        positions.length !== ids.length ||
        !positions.every(
          (p): p is number | null =>
            p === null || (typeof p === 'number' && Number.isSafeInteger(p) && p >= 0),
        )
      )
        throw new Error('[IPC-CONTRACT] Malformed find_item_positions_in_query');
      return positions;
    },
    async getItemsByIds(ids) {
      const items = assertArray<unknown>(
        await invoker('get_items_by_ids', { ids }),
        'get_items_by_ids',
      );
      if (
        items.length !== ids.length ||
        !items.every(isSelectionItem) ||
        items.some((it, i) => it.id !== ids[i])
      )
        throw new Error('[IPC-CONTRACT] Malformed get_items_by_ids');
      return items;
    },
    async searchLinkCandidates(sourceId, text) {
      const candidates = assertArray<unknown>(
        await invoker('search_link_candidates', { sourceId, text }),
        'search_link_candidates',
      );
      if (
        candidates.length > 10 ||
        !candidates.every(isLinkRef) ||
        candidates.some((c) => c.id === sourceId)
      )
        throw new Error('[IPC-CONTRACT] Malformed search_link_candidates');
      return candidates;
    },
    async getItem(id: string) {
      const res = await invoker<ClipItem | null>('get_item', { id });
      return res ?? null;
    },
    async getOriginalHtml(itemId: string) {
      const res = await invoker<unknown>('get_original_html', { itemId });
      if (res === null || res === undefined) return null;
      return assertString(res, 'get_original_html');
    },
    async getOriginalBinary(itemId: string) {
      // Raw IPC binary response (REQ-DOC-03d, Slice 4A): the Rust side answers with
      // `tauri::ipc::Response` bytes, which the Tauri runtime delivers as an ArrayBuffer —
      // no JSON number-array inflation. Missing payloads surface as the distinguishable
      // `clip asset not found` error and resolve null so the viewer can fall back to the
      // extracted-text placeholder; hard failures (traversal, IO) always propagate.
      for (const relPath of ['original.pdf', 'original.epub']) {
        try {
          const res = await invoker<unknown>('read_clip_binary', { itemId, relPath });
          if (res instanceof ArrayBuffer) return new Uint8Array(res);
          if (ArrayBuffer.isView(res)) {
            return new Uint8Array(
              res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength),
            );
          }
          return null;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes('clip asset not found')) continue;
          throw err;
        }
      }
      return null;
    },
    async getMarkers(itemId: string) {
      return normalizeMarkers(await invoker<unknown>('get_markers', { itemId }), 'get_markers');
    },
    async getNote(itemId: string) {
      return assertString(await invoker<unknown>('get_note', { itemId }), 'get_note');
    },
    async getItemLinks(itemId: string) {
      return assertItemLinks(await invoker<unknown>('get_item_links', { itemId }));
    },
    async addItemLink(sourceId: string, targetId: string) {
      return assertItemLinks(await invoker<unknown>('add_item_link', { sourceId, targetId }));
    },
    async removeItemLink(sourceId: string, targetId: string) {
      return assertItemLinks(await invoker<unknown>('remove_item_link', { sourceId, targetId }));
    },
    async updateItemUrl(itemId: string, url: string) {
      const res = await invoker<ClipItem | null>('update_item_url', { itemId, url });
      return res ?? null;
    },
    async checkDuplicateClip(url: string) {
      const res = await invoker<unknown>('check_clip_duplicate', { url });
      if (res === null || res === undefined) return null;
      return res as ClipItem;
    },
    async stageClipAsset(data: Blob) {
      return stageAssetChunked(invoker, data);
    },
    async discardClipAsset(token: string) {
      await invoker<void>('discard_ingest_asset', { token });
    },
    async ingestClip(input: IngestClipInput) {
      const { originalFileBytes, ...serializableInput } = input;
      const wireInput: Record<string, unknown> = { ...serializableInput };
      // Compatibility path: callers that still hand raw bytes to ingestClip get them
      // staged through the same chunked disk-spool protocol; failed ingests release the
      // internally staged token because callers cannot reference it for retries (Slice 1B).
      if (originalFileBytes !== undefined) {
        const token = await stageAssetChunked(
          invoker,
          new Blob([originalFileBytes as unknown as BlobPart]),
        );
        try {
          return assertIngestResult(
            await invoker<unknown>('ingest_clip', {
              input: { ...wireInput, assetToken: token },
            }),
          );
        } catch (err) {
          try {
            await invoker<void>('discard_ingest_asset', { token });
          } catch {
            // best-effort release; the token is otherwise reclaimed by TTL/startup sweep
          }
          throw err;
        }
      }
      return assertIngestResult(await invoker<unknown>('ingest_clip', { input: wireInput }));
    },
    async getBundleChildren(bundleId: string) {
      return assertArray<BundleChild>(
        await invoker<unknown>('get_bundle_children', { bundleId }),
        'get_bundle_children',
      );
    },
    async reorderBundleChildren(bundleId: string, childIds: readonly string[]) {
      return assertArray<BundleChild>(
        await invoker<unknown>('reorder_bundle_children', { bundleId, childIds }),
        'reorder_bundle_children',
      );
    },
    async createBundle(itemIds: readonly string[], title?: string) {
      const res = await invoker<ClipItem | null>('create_bundle', {
        itemIds,
        ...(title !== undefined ? { title } : {}),
      });
      return res ?? null;
    },
    async toggleFav(id: string) {
      const res = await invoker<ClipItem | null>('toggle_fav', { id });
      return res ?? null;
    },
    async toggleRead(id: string) {
      const res = await invoker<ClipItem | null>('toggle_read', { id });
      return res ?? null;
    },
    async setItemsRead(ids: readonly string[], unread: boolean) {
      await invoker<void>('set_items_read', { ids, unread });
    },
    async addTagToItems(ids: readonly string[], tag: string) {
      await invoker<void>('add_tag_to_items', { ids, tag });
    },
    async removeTagFromItems(ids: readonly string[], tag: string) {
      await invoker<void>('remove_tag_from_items', { ids, tag });
    },
    async moveItemsToCollection(ids: readonly string[], collectionNameOrId: string) {
      await invoker<void>('move_items_to_collection', { ids, collectionNameOrId });
    },
    async trashItems(ids: readonly string[]) {
      await invoker<void>('trash_items', { ids });
    },
    async restoreItems(ids: readonly string[]) {
      await invoker<void>('restore_items', { ids });
    },
    async purgeItems(ids: readonly string[]) {
      await invoker<void>('purge_items', { ids });
    },
    async saveNote(itemId: string, markdown: string) {
      await invoker<void>('save_note', { itemId, markdown });
    },
    async checkExternalNoteChange(itemId: string, lastKnownHash: string) {
      const res = await invoker<unknown>('check_external_note_change', { itemId, lastKnownHash });
      if (
        !res ||
        typeof res !== 'object' ||
        typeof (res as ExternalNoteChange).changed !== 'boolean'
      ) {
        throw new Error('[IPC-CONTRACT] Malformed ExternalNoteChange payload');
      }
      return res as ExternalNoteChange;
    },
    async resolveNoteConflict(itemId: string, viewerNote: string, resolution: ConflictResolution) {
      const res = await invoker<unknown>('resolve_note_conflict', {
        itemId,
        viewerNote,
        resolution,
      });
      if (
        !res ||
        typeof res !== 'object' ||
        typeof (res as ConflictResolutionResult).conflictFile !== 'string'
      ) {
        throw new Error('[IPC-CONTRACT] Malformed ConflictResolutionResult payload');
      }
      return res as ConflictResolutionResult;
    },
    async upsertMarker(marker: Marker) {
      const normalized: Marker = {
        ...marker,
        color: normalizeMarkerColor(marker.color),
      };
      return normalizeMarker(
        await invoker<unknown>('upsert_marker', { marker: normalized }),
        'upsert_marker',
      );
    },
    async deleteMarker(itemId: string, markerId: string) {
      await invoker<void>('delete_marker', { itemId, markerId });
    },
    async replaceMarkers(itemId: string, markers: readonly Marker[]) {
      const normalized = markers.map((m) => ({
        ...m,
        color: normalizeMarkerColor(m.color),
      }));
      return normalizeMarkers(
        await invoker<unknown>('replace_markers', { itemId, markers: normalized }),
        'replace_markers',
      );
    },
    async exportPatch() {
      return assertWebclipPatch(await invoker<unknown>('export_patch'));
    },
    async applyPatch(patch: WebclipPatch) {
      return assertPatchReport(await invoker<unknown>('apply_patch', { patch }));
    },
    async getAppSettings() {
      return assertAppSettings(await invoker<unknown>('get_app_settings'));
    },
    async saveAppSettings(settings: AppSettings) {
      return assertAppSettings(await invoker<unknown>('save_app_settings', { settings }));
    },
    async listSystemFonts() {
      const val = await invoker<unknown>('list_system_fonts');
      if (!Array.isArray(val) || val.some((f) => typeof f !== 'string')) {
        throw new Error('[IPC-CONTRACT] Expected list_system_fonts to return string[]');
      }
      return val as readonly string[];
    },
    async exportBackup() {
      return assertBackupResult(await invoker<unknown>('export_backup'));
    },
    async clearCache() {
      await invoker<void>('clear_cache');
    },
    async getIndexRebuildStatus() {
      return assertIndexRebuildStatus(
        await invoker<unknown>('get_index_rebuild_status'),
        'get_index_rebuild_status',
      );
    },
    async startIndexRebuild() {
      return assertIndexRebuildStatus(
        await invoker<unknown>('start_index_rebuild'),
        'start_index_rebuild',
      );
    },
    async openInExternalEditor(itemId: string, kind: 'note' | 'quotation') {
      return assertString(
        await invoker<unknown>('open_in_external_editor', { itemId, kind }),
        'open_in_external_editor',
      );
    },
    async revealInFileManager(itemId: string) {
      return assertString(
        await invoker<unknown>('reveal_in_file_manager', { itemId }),
        'reveal_in_file_manager',
      );
    },
    async getRaindropSyncStatus() {
      return assertRaindropSyncStatus(
        await invoker<unknown>('get_raindrop_sync_status'),
        'get_raindrop_sync_status',
      );
    },
    async setRaindropToken(token: string, verify?: boolean) {
      const res = await invoker<unknown>('set_raindrop_token', { token, verify: verify ?? false });
      if (!res || typeof res !== 'object') {
        throw new Error('[IPC-CONTRACT] Expected set-token outcome object');
      }
      const obj = res as Record<string, unknown>;
      assertNoCredentialFields(obj, 'set_raindrop_token');
      if (typeof obj.configured !== 'boolean') {
        throw new Error('[IPC-CONTRACT] Malformed set-token outcome payload');
      }
      if (obj.connection !== null && obj.connection !== undefined) {
        assertRaindropConnectionTestResult(obj.connection, 'set_raindrop_token.connection');
      }
      return res as SetRaindropTokenOutcome;
    },
    async clearRaindropToken() {
      return assertRaindropSyncStatus(
        await invoker<unknown>('clear_raindrop_token'),
        'clear_raindrop_token',
      );
    },
    async testRaindropConnection() {
      return assertRaindropConnectionTestResult(
        await invoker<unknown>('test_raindrop_connection'),
        'test_raindrop_connection',
      );
    },
    async runRaindropSync(fullReconcile?: boolean) {
      return assertRaindropSyncRunResult(
        await invoker<unknown>('run_raindrop_sync', { fullReconcile: fullReconcile ?? false }),
        'run_raindrop_sync',
      );
    },
    async listSyncConflicts() {
      const res = assertArray<unknown>(
        await invoker<unknown>('list_sync_conflicts'),
        'list_sync_conflicts',
      );
      return res.map((row) => assertRaindropSyncConflict(row, 'list_sync_conflicts'));
    },
    async resolveSyncConflict(conflictId: string, resolution: string) {
      return assertRaindropSyncStatus(
        await invoker<unknown>('resolve_sync_conflict', { conflictId, resolution }),
        'resolve_sync_conflict',
      );
    },
  };
}

const INDEX_REBUILD_PHASES: ReadonlySet<IndexRebuildPhase> = new Set([
  'idle',
  'queued',
  'phase-a-meta',
  'phase-b-body',
  'ready',
  'failed',
]);

function assertNonNegInt(val: unknown, field: string, label: string): number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
    throw new Error(`[IPC-CONTRACT] Malformed ${field} for ${label}`);
  }
  return val;
}

function assertIndexRebuildStatus(val: unknown, label: string): IndexRebuildStatus {
  if (!val || typeof val !== 'object') {
    throw new Error(`[IPC-CONTRACT] Expected IndexRebuildStatus object for ${label}`);
  }
  const obj = val as Record<string, unknown>;
  if (
    typeof obj.phase !== 'string' ||
    !INDEX_REBUILD_PHASES.has(obj.phase as IndexRebuildPhase) ||
    typeof obj.canRetry !== 'boolean' ||
    (obj.error !== undefined && typeof obj.error !== 'string')
  ) {
    throw new Error(`[IPC-CONTRACT] Malformed IndexRebuildStatus payload for ${label}`);
  }
  const generation = assertNonNegInt(obj.generation, 'generation', label);
  const totalItems = assertNonNegInt(obj.totalItems, 'totalItems', label);
  const metaIndexed = assertNonNegInt(obj.metaIndexed, 'metaIndexed', label);
  const bodyIndexed = assertNonNegInt(obj.bodyIndexed, 'bodyIndexed', label);
  const degradedItems = assertNonNegInt(obj.degradedItems, 'degradedItems', label);
  return {
    phase: obj.phase as IndexRebuildPhase,
    generation,
    totalItems,
    metaIndexed,
    bodyIndexed,
    degradedItems,
    ...(obj.error !== undefined ? { error: obj.error } : {}),
    canRetry: obj.canRetry,
  };
}

/** @deprecated Use `createTauriIpcBindings`. */
export const createReadOnlyIpcBindings = createTauriIpcBindings;
