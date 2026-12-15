import type { BackendPort } from '../../core/ports/backend';
import { matchClipItem, parseSearchQuery, sortClipItems } from '../../core/query/search';
import {
  type ClipItem,
  type CollectionNode,
  type ListEntry,
  type ListQuery,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
  type NavCounts,
  normalizeMarkerColor,
  type PortableSnapshot,
  type RuntimeCapabilities,
} from '../../core/types/clip';
import { FIXTURE_COLLECTIONS, FIXTURE_ITEMS, FIXTURE_MARKERS, FIXTURE_NOTES } from './fixtureData';

function flattenCollections(nodes: readonly CollectionNode[]): CollectionNode[] {
  const out: CollectionNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children.length > 0) out.push(...flattenCollections(n.children));
  }
  return out;
}

/**
 * Self-contained in-memory / snapshot adapter used by Single-HTML builds and tests.
 * Supports pre-embedded window.__WEBCLIP_SNAPSHOT__ for zero-server portable archives.
 */
export class MemoryBackend implements BackendPort {
  private readonly collections: CollectionNode[];
  private readonly items: ClipItem[];
  private readonly markers: Marker[];
  private readonly markersByItem: Map<string, Marker[]>;
  private readonly notes: Map<string, string>;

  constructor(snapshot?: PortableSnapshot) {
    this.collections = [...(snapshot?.collections ?? FIXTURE_COLLECTIONS)];
    this.items = [...(snapshot?.items ?? FIXTURE_ITEMS)];
    this.markers = (snapshot?.markers ?? FIXTURE_MARKERS).map((m) => ({
      ...m,
      color: normalizeMarkerColor(m.color),
    }));
    this.markersByItem = new Map();
    for (const marker of this.markers) {
      const bucket = this.markersByItem.get(marker.itemId);
      if (bucket) bucket.push(marker);
      else this.markersByItem.set(marker.itemId, [marker]);
    }
    this.notes = new Map(Object.entries(snapshot?.notes ?? FIXTURE_NOTES));
  }

  capabilities(): RuntimeCapabilities {
    const canOpenLocalFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
    return {
      runtime: 'singlehtml-memory',
      canRevealInFileManager: false,
      canOpenExternalEditor: false,
      canWatchFilesystem: false,
      canSyncRaindrop: false,
      canExportSingleHtml: false,
      canOpenLocalFolder,
      canImportSnapshot: true,
    };
  }

  async listCollections(): Promise<readonly CollectionNode[]> {
    return this.collections;
  }

  async listKnownTags(): Promise<readonly string[]> {
    const set = new Set<string>();
    for (const item of this.activeItems()) {
      for (const tag of item.tags) set.add(tag);
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  async getNavCounts(): Promise<NavCounts> {
    const active = this.activeItems();
    const flatCols = flattenCollections(this.collections);
    const colIdByName = new Map(flatCols.map((c) => [c.name, c.id]));
    const collections: Record<string, number> = Object.fromEntries(flatCols.map((c) => [c.id, 0]));
    const tags: Record<string, number> = {};
    const colors = Object.fromEntries(MARKER_COLORS.map((c) => [c, 0])) as Record<
      MarkerColor,
      number
    >;

    let unread = 0;
    let fav = 0;
    let noted = 0;

    for (const item of active) {
      if (item.unread) unread += 1;
      if (item.fav) fav += 1;
      if (this.hasNote(item.id)) noted += 1;

      const colId = colIdByName.get(item.collection);
      if (colId !== undefined) {
        collections[colId] = (collections[colId] ?? 0) + 1;
      }

      for (const tag of item.tags) {
        tags[tag] = (tags[tag] ?? 0) + 1;
      }

      const itemMarkers = this.markersByItem.get(item.id);
      if (itemMarkers && itemMarkers.length > 0) {
        const seen = new Set<MarkerColor>();
        for (const m of itemMarkers) {
          if (!seen.has(m.color)) {
            seen.add(m.color);
            colors[m.color] += 1;
          }
        }
      }
    }

    return {
      all: active.length,
      unread,
      fav,
      noted,
      trash: this.items.length - active.length,
      collections,
      tags,
      colors,
    };
  }

  async queryItems(query: ListQuery): Promise<readonly ListEntry[]> {
    let list =
      query.nav === 'trash' ? this.items.filter((i) => Boolean(i.trashedAt)) : this.activeItems();

    if (query.nav === 'unread') {
      list = list.filter((i) => i.unread);
    } else if (query.nav === 'fav') {
      list = list.filter((i) => i.fav);
    } else if (query.nav === 'noted') {
      list = list.filter((i) => this.hasNote(i.id));
    } else if (query.nav.startsWith('col-')) {
      const colId = query.nav.slice(4);
      const col = flattenCollections(this.collections).find((c) => c.id === colId);
      const targetName = col?.name ?? colId;
      list = list.filter((i) => i.collection === targetName);
    } else if (query.nav.startsWith('tag-')) {
      const tag = query.nav.slice(4);
      list = list.filter((i) => i.tags.includes(tag));
    } else if (query.nav.startsWith('color-')) {
      const color = normalizeMarkerColor(query.nav.slice(6));
      list = list.filter((i) =>
        (this.markersByItem.get(i.id) ?? []).some((m) => m.color === color),
      );
    }

    if (query.formats && query.formats.length > 0) {
      const allowed = new Set(query.formats);
      list = list.filter((i) => allowed.has(i.format));
    }
    if (query.tags && query.tags.length > 0) {
      const allowed = new Set(query.tags);
      list = list.filter((i) => i.tags.some((t) => allowed.has(t)));
    }
    if (query.colors && query.colors.length > 0) {
      const allowed = new Set(query.colors.map((c) => normalizeMarkerColor(c)));
      list = list.filter((i) =>
        (this.markersByItem.get(i.id) ?? []).some((m) => allowed.has(m.color)),
      );
    }

    const parsed = parseSearchQuery(query.search);
    const hasSearch = query.search.trim().length > 0;
    const entries: ListEntry[] = [];
    for (const item of list) {
      const itemMarkers = this.markersByItem.get(item.id) ?? [];
      const note = this.notes.get(item.id) ?? '';
      const outcome = hasSearch
        ? matchClipItem(item, parsed, itemMarkers, note)
        : { ok: true, reason: '' as const, snippet: '' };
      if (outcome.ok) {
        entries.push({
          item,
          quoteCount: itemMarkers.length,
          hasNote: note.trim().length > 0,
          matchReason: outcome.reason,
          matchSnippet: outcome.snippet,
        });
      }
    }

    const sorted = sortClipItems(entries, query.sort);
    const start = query.offset ?? 0;
    return query.limit !== undefined
      ? sorted.slice(start, start + query.limit)
      : sorted.slice(start);
  }

  async getItem(id: string): Promise<ClipItem | null> {
    return this.items.find((i) => i.id === id && !i.trashedAt) ?? null;
  }

  async getOriginalHtml(itemId: string): Promise<string | null> {
    const item = this.items.find((i) => i.id === itemId);
    if (!item) return null;
    if (item.originalHtml !== undefined) return item.originalHtml;
    if (item.format === 'html' || item.format === 'bundle') {
      const escapedTitle = item.title
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const escapedBody = item.body
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      return `<article><h1>${escapedTitle}</h1><p>${escapedBody}</p></article>`;
    }
    return null;
  }

  async getMarkers(itemId: string): Promise<readonly Marker[]> {
    return [...(this.markersByItem.get(itemId) ?? [])].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
  }

  async getNote(itemId: string): Promise<string> {
    return this.notes.get(itemId) ?? '';
  }

  async toggleFav(id: string): Promise<ClipItem | null> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx];
    if (!prev) return null;
    const next: ClipItem = { ...prev, fav: !prev.fav };
    this.items[idx] = next;
    return next;
  }

  async toggleRead(id: string): Promise<ClipItem | null> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx];
    if (!prev) return null;
    const next: ClipItem = { ...prev, unread: !prev.unread };
    this.items[idx] = next;
    return next;
  }

  async saveNote(itemId: string, markdown: string): Promise<void> {
    const trimmed = markdown.trim();
    if (trimmed) this.notes.set(itemId, trimmed);
    else this.notes.delete(itemId);
  }

  async upsertMarker(marker: Marker): Promise<Marker> {
    const normalized: Marker = {
      ...marker,
      color: normalizeMarkerColor(marker.color),
    };
    const idx = this.markers.findIndex((m) => m.id === normalized.id);
    if (idx >= 0) this.markers[idx] = normalized;
    else this.markers.push(normalized);
    this.rebuildMarkerBucket(normalized.itemId);
    return normalized;
  }

  async deleteMarker(itemId: string, markerId: string): Promise<void> {
    const idx = this.markers.findIndex((m) => m.itemId === itemId && m.id === markerId);
    if (idx >= 0) {
      this.markers.splice(idx, 1);
      this.rebuildMarkerBucket(itemId);
    }
  }

  async replaceMarkers(itemId: string, markers: readonly Marker[]): Promise<readonly Marker[]> {
    for (let i = this.markers.length - 1; i >= 0; i -= 1) {
      if (this.markers[i]?.itemId === itemId) {
        this.markers.splice(i, 1);
      }
    }
    const normalized = markers.map((m) => ({
      ...m,
      itemId,
      color: normalizeMarkerColor(m.color),
    }));
    this.markers.push(...normalized);
    this.rebuildMarkerBucket(itemId);
    return this.getMarkers(itemId);
  }

  private rebuildMarkerBucket(itemId: string): void {
    const next = this.markers
      .filter((m) => m.itemId === itemId)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    if (next.length > 0) this.markersByItem.set(itemId, next);
    else this.markersByItem.delete(itemId);
  }

  private activeItems(): ClipItem[] {
    return this.items.filter((i) => !i.trashedAt);
  }

  private hasNote(id: string): boolean {
    return (this.notes.get(id) ?? '').trim().length > 0;
  }
}
