import type {
  AppSettings,
  BackupResult,
  BundleChild,
  ClipItem,
  CollectionNode,
  ConflictResolution,
  ConflictResolutionResult,
  ExternalNoteChange,
  IndexRebuildStatus,
  IngestClipInput,
  IngestClipResult,
  ItemLinkRef,
  ItemLinksData,
  ListPage,
  ListQuery,
  Marker,
  NavCounts,
  PatchApplyReport,
  RaindropConnectionTestResult,
  RaindropSyncConflict,
  RaindropSyncRunResult,
  RaindropSyncStatus,
  RuntimeCapabilities,
  SetRaindropTokenOutcome,
  WebclipPatch,
} from '../types/clip';

/**
 * Hexagonal backend port isolating domain/UI from Tauri IPC vs Single-HTML adapters (REQ-DUAL-01).
 */
export interface BackendPort {
  capabilities(): RuntimeCapabilities;
  listCollections(): Promise<readonly CollectionNode[]>;
  createCollection(name: string, parentId?: string | null): Promise<CollectionNode>;
  listKnownTags(): Promise<readonly string[]>;
  getNavCounts(): Promise<NavCounts>;
  queryItemsPage(query: ListQuery): Promise<ListPage>;
  /** Evaluate one ordered selection range; desktop streams at most 200 IDs per message. */
  queryItemIds(query: ListQuery): Promise<readonly string[]>;
  /** Absolute positions in the full result, aligned with ids; null means outside the query. */
  findItemPositionsInQuery(
    query: ListQuery,
    ids: readonly string[],
  ): Promise<readonly (number | null)[]>;
  /** Ordered, complete selection metadata without article bodies. */
  getItemsByIds(ids: readonly string[]): Promise<readonly ClipItem[]>;
  searchLinkCandidates(sourceId: string, text: string): Promise<readonly ItemLinkRef[]>;
  getItem(id: string): Promise<ClipItem | null>;
  getOriginalHtml(itemId: string): Promise<string | null>;
  /**
   * Raw bytes of the ingested original binary (`original.pdf` / `original.epub`) for the
   * PDF/EPUB advanced viewers (REQ-DOC-03d, Phase 4). Optional — runtimes without the
   * original payload resolve `null` and the viewer falls back to extracted text plus an
   * explicit placeholder instead of crashing.
   */
  getOriginalBinary?(itemId: string): Promise<Uint8Array | null>;
  getMarkers(itemId: string): Promise<readonly Marker[]>;
  getNote(itemId: string): Promise<string>;
  getItemLinks(itemId: string): Promise<ItemLinksData>;
  addItemLink(sourceId: string, targetId: string): Promise<ItemLinksData>;
  removeItemLink(sourceId: string, targetId: string): Promise<ItemLinksData>;
  updateItemUrl(itemId: string, url: string): Promise<ClipItem | null>;
  ingestClip(input: IngestClipInput): Promise<IngestClipResult>;
  checkDuplicateClip(url: string): Promise<ClipItem | null>;
  stageClipAsset(data: Blob): Promise<string | null>;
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
  /**
   * UI-4: OS-installed font family names (deduplicated + sorted). Optional — only the
   * Tauri backend implements this over IPC; browser runtimes use user-gated
   * `queryLocalFonts` in the UI layer instead (transient user activation requirement).
   */
  listSystemFonts?(): Promise<readonly string[]>;
  exportBackup(): Promise<BackupResult>;
  clearCache(): Promise<void>;
  /** Non-blocking Two-Phase `index.db` rebuild progress, failure, and retry status (Slice 2D / TD-10). */
  getIndexRebuildStatus(): Promise<IndexRebuildStatus>;
  /** Triggers or retries non-blocking Two-Phase `index.db` rebuild (idempotent while active). */
  startIndexRebuild(): Promise<IndexRebuildStatus>;
  openInExternalEditor(itemId: string, kind: 'note' | 'quotation'): Promise<string>;
  revealInFileManager(itemId: string): Promise<string>;
  /**
   * Raindrop sync foundation (Phase 5A, REQ-SYNC-04 / ADR-04). Optional — only runtimes
   * with `capabilities().canSyncRaindrop === true` implement these. The token is
   * write-only across the port: no method ever returns credential material, and the
   * status payload is structurally incapable of carrying it.
   */
  getRaindropSyncStatus?(): Promise<RaindropSyncStatus>;
  setRaindropToken?(token: string, verify?: boolean): Promise<SetRaindropTokenOutcome>;
  clearRaindropToken?(): Promise<RaindropSyncStatus>;
  /**
   * Phase 5B sync execution & conflict resolution (REQ-SYNC-04). Optional for the
   * same reason as the custody methods — Memory/FsWorkspace backends stay
   * non-sync-capable. `runRaindropSync` executes exactly one cycle (single-flight
   * enforced shell-side) and reports the tri-state outcome plus the post-cycle
   * snapshot; `resolveSyncConflict` applies one resolution (`keep_local` /
   * `accept_remote` / `keep_local_unlink` / `reupload_local` / `trash_local` /
   * `retry_after_edit` / `dismiss` / `keep_local_only`) and returns the snapshot.
   */
  runRaindropSync?(fullReconcile?: boolean): Promise<RaindropSyncRunResult>;
  listSyncConflicts?(): Promise<readonly RaindropSyncConflict[]>;
  resolveSyncConflict?(conflictId: string, resolution: string): Promise<RaindropSyncStatus>;
  testRaindropConnection?(): Promise<RaindropConnectionTestResult>;
}
