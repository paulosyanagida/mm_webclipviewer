import type { BackendPort } from '../../core/ports/backend';
import type {
  AppSettings,
  BackupResult,
  BundleChild,
  ClipItem,
  CollectionNode,
  ConflictResolution,
  ConflictResolutionResult,
  ExternalNoteChange,
  IngestClipInput,
  IngestClipResult,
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
} from '../../core/types/clip';
import { createTauriIpcBindings, type IpcInvokeFn, type TauriIpcBindings } from './bindings';

export interface TauriBackendOptions {
  /** Optional custom IPC invoker (used by unit tests to verify wire payloads without a Tauri shell). */
  readonly invoker?: IpcInvokeFn;
  /** @deprecated IPC is always strict; this legacy option is ignored and will be removed. */
  readonly strictIpc?: boolean;
}

/**
 * Tauri 2 IPC backend adapter (Phase 1A–3 full v1.0 MVP contract).
 * This directory (`src/adapters/tauri/`) is the ONLY place allowed to import `@tauri-apps/*`.
 */
export class TauriBackend implements BackendPort {
  private readonly ipc: TauriIpcBindings;
  constructor(options: TauriBackendOptions = {}) {
    this.ipc = createTauriIpcBindings(options.invoker);
  }

  capabilities(): RuntimeCapabilities {
    return {
      runtime: 'tauri',
      canRevealInFileManager: true,
      canOpenExternalEditor: true,
      canWatchFilesystem: true,
      canSyncRaindrop: true,
      canExportSingleHtml: true,
      canOpenLocalFolder: false,
      canImportSnapshot: true,
    };
  }

  async listCollections(): Promise<readonly CollectionNode[]> {
    return this.callIpc(() => this.ipc.listCollections());
  }

  async createCollection(name: string, parentId?: string | null): Promise<CollectionNode> {
    return this.callIpc(() => this.ipc.createCollection(name, parentId));
  }

  async listKnownTags(): Promise<readonly string[]> {
    return this.callIpc(() => this.ipc.listKnownTags());
  }

  async getNavCounts(): Promise<NavCounts> {
    return this.callIpc(() => this.ipc.getNavCounts());
  }

  async queryItemsPage(query: ListQuery): Promise<ListPage> {
    return this.callIpc(() => this.ipc.queryItemsPage(query));
  }

  queryItemIds(query: ListQuery) {
    return this.callIpc(() => this.ipc.queryItemIds(query));
  }
  findItemPositionsInQuery(query: ListQuery, ids: readonly string[]) {
    return this.callIpc(() => this.ipc.findItemPositionsInQuery(query, ids));
  }
  getItemsByIds(ids: readonly string[]) {
    return this.callIpc(() => this.ipc.getItemsByIds(ids));
  }
  searchLinkCandidates(sourceId: string, text: string) {
    return this.callIpc(() => this.ipc.searchLinkCandidates(sourceId, text));
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.getItem(id));
  }

  async getOriginalHtml(itemId: string): Promise<string | null> {
    return this.callIpc(() => this.ipc.getOriginalHtml(itemId));
  }

  async getOriginalBinary(itemId: string): Promise<Uint8Array | null> {
    return this.callIpc(() => this.ipc.getOriginalBinary(itemId));
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return this.callIpc(() => this.ipc.getMarkers(itemId));
  }

  async getNote(itemId: string): Promise<string> {
    return this.callIpc(() => this.ipc.getNote(itemId));
  }

  async getItemLinks(itemId: string): Promise<ItemLinksData> {
    return this.callIpc(() => this.ipc.getItemLinks(itemId));
  }

  async addItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    return this.callIpc(() => this.ipc.addItemLink(sourceId, targetId));
  }

  async removeItemLink(sourceId: string, targetId: string): Promise<ItemLinksData> {
    return this.callIpc(() => this.ipc.removeItemLink(sourceId, targetId));
  }

  async updateItemUrl(itemId: string, url: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.updateItemUrl(itemId, url));
  }

  async ingestClip(input: IngestClipInput): Promise<IngestClipResult> {
    return this.callIpc(() => this.ipc.ingestClip(input));
  }

  async checkDuplicateClip(url: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.checkDuplicateClip(url));
  }

  async stageClipAsset(data: Blob): Promise<string | null> {
    return this.callIpc(() => this.ipc.stageClipAsset(data));
  }

  async discardClipAsset(token: string): Promise<void> {
    return this.callIpc(() => this.ipc.discardClipAsset(token));
  }

  async getBundleChildren(bundleId: string): Promise<readonly BundleChild[]> {
    return this.callIpc(() => this.ipc.getBundleChildren(bundleId));
  }

  async reorderBundleChildren(
    bundleId: string,
    childIds: readonly string[],
  ): Promise<readonly BundleChild[]> {
    return this.callIpc(() => this.ipc.reorderBundleChildren(bundleId, childIds));
  }

  async createBundle(itemIds: readonly string[], title?: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.createBundle(itemIds, title));
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.toggleFav(id));
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    return this.callIpc(() => this.ipc.toggleRead(id));
  }

  async setItemsRead(ids: readonly string[], unread: boolean): Promise<void> {
    return this.callIpc(() => this.ipc.setItemsRead(ids, unread));
  }

  async addTagToItems(ids: readonly string[], tag: string): Promise<void> {
    return this.callIpc(() => this.ipc.addTagToItems(ids, tag));
  }

  async removeTagFromItems(ids: readonly string[], tag: string): Promise<void> {
    return this.callIpc(() => this.ipc.removeTagFromItems(ids, tag));
  }

  async moveItemsToCollection(ids: readonly string[], collectionNameOrId: string): Promise<void> {
    return this.callIpc(() => this.ipc.moveItemsToCollection(ids, collectionNameOrId));
  }

  async trashItems(ids: readonly string[]): Promise<void> {
    return this.callIpc(() => this.ipc.trashItems(ids));
  }

  async restoreItems(ids: readonly string[]): Promise<void> {
    return this.callIpc(() => this.ipc.restoreItems(ids));
  }

  async purgeItems(ids: readonly string[]): Promise<void> {
    return this.callIpc(() => this.ipc.purgeItems(ids));
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    return this.callIpc(() => this.ipc.saveNote(itemId, markdown));
  }

  async checkExternalNoteChange(
    itemId: string,
    lastKnownHash: string,
  ): Promise<ExternalNoteChange> {
    return this.callIpc(() => this.ipc.checkExternalNoteChange(itemId, lastKnownHash));
  }

  async resolveNoteConflict(
    itemId: string,
    viewerNote: string,
    resolution: ConflictResolution,
  ): Promise<ConflictResolutionResult> {
    return this.callIpc(() => this.ipc.resolveNoteConflict(itemId, viewerNote, resolution));
  }

  async upsertMarker(marker: Marker): Promise<Marker> {
    return this.callIpc(() => this.ipc.upsertMarker(marker));
  }

  async deleteMarker(itemId: string, markerId: string): Promise<void> {
    return this.callIpc(() => this.ipc.deleteMarker(itemId, markerId));
  }

  async replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]> {
    return this.callIpc(() => this.ipc.replaceMarkers(itemId, markers));
  }

  async exportPatch(): Promise<WebclipPatch> {
    return this.callIpc(() => this.ipc.exportPatch());
  }

  async applyPatch(patch: WebclipPatch): Promise<PatchApplyReport> {
    return this.callIpc(() => this.ipc.applyPatch(patch));
  }

  async getAppSettings(): Promise<AppSettings> {
    return this.callIpc(() => this.ipc.getAppSettings());
  }

  async saveAppSettings(settings: AppSettings): Promise<AppSettings> {
    return this.callIpc(() => this.ipc.saveAppSettings(settings));
  }

  async listSystemFonts(): Promise<readonly string[]> {
    return this.callIpc(() => this.ipc.listSystemFonts());
  }

  async exportBackup(): Promise<BackupResult> {
    return this.callIpc(() => this.ipc.exportBackup());
  }

  async clearCache(): Promise<void> {
    return this.callIpc(() => this.ipc.clearCache());
  }

  async getIndexRebuildStatus() {
    return this.callIpc(() => this.ipc.getIndexRebuildStatus());
  }

  async startIndexRebuild() {
    return this.callIpc(() => this.ipc.startIndexRebuild());
  }

  async openInExternalEditor(itemId: string, kind: 'note' | 'quotation'): Promise<string> {
    return this.callIpc(() => this.ipc.openInExternalEditor(itemId, kind));
  }

  async revealInFileManager(itemId: string): Promise<string> {
    return this.callIpc(() => this.ipc.revealInFileManager(itemId));
  }

  getRaindropSyncStatus(): Promise<RaindropSyncStatus> {
    return this.callIpc(() => this.ipc.getRaindropSyncStatus());
  }

  setRaindropToken(token: string, verify?: boolean): Promise<SetRaindropTokenOutcome> {
    return this.callIpc(() => this.ipc.setRaindropToken(token, verify));
  }

  clearRaindropToken(): Promise<RaindropSyncStatus> {
    return this.callIpc(() => this.ipc.clearRaindropToken());
  }

  testRaindropConnection(): Promise<RaindropConnectionTestResult> {
    return this.callIpc(() => this.ipc.testRaindropConnection());
  }

  runRaindropSync(fullReconcile?: boolean): Promise<RaindropSyncRunResult> {
    return this.callIpc(() => this.ipc.runRaindropSync(fullReconcile));
  }

  listSyncConflicts(): Promise<readonly RaindropSyncConflict[]> {
    return this.callIpc(() => this.ipc.listSyncConflicts());
  }

  resolveSyncConflict(conflictId: string, resolution: string): Promise<RaindropSyncStatus> {
    return this.callIpc(() => this.ipc.resolveSyncConflict(conflictId, resolution));
  }

  private async callIpc<T>(ipcFn: () => Promise<T>): Promise<T> {
    return ipcFn();
  }
}
