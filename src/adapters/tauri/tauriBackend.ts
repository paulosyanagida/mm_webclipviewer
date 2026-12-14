import { invoke } from '@tauri-apps/api/core';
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

/**
 * Tauri 2 IPC backend adapter (Phase 0 skeleton -> Phase 2 tauri-specta bindings).
 * This directory (src/adapters/tauri/) is the ONLY place allowed to import @tauri-apps/*.
 * Falls back cleanly to MemoryBackend for methods not yet wired on the Rust side.
 */
export class TauriBackend implements BackendPort {
  private readonly fallback = new MemoryBackend();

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
    return this.fallback.listCollections();
  }

  async listKnownTags(): Promise<readonly string[]> {
    return this.fallback.listKnownTags();
  }

  async getNavCounts(): Promise<NavCounts> {
    return this.fallback.getNavCounts();
  }

  async queryItems(query: ListQuery): Promise<readonly ListEntry[]> {
    // Phase 2 wires coarse-grained SQLite FTS5 IPC here; keep invoke referenced cleanly.
    try {
      await invoke<string>('ping');
    } catch {
      // Dev preview fallback when running without Tauri shell
    }
    return this.fallback.queryItems(query);
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.fallback.getItem(id);
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return this.fallback.getMarkers(itemId);
  }

  async getNote(itemId: string): Promise<string> {
    return this.fallback.getNote(itemId);
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    return this.fallback.toggleFav(id);
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    return this.fallback.toggleRead(id);
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    return this.fallback.saveNote(itemId, markdown);
  }
}
