import { invoke } from '@tauri-apps/api/core';
import {
  type ClipItem,
  type CollectionNode,
  type ListEntry,
  type ListQuery,
  type Marker,
  type NavCounts,
  normalizeMarkerColor,
} from '../../core/types/clip';

/**
 * Typed Tauri 2 Read-Only IPC bindings & boundary validators (Phase 1A).
 *
 * Strategy (docs/exec-plans/active/00-master-development-plan.md):
 * - Mirrors `src-tauri/src/commands.rs` 1:1 (camelCase wire DTOs from `webclip-core::model`).
 * - Keeps all `@tauri-apps/*` imports strictly inside `src/adapters/tauri/` (REQ-DUAL-01).
 * - Designed as drop-in equivalent / deterministic fallback for `tauri-specta` RC codegen,
 *   with explicit runtime boundary validation on every IPC response.
 */

export type IpcInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface BundleChildDto {
  readonly id: string;
  readonly bundleId: string;
  readonly sortOrder: number;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly fileRelPath: string;
  readonly excerpt: string;
  readonly headings: readonly string[];
  readonly saved: string;
  readonly updated: string;
  readonly sizeBytes: number;
  readonly unread: boolean;
  readonly fav: boolean;
  readonly trashedAt?: string;
}

export interface ReadOnlyIpcBindings {
  ping(): Promise<string>;
  listCollections(): Promise<readonly CollectionNode[]>;
  listKnownTags(): Promise<readonly string[]>;
  getNavCounts(): Promise<NavCounts>;
  queryItems(query: ListQuery): Promise<readonly ListEntry[]>;
  getItem(id: string): Promise<ClipItem | null>;
  getMarkers(itemId: string): Promise<readonly Marker[]>;
  getNote(itemId: string): Promise<string>;
  getBundleChildren(bundleId: string): Promise<readonly BundleChildDto[]>;
}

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

function normalizeMarkers(val: unknown): readonly Marker[] {
  const arr = assertArray<Marker>(val, 'get_markers');
  return arr.map((m) => ({
    ...m,
    color: normalizeMarkerColor(m.color),
  }));
}

export function createReadOnlyIpcBindings(invoker: IpcInvokeFn = invoke): ReadOnlyIpcBindings {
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
    async getMarkers(itemId: string) {
      return normalizeMarkers(await invoker<unknown>('get_markers', { itemId }));
    },
    async getNote(itemId: string) {
      const res = await invoker<unknown>('get_note', { itemId });
      if (typeof res !== 'string') throw new Error('[IPC-CONTRACT] get_note must return string');
      return res;
    },
    async getBundleChildren(bundleId: string) {
      return assertArray<BundleChildDto>(
        await invoker<unknown>('get_bundle_children', { bundleId }),
        'get_bundle_children',
      );
    },
  };
}
