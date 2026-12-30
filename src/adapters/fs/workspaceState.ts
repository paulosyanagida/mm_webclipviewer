/**
 * REQ-DUAL-03c / ADR-16 — `workspace-state.json` (schema v1) reading.
 *
 * The shared mirror carries the mutable state `catalog.jsonl` cannot express: the
 * collection tree, per-item `collection`/`tags`/`unread`/`fav`/`trashedAt`, and item links.
 * Pre-existing Desktop folders without this file — or with a corrupt one — must still load
 * losslessly from `catalog.jsonl` + companion Markdown, so every field degrades to a safe
 * default instead of failing the connection.
 */
import type { CollectionNode } from '../../core/types/clip';

export interface WorkspaceItemStateWire {
  readonly collection?: string;
  readonly tags?: readonly string[];
  readonly unread?: boolean;
  readonly fav?: boolean;
  readonly trashedAt?: string | null;
}

export interface WorkspaceStateData {
  readonly collections: readonly CollectionNode[];
  readonly items: ReadonlyMap<string, WorkspaceItemStateWire>;
  readonly itemLinks: readonly (readonly [string, string])[];
}

/** Fallback tree when no usable `workspace-state.json` exists: the system 未分類 node only. */
export const DEFAULT_WORKSPACE_COLLECTIONS: readonly CollectionNode[] = [
  { id: 'unsorted', name: '未分類', isSystem: true, children: [] },
];

function parseCollectionNode(raw: unknown): CollectionNode | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== 'string' || typeof rec.name !== 'string') return null;
  const children = Array.isArray(rec.children)
    ? rec.children.map((c) => parseCollectionNode(c)).filter((c): c is CollectionNode => c !== null)
    : [];
  return {
    id: rec.id,
    name: rec.name,
    ...(rec.isSystem === true ? { isSystem: true } : {}),
    children,
  };
}

function parseItemState(raw: unknown): WorkspaceItemStateWire | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  return {
    ...(typeof rec.collection === 'string' ? { collection: rec.collection } : {}),
    ...(Array.isArray(rec.tags)
      ? { tags: rec.tags.filter((t): t is string => typeof t === 'string') }
      : {}),
    ...(typeof rec.unread === 'boolean' ? { unread: rec.unread } : {}),
    ...(typeof rec.fav === 'boolean' ? { fav: rec.fav } : {}),
    ...(typeof rec.trashedAt === 'string' ? { trashedAt: rec.trashedAt } : {}),
  };
}

/**
 * Parses `workspace-state.json`, returning `null` when the document itself is unparseable
 * (the caller then falls back to the lossless defaults). Structurally invalid subtrees are
 * dropped individually so one corrupt entry never orphans the healthy remainder.
 */
export function parseWorkspaceState(text: string): WorkspaceStateData | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof root !== 'object' || root === null) return null;
  const rec = root as Record<string, unknown>;

  const collections = Array.isArray(rec.collections)
    ? rec.collections
        .map((c) => parseCollectionNode(c))
        .filter((c): c is CollectionNode => c !== null)
    : [];

  const items = new Map<string, WorkspaceItemStateWire>();
  if (typeof rec.items === 'object' && rec.items !== null) {
    for (const [id, raw] of Object.entries(rec.items as Record<string, unknown>)) {
      const state = parseItemState(raw);
      if (state) items.set(id, state);
    }
  }

  const itemLinks: (readonly [string, string])[] = [];
  if (Array.isArray(rec.itemLinks)) {
    for (const pair of rec.itemLinks) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string'
      ) {
        itemLinks.push([pair[0], pair[1]] as const);
      }
    }
  }

  // Always guarantee the system 未分類 node exists even when the mirror omits it.
  const hasUnsorted = collections.some((c) => c.id === 'unsorted');
  return {
    collections: hasUnsorted ? collections : [...DEFAULT_WORKSPACE_COLLECTIONS, ...collections],
    items,
    itemLinks,
  };
}
