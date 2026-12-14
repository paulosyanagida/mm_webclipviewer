import type {
  ClipItem,
  CollectionNode,
  ListEntry,
  ListQuery,
  Marker,
  NavCounts,
  RuntimeCapabilities,
} from '../types/clip';

/**
 * Hexagonal backend port isolating domain/UI from Tauri IPC vs Single-HTML adapters (REQ-DUAL-01).
 */
export interface BackendPort {
  capabilities(): RuntimeCapabilities;
  listCollections(): Promise<readonly CollectionNode[]>;
  listKnownTags(): Promise<readonly string[]>;
  getNavCounts(): Promise<NavCounts>;
  queryItems(query: ListQuery): Promise<readonly ListEntry[]>;
  getItem(id: string): Promise<ClipItem | null>;
  getMarkers(itemId: string): Promise<readonly Marker[]>;
  getNote(itemId: string): Promise<string>;
  toggleFav(id: string): Promise<ClipItem | null>;
  toggleRead(id: string): Promise<ClipItem | null>;
  saveNote(itemId: string, markdown: string): Promise<void>;
}
