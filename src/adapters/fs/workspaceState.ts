/**
 * REQ-DUAL-03c / ADR-16 — `workspace-state.json` (schema v1) reading.
 *
 * The shared mirror carries the mutable state `catalog.jsonl` cannot express. Its wire
 * format deliberately mirrors the `webclip-core` SQLite schema so Desktop round-trip
 * (Slice 3.2C) is field-for-field: snake_case keys throughout, `collections` as FLAT rows
 * (`id`/`name`/`parent_id`/`sort_order`/`is_system` — matching the `collections` table),
 * per-item `collection_id`/`tags`/`unread`/`fav`/`trashed_at`, and `item_links` rows
 * (`source_id`/`target_id`/`created_at` — matching the `item_links` composite key).
 *
 * Pre-existing Desktop folders without this file — or with a corrupt one — must still load
 * losslessly from `catalog.jsonl` + companion Markdown, so every field degrades to a safe
 * default instead of failing the connection.
 */
import type { CollectionNode } from '../../core/types/clip';

export interface WorkspaceItemStateWire {
  /** Rust `items.collection_id` — resolved to a display name via the collection tree. */
  readonly collectionId?: string;
  readonly tags?: readonly string[];
  readonly unread?: boolean;
  readonly fav?: boolean;
  readonly trashedAt?: string | null;
}

export interface WorkspaceStateData {
  readonly collections: readonly CollectionNode[];
  readonly items: ReadonlyMap<string, WorkspaceItemStateWire>;
  readonly itemLinks: readonly (readonly [string, string])[];
  /** collection id → display name, for resolving item states into the TS domain model. */
  readonly collectionNames: ReadonlyMap<string, string>;
}

/** Fallback tree when no usable `workspace-state.json` exists: the system 未分類 node only. */
export const DEFAULT_WORKSPACE_COLLECTIONS: readonly CollectionNode[] = [
  { id: 'unsorted', name: '未分類', isSystem: true, children: [] },
];

const UNSORTED_NAME = '未分類';

interface CollectionRow {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly sortOrder: number;
  readonly isSystem: boolean;
}

function parseCollectionRow(raw: unknown): CollectionRow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== 'string' || typeof rec.name !== 'string') return null;
  return {
    id: rec.id,
    name: rec.name,
    parentId: typeof rec.parent_id === 'string' ? rec.parent_id : null,
    sortOrder: typeof rec.sort_order === 'number' ? rec.sort_order : 0,
    isSystem: rec.is_system === true,
  };
}

/**
 * Rebuilds the nested collection tree from flat SQL-mirroring rows. Ordering follows
 * `sort_order` then id at every level; rows whose parent is missing, self-referencing,
 * or cyclic are re-rooted at the top level rather than dropped, so a partially corrupt
 * mirror never hides a collection the user created.
 */
function buildCollectionTree(rows: readonly CollectionRow[]): readonly CollectionNode[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Resolve each row's effective parent: the declared parent must exist AND the ancestor
  // chain must reach a root without cycling — otherwise the row is re-rooted so a corrupt
  // mirror never hides a collection the user created.
  const effectiveParent = (row: CollectionRow): string | null => {
    if (row.parentId === null || !byId.has(row.parentId) || row.parentId === row.id) return null;
    const chain = new Set<string>([row.id]);
    let cursor: string | null = row.parentId;
    while (cursor !== null) {
      if (chain.has(cursor)) return null;
      chain.add(cursor);
      const next: CollectionRow | undefined = byId.get(cursor);
      if (!next) return null;
      cursor = next.parentId !== null && byId.has(next.parentId) ? next.parentId : null;
    }
    return row.parentId;
  };
  const childrenOf = new Map<string | null, CollectionRow[]>();
  for (const row of rows) {
    const parent = effectiveParent(row);
    const list = childrenOf.get(parent) ?? [];
    list.push(row);
    childrenOf.set(parent, list);
  }
  // Acyclicity is guaranteed by effectiveParent, so this recursion is depth-bounded.
  const build = (parentId: string | null): CollectionNode[] => {
    const rowsAtLevel = [...(childrenOf.get(parentId) ?? [])].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
    );
    return rowsAtLevel.map((row) => ({
      id: row.id,
      name: row.name,
      ...(row.isSystem ? { isSystem: true } : {}),
      children: build(row.id),
    }));
  };
  return build(null);
}

function parseItemState(raw: unknown): WorkspaceItemStateWire | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  return {
    ...(typeof rec.collection_id === 'string' ? { collectionId: rec.collection_id } : {}),
    ...(Array.isArray(rec.tags)
      ? { tags: rec.tags.filter((t): t is string => typeof t === 'string') }
      : {}),
    ...(typeof rec.unread === 'boolean' ? { unread: rec.unread } : {}),
    ...(typeof rec.fav === 'boolean' ? { fav: rec.fav } : {}),
    ...(typeof rec.trashed_at === 'string' ? { trashedAt: rec.trashed_at } : {}),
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

  const rows = Array.isArray(rec.collections)
    ? rec.collections
        .map((c) => parseCollectionRow(c))
        .filter((c): c is CollectionRow => c !== null)
    : [];
  const tree = buildCollectionTree(rows);

  const collectionNames = new Map<string, string>();
  const collectNames = (nodes: readonly CollectionNode[]): void => {
    for (const node of nodes) {
      collectionNames.set(node.id, node.name);
      collectNames(node.children);
    }
  };
  collectNames(tree);
  if (!collectionNames.has('unsorted')) collectionNames.set('unsorted', UNSORTED_NAME);

  const items = new Map<string, WorkspaceItemStateWire>();
  if (typeof rec.items === 'object' && rec.items !== null) {
    for (const [id, raw] of Object.entries(rec.items as Record<string, unknown>)) {
      const state = parseItemState(raw);
      if (state) items.set(id, state);
    }
  }

  const itemLinks: (readonly [string, string])[] = [];
  if (Array.isArray(rec.item_links)) {
    for (const raw of rec.item_links) {
      if (typeof raw !== 'object' || raw === null) continue;
      const link = raw as Record<string, unknown>;
      if (typeof link.source_id === 'string' && typeof link.target_id === 'string') {
        itemLinks.push([link.source_id, link.target_id] as const);
      }
    }
  }

  // Always guarantee the system 未分類 node exists even when the mirror omits it.
  const hasUnsorted = tree.some((c) => c.id === 'unsorted');
  return {
    collections: hasUnsorted ? tree : [...DEFAULT_WORKSPACE_COLLECTIONS, ...tree],
    items,
    itemLinks,
    collectionNames,
  };
}

/**
 * Resolves an item state's `collection_id` to the display name the TS domain model
 * carries (`ClipItem.collection`), falling back to 未分類 for unknown or missing ids —
 * the same defaulting the Rust schema enforces with `ON DELETE SET DEFAULT`.
 */
export function resolveCollectionName(
  state: WorkspaceItemStateWire | undefined,
  collectionNames: ReadonlyMap<string, string>,
): string {
  if (state?.collectionId) {
    const name = collectionNames.get(state.collectionId);
    if (name !== undefined) return name;
  }
  return UNSORTED_NAME;
}
