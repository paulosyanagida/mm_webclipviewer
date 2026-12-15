import type {
  BundleChild,
  ClipItem,
  CollectionNode,
  ListEntry,
  ListQuery,
  Marker,
  NavCounts,
  PatchApplyReport,
  RuntimeCapabilities,
  WebclipPatch,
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
  upsertMarker(marker: Marker): Promise<Marker>;
  deleteMarker(itemId: string, markerId: string): Promise<void>;
  replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]>;
  exportPatch(): Promise<WebclipPatch>;
  applyPatch(patch: WebclipPatch): Promise<PatchApplyReport>;
}
