/**
 * Shared in-memory list-query engine (REQ-DUAL-03c / ADR-16).
 *
 * Extracted from `MemoryBackend` so that `FsWorkspaceBackend` (Single-HTML Workspace mode)
 * filters, sorts, searches and counts through the exact same code path instead of a diverging
 * duplicate. Both backends keep their own caching layers on top; everything here is pure.
 */
import {
  type ClipItem,
  type CollectionNode,
  type ItemLinkRef,
  type ListEntry,
  type ListQuery,
  MARKER_COLORS,
  type Marker,
  type MarkerColor,
  type NavCounts,
  normalizeMarkerColor,
} from '../types/clip';
import {
  buildNormalizedSearchFields,
  matchClipItem,
  type NormalizedClipSearchFields,
  normalizeSearchText,
  parseSearchQuery,
  sortClipItems,
} from './search';

/** Read-only data surface the shared query engine needs from a backend. */
export interface InMemoryQueryModel {
  readonly items: readonly ClipItem[];
  readonly collections: readonly CollectionNode[];
  markersFor(itemId: string): readonly Marker[];
  noteFor(itemId: string): string;
  /**
   * Optional per-item normalized-field cache hook. When omitted, fields are built on demand
   * (correct for small workspaces; `MemoryBackend` passes its 30k-scale cache here).
   */
  searchFieldsFor?(
    item: ClipItem,
    itemMarkers: readonly Marker[],
    note: string,
  ): NormalizedClipSearchFields;
}

export function flattenCollectionNodes(nodes: readonly CollectionNode[]): CollectionNode[] {
  const out: CollectionNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children.length > 0) out.push(...flattenCollectionNodes(n.children));
  }
  return out;
}

export function activeItemsOf(model: InMemoryQueryModel): readonly ClipItem[] {
  return model.items.filter((i) => !i.trashedAt);
}

export function computeNavCounts(model: InMemoryQueryModel): NavCounts {
  const active = activeItemsOf(model);
  const flatCols = flattenCollectionNodes(model.collections);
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
    if (model.noteFor(item.id).trim().length > 0) noted += 1;

    const colId = colIdByName.get(item.collection);
    if (colId !== undefined) {
      collections[colId] = (collections[colId] ?? 0) + 1;
    }

    for (const tag of item.tags) {
      tags[tag] = (tags[tag] ?? 0) + 1;
    }

    const itemMarkers = model.markersFor(item.id);
    if (itemMarkers.length > 0) {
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
    trash: model.items.length - active.length,
    collections,
    tags,
    colors,
  };
}

/**
 * Filters `model.items` by the nav view + structured/free-text search and returns sorted
 * list entries. Pure: no caching — callers layer their own cache keys on top.
 */
/**
 * Canonical cache key for query-result memoization, shared by both in-memory backends.
 * Offset/limit are deliberately excluded — the cached value is the full sorted match list,
 * and paging slices it afterwards.
 */
export function listQueryCacheKey(query: ListQuery): string {
  return JSON.stringify({
    nav: query.nav,
    search: query.search,
    sort: query.sort,
    formats: query.formats ?? null,
    tags: query.tags ?? null,
    colors: query.colors ?? null,
  });
}

export function matchQueryEntries(
  model: InMemoryQueryModel,
  query: ListQuery,
): readonly ListEntry[] {
  let list =
    query.nav === 'trash' ? model.items.filter((i) => Boolean(i.trashedAt)) : activeItemsOf(model);

  if (query.nav === 'unread') {
    list = list.filter((i) => i.unread);
  } else if (query.nav === 'fav') {
    list = list.filter((i) => i.fav);
  } else if (query.nav === 'noted') {
    list = list.filter((i) => model.noteFor(i.id).trim().length > 0);
  } else if (query.nav.startsWith('col-')) {
    const colId = query.nav.slice(4);
    const col = flattenCollectionNodes(model.collections).find((c) => c.id === colId);
    const targetName = col?.name ?? colId;
    list = list.filter((i) => i.collection === targetName);
  } else if (query.nav.startsWith('tag-')) {
    const tag = query.nav.slice(4).toLowerCase();
    list = list.filter((i) => i.tags.some((t) => t.toLowerCase() === tag));
  } else if (query.nav.startsWith('color-')) {
    const color = normalizeMarkerColor(query.nav.slice(6));
    list = list.filter((i) => model.markersFor(i.id).some((m) => m.color === color));
  }

  if (query.formats && query.formats.length > 0) {
    const allowed = new Set(query.formats);
    list = list.filter((i) => allowed.has(i.format));
  }
  if (query.tags && query.tags.length > 0) {
    const allowed = new Set(query.tags.map((t) => t.toLowerCase()));
    list = list.filter((i) => i.tags.some((t) => allowed.has(t.toLowerCase())));
  }
  if (query.colors && query.colors.length > 0) {
    const allowed = new Set(query.colors.map((c) => normalizeMarkerColor(c)));
    list = list.filter((i) => model.markersFor(i.id).some((m) => allowed.has(m.color)));
  }

  const parsed = parseSearchQuery(query.search);
  const hasSearch = query.search.trim().length > 0;
  const hasFreeText = parsed.text.length > 0;
  const normalizedTerms = hasFreeText ? parsed.text.map((t) => normalizeSearchText(t)) : [];
  const entries: ListEntry[] = [];
  for (const item of list) {
    const itemMarkers = model.markersFor(item.id);
    const note = model.noteFor(item.id);
    const fields = !hasFreeText
      ? undefined
      : model.searchFieldsFor
        ? model.searchFieldsFor(item, itemMarkers, note)
        : buildNormalizedSearchFields(item, itemMarkers, note);
    const outcome = hasSearch
      ? matchClipItem(item, parsed, itemMarkers, note, undefined, fields, normalizedTerms)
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

  return sortClipItems(entries, query.sort);
}

/** Shared link-candidate search (sorted by recency, excluding already-linked targets). */
export function searchLinkCandidatesInModel(
  model: InMemoryQueryModel,
  linkedTargetKeys: ReadonlySet<string>,
  sourceId: string,
  text: string,
): readonly ItemLinkRef[] {
  const needle = normalizeSearchText(text.trim());
  const candidates = activeItemsOf(model).filter(
    (i) =>
      i.id !== sourceId &&
      !linkedTargetKeys.has(`${sourceId}\t${i.id}`) &&
      (!needle || normalizeSearchText(`${i.title} ${i.host}`).includes(needle)),
  );
  return sortClipItems(
    candidates.map((item) => ({ item })),
    'saved-desc',
  )
    .slice(0, 10)
    .map(({ item: { id, title, host, format } }) => ({ id, title, host, format }));
}
