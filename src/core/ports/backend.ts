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
  getOriginalHtml(itemId: string): Promise<string | null>;
  getMarkers(itemId: string): Promise<readonly Marker[]>;
  getNote(itemId: string): Promise<string>;
  toggleFav(id: string): Promise<ClipItem | null>;
  toggleRead(id: string): Promise<ClipItem | null>;
  saveNote(itemId: string, markdown: string): Promise<void>;
  upsertMarker(marker: Marker): Promise<Marker>;
  deleteMarker(itemId: string, markerId: string): Promise<void>;
  replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]>;
}
