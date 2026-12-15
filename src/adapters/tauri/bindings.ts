import { invoke } from '@tauri-apps/api/core';
import {
  type BundleChild,
  type ClipItem,
  type CollectionNode,
  type ListEntry,
  type ListQuery,
  type Marker,
  type NavCounts,
  normalizeMarkerColor,
  type PatchApplyReport,
  type WebclipPatch,
} from '../../core/types/clip';

/**
 * Typed Tauri 2 Read/Write IPC bindings & runtime boundary validators (Phase 1A + 2A + 2B).
 *
 * Strategy (docs/exec-plans/active/00-master-development-plan.md):
 * - Mirrors `src-tauri/src/commands.rs` 1:1 (camelCase wire DTOs from `webclip-core::model`).
 * - Keeps all `@tauri-apps/*` imports strictly inside `src/adapters/tauri/` (REQ-DUAL-01).
 * - Enforces runtime boundary validation on every IPC payload.
 */

export type IpcInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type BundleChildDto = BundleChild;

export interface TauriIpcBindings {
  ping(): Promise<string>;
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
  applyPatch(patch: WebclipPatch): Promise<PatchApplyReport>;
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

export function createTauriIpcBindings(invoker: IpcInvokeFn = invoke): TauriIpcBindings {
  return {
    async ping() {
      const res = await invoker<unknown>('ping');
      if (typeof res !== 'string') throw new Error('[IPC-CONTRACT] ping must return string');
      return res;
    },
    async listCollections() {
      return assertArray<CollectionNode>(
        await invoker<unknown>('list_collections'),
        'list_collections',
      );
    },
    async listKnownTags() {
      return assertArray<string>(await invoker<unknown>('list_known_tags'), 'list_known_tags');
    },
    async getNavCounts() {
      return assertNavCounts(await invoker<unknown>('get_nav_counts'));
    },
    async queryItems(query: ListQuery) {
      return assertArray<ListEntry>(
        await invoker<unknown>('query_items', { query }),
        'query_items',
      );
    },
    async getItem(id: string) {
      const res = await invoker<ClipItem | null>('get_item', { id });
      return res ?? null;
    },
    async getOriginalHtml(itemId: string) {
      const res = await invoker<unknown>('get_original_html', { itemId });
      if (res === null || res === undefined) return null;
      if (typeof res !== 'string') {
        throw new Error('[IPC-CONTRACT] get_original_html must return string | null');
      }
      return res;
    },
    async getMarkers(itemId: string) {
      return normalizeMarkers(await invoker<unknown>('get_markers', { itemId }), 'get_markers');
    },
    async getNote(itemId: string) {
      const res = await invoker<unknown>('get_note', { itemId });
      if (typeof res !== 'string') throw new Error('[IPC-CONTRACT] get_note must return string');
      return res;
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
    async applyPatch(patch: WebclipPatch) {
      return assertPatchReport(await invoker<unknown>('apply_patch', { patch }));
    },
  };
}

/** @deprecated Use `createTauriIpcBindings`. */
export const createReadOnlyIpcBindings = createTauriIpcBindings;
