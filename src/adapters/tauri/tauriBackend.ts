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
import { createReadOnlyIpcBindings, type IpcInvokeFn, type ReadOnlyIpcBindings } from './bindings';

export interface TauriBackendOptions {
  /** Optional custom IPC invoker (used by unit tests to verify wire payloads without a Tauri shell). */
  readonly invoker?: IpcInvokeFn;
  /** When true, IPC failures throw instead of falling back to MemoryBackend (always true in Tauri runtime tests). */
  readonly strictIpc?: boolean;
}

/**
 * Tauri 2 IPC backend adapter (Phase 1A: Read-Only IPC wired via `bindings.ts`).
 * This directory (`src/adapters/tauri/`) is the ONLY place allowed to import `@tauri-apps/*`.
 * Write commands (`toggleFav`, `toggleRead`, `saveNote`) are wired in Phase 2A.
 */
export class TauriBackend implements BackendPort {
  private readonly ipc: ReadOnlyIpcBindings;
  private readonly fallback = new MemoryBackend();
  private readonly strictIpc: boolean;

  constructor(options: TauriBackendOptions = {}) {
    this.ipc = createReadOnlyIpcBindings(options.invoker);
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
    return this.callReadOnly(
      () => this.ipc.listCollections(),
      () => this.fallback.listCollections(),
    );
  }

  async listKnownTags(): Promise<readonly string[]> {
    return this.callReadOnly(
      () => this.ipc.listKnownTags(),
      () => this.fallback.listKnownTags(),
    );
  }

  async getNavCounts(): Promise<NavCounts> {
    return this.callReadOnly(
      () => this.ipc.getNavCounts(),
      () => this.fallback.getNavCounts(),
    );
  }

  async queryItems(query: ListQuery): Promise<readonly ListEntry[]> {
    return this.callReadOnly(
      () => this.ipc.queryItems(query),
      () => this.fallback.queryItems(query),
    );
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.callReadOnly(
      () => this.ipc.getItem(id),
      () => this.fallback.getItem(id),
    );
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return this.callReadOnly(
      () => this.ipc.getMarkers(itemId),
      () => this.fallback.getMarkers(itemId),
    );
  }

  async getNote(itemId: string): Promise<string> {
    return this.callReadOnly(
      () => this.ipc.getNote(itemId),
      () => this.fallback.getNote(itemId),
    );
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    // Phase 2A wires transactional Rust write IPC here
    return this.fallback.toggleFav(id);
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    // Phase 2A wires transactional Rust write IPC here
    return this.fallback.toggleRead(id);
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    // Phase 2A wires atomic companion `_note.md` write IPC here
    return this.fallback.saveNote(itemId, markdown);
  }

  private async callReadOnly<T>(ipcFn: () => Promise<T>, fallbackFn: () => Promise<T>): Promise<T> {
    try {
      return await ipcFn();
    } catch (err) {
      if (this.strictIpc) throw err;
      return fallbackFn();
    }
  }
}
