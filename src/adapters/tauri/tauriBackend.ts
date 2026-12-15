import type { BackendPort } from '../../core/ports/backend';
import type {
  ClipItem,
  CollectionNode,
  ListEntry,
  ListQuery,
  Marker,
  NavCounts,
  RuntimeCapabilities,
} from '../../core/types/clip';
import { MemoryBackend } from '../memory/memoryBackend';
import { createTauriIpcBindings, type IpcInvokeFn, type TauriIpcBindings } from './bindings';

export interface TauriBackendOptions {
  /** Optional custom IPC invoker (used by unit tests to verify wire payloads without a Tauri shell). */
  readonly invoker?: IpcInvokeFn;
  /** When true, IPC failures throw instead of falling back to MemoryBackend (always true in Tauri runtime tests). */
  readonly strictIpc?: boolean;
}

/**
 * Tauri 2 IPC backend adapter (Phase 1A Read + Phase 2A Transactional Writes wired via `bindings.ts`).
 * This directory (`src/adapters/tauri/`) is the ONLY place allowed to import `@tauri-apps/*`.
 */
export class TauriBackend implements BackendPort {
  private readonly ipc: TauriIpcBindings;
  private readonly fallback = new MemoryBackend();
  private readonly strictIpc: boolean;

  constructor(options: TauriBackendOptions = {}) {
    this.ipc = createTauriIpcBindings(options.invoker);
    this.strictIpc = options.strictIpc ?? false;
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
    return this.callIpc(
      () => this.ipc.listCollections(),
      () => this.fallback.listCollections(),
    );
  }

  async listKnownTags(): Promise<readonly string[]> {
    return this.callIpc(
      () => this.ipc.listKnownTags(),
      () => this.fallback.listKnownTags(),
    );
  }

  async getNavCounts(): Promise<NavCounts> {
    return this.callIpc(
      () => this.ipc.getNavCounts(),
      () => this.fallback.getNavCounts(),
    );
  }

  async queryItems(query: ListQuery): Promise<readonly ListEntry[]> {
    return this.callIpc(
      () => this.ipc.queryItems(query),
      () => this.fallback.queryItems(query),
    );
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.callIpc(
      () => this.ipc.getItem(id),
      () => this.fallback.getItem(id),
    );
  }

  async getOriginalHtml(itemId: string): Promise<string | null> {
    return this.callIpc(
      () => this.ipc.getOriginalHtml(itemId),
      () => this.fallback.getOriginalHtml(itemId),
    );
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return this.callIpc(
      () => this.ipc.getMarkers(itemId),
      () => this.fallback.getMarkers(itemId),
    );
  }

  async getNote(itemId: string): Promise<string> {
    return this.callIpc(
      () => this.ipc.getNote(itemId),
      () => this.fallback.getNote(itemId),
    );
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    return this.callIpc(
      () => this.ipc.toggleFav(id),
      () => this.fallback.toggleFav(id),
    );
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    return this.callIpc(
      () => this.ipc.toggleRead(id),
      () => this.fallback.toggleRead(id),
    );
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    return this.callIpc(
      () => this.ipc.saveNote(itemId, markdown),
      () => this.fallback.saveNote(itemId, markdown),
    );
  }

  async upsertMarker(marker: Marker): Promise<Marker> {
    return this.callIpc(
      () => this.ipc.upsertMarker(marker),
      () => this.fallback.upsertMarker(marker),
    );
  }

  async deleteMarker(itemId: string, markerId: string): Promise<void> {
    return this.callIpc(
      () => this.ipc.deleteMarker(itemId, markerId),
      () => this.fallback.deleteMarker(itemId, markerId),
    );
  }

  async replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]> {
    return this.callIpc(
      () => this.ipc.replaceMarkers(itemId, markers),
      () => this.fallback.replaceMarkers(itemId, markers),
    );
  }

  private async callIpc<T>(ipcFn: () => Promise<T>, fallbackFn: () => Promise<T>): Promise<T> {
    try {
      return await ipcFn();
    } catch (err) {
      if (this.strictIpc) throw err;
      return fallbackFn();
    }
  }
}
