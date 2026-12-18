import {
  type ClipItem,
  type Marker,
  normalizeMarkerColor,
  type PatchApplyReport,
  type PatchConflict,
  type RuntimeCapabilities,
  type WebclipPatch,
  type WebclipPatchItemChange,
} from '../types/clip';

/**
 * Pure, deterministic `.webclip-patch.json` diff builder & non-destructive merger
 * (REQ-DUAL-03a/03b, ADR-05, ADR-09).
 *
 * Hashing uses deterministic FNV-1a 64-bit hex (zero Node/WebCrypto dependency so
 * `src/core/patch/` stays 100% pure across Desktop, Single-HTML `file://`, and Vitest,
 * and matches Rust `webclip-core::patch::hash_text` byte-for-byte!).
 */
export function hashTextDeterministic(input: string): string {
  const normalized = input.replace(/\r\n/g, '\n').trim();
  const bytes = new TextEncoder().encode(normalized);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function encodeUtf8Hex(input: string): string {
  return [...new TextEncoder().encode(input)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function patchRescueMarkerPrefix(itemId: string, baseId: string, created: string): string {
  return `patch-rescue-${encodeUtf8Hex(itemId)}-${encodeUtf8Hex(baseId)}-${encodeUtf8Hex(created)}-`;
}

/** Builds the provenance-carrying marker ID specified for rescued patch quotations. */
export function buildPatchRescueMarkerId(
  itemId: string,
  baseId: string,
  created: string,
  attempt: number,
): string {
  return `${patchRescueMarkerPrefix(itemId, baseId, created)}${attempt}`;
}

function patchRescueMarkerAttempt(candidate: string, prefix: string): number | null {
  if (!candidate.startsWith(prefix)) return null;
  const suffix = candidate.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  const attempt = Number(suffix);
  return Number.isSafeInteger(attempt) && String(attempt) === suffix ? attempt : null;
}

export interface SnapshotBaseline {
  readonly exportedAt: string;
  readonly items: ReadonlyMap<string, ClipItem>;
  readonly markers: ReadonlyMap<string, readonly Marker[]>;
  readonly notes: ReadonlyMap<string, string>;
}

function markersEqual(a: readonly Marker[], b: readonly Marker[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ma = a[i];
    const mb = b[i];
    if (
      !ma ||
      !mb ||
      ma.id !== mb.id ||
      ma.order !== mb.order ||
      normalizeMarkerColor(ma.color) !== normalizeMarkerColor(mb.color) ||
      ma.quote !== mb.quote ||
      (ma.note ?? '') !== (mb.note ?? '') ||
      ma.anchor !== mb.anchor ||
      Boolean(ma.manual) !== Boolean(mb.manual)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Computes a minimal `.webclip-patch.json` diff from a baseline snapshot to current state.
 */
export function buildWebclipPatch(params: {
  readonly baseline: SnapshotBaseline;
  readonly currentItems: readonly ClipItem[];
  readonly currentMarkersByItem: ReadonlyMap<string, readonly Marker[]>;
  readonly currentNotes: ReadonlyMap<string, string>;
  readonly sourceRuntime: RuntimeCapabilities['runtime'];
  readonly contentItemIds?: ReadonlySet<string>;
  readonly structureChanges?: number;
  readonly nowIso?: string;
}): WebclipPatch {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const changes: WebclipPatchItemChange[] = [];
  const currentIds = new Set<string>();
  let newItems = 0;
  let contentItems = 0;

  for (const cur of params.currentItems) {
    currentIds.add(cur.id);
    const base = params.baseline.items.get(cur.id);
    if (!base) {
      newItems += 1;
      continue;
    }
    if (params.contentItemIds?.has(cur.id)) {
      contentItems += 1;
    }

    const tagsAdd = cur.tags.filter((t) => !base.tags.includes(t));
    const tagsRemove = base.tags.filter((t) => !cur.tags.includes(t));
    const curMarkers = params.currentMarkersByItem.get(cur.id) ?? [];
    const baseMarkers = params.baseline.markers.get(cur.id) ?? [];
    const curNote = (params.currentNotes.get(cur.id) ?? '').trim();
    const baseNote = (params.baseline.notes.get(cur.id) ?? '').trim();

    const favChanged = cur.fav !== base.fav;
    const unreadChanged = cur.unread !== base.unread;
    const colChanged = cur.collection !== base.collection;
    const trashChanged = (cur.trashedAt ?? null) !== (base.trashedAt ?? null);
    const markersChanged = !markersEqual(curMarkers, baseMarkers);
    const noteChanged = curNote !== baseNote;

    if (
      !favChanged &&
      !unreadChanged &&
      !colChanged &&
      tagsAdd.length === 0 &&
      tagsRemove.length === 0 &&
      !trashChanged &&
      !markersChanged &&
      !noteChanged
    ) {
      continue;
    }

    changes.push({
      itemId: cur.id,
      updatedAt: nowIso,
      ...(favChanged ? { fav: cur.fav } : {}),
      ...(unreadChanged ? { unread: cur.unread } : {}),
      ...(colChanged ? { collection: cur.collection } : {}),
      ...(tagsAdd.length > 0 ? { tagsAdd } : {}),
      ...(tagsRemove.length > 0 ? { tagsRemove } : {}),
      ...(trashChanged ? { trashedAt: cur.trashedAt ?? null } : {}),
      ...(markersChanged
        ? {
            markers: curMarkers.map((m) => ({
              ...m,
              color: normalizeMarkerColor(m.color),
            })),
          }
        : {}),
      ...(noteChanged
        ? {
            note: curNote,
            baseNoteHash: hashTextDeterministic(baseNote),
          }
        : {}),
    });
  }

  let removedItems = 0;
  for (const baseId of params.baseline.items.keys()) {
    if (!currentIds.has(baseId)) removedItems += 1;
  }

  return {
    schema: 1,
    exportedAt: nowIso,
    baseSnapshotAt: params.baseline.exportedAt,
    sourceRuntime: params.sourceRuntime,
    items: changes,
    outOfScope: {
      newItems,
      contentItems,
      removedItems,
      structureChanges: params.structureChanges ?? 0,
    },
  };
}

/**
 * Validates and parses a `.webclip-patch.json` string strictly at the import boundary.
 */
export function parseWebclipPatch(rawJson: string): WebclipPatch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(
      `差分パッチ JSON の解析に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(
      '不正な .webclip-patch.json です: ルートは JSON オブジェクトである必要があります',
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) {
    throw new Error('不正な .webclip-patch.json です: schema: 1 が必要です');
  }
  if (!Array.isArray(obj.items)) {
    throw new Error('不正な .webclip-patch.json です: items 配列が必要です');
  }
  for (const entry of obj.items) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as Record<string, unknown>).itemId !== 'string'
    ) {
      throw new Error('不正な .webclip-patch.json です: 各アイテム変更に itemId が必要です');
    }
  }
  return parsed as WebclipPatch;
}

export interface PureMergeResult {
  readonly items: readonly ClipItem[];
  readonly markersByItem: ReadonlyMap<string, readonly Marker[]>;
  readonly notes: ReadonlyMap<string, string>;
  readonly conflictFiles: ReadonlyMap<string, string>;
  readonly report: PatchApplyReport;
}

/**
 * Non-destructively merges a `WebclipPatch` into an in-memory library state (ADR-05 / ADR-09):
 * - Tags merge via union + explicit removals.
 * - Markers merge by ID (preserving unaffected local markers, normalizing 12 colors).
 * - Notes apply cleanly when local note is empty or matches `baseNoteHash`; otherwise
 *   preserves local note and writes incoming text to `<file_stem>_note.conflict-<ts>.md`!
 */
export function mergeWebclipPatchInMemory(params: {
  readonly patch: WebclipPatch;
  readonly items: readonly ClipItem[];
  readonly markersByItem: ReadonlyMap<string, readonly Marker[]>;
  readonly notes: ReadonlyMap<string, string>;
  readonly nowStamp?: string;
}): PureMergeResult {
  const stamp = (params.nowStamp ?? new Date().toISOString()).replace(/[:.]/g, '-');
  const nextItems = [...params.items];
  const nextMarkers = new Map<string, readonly Marker[]>(params.markersByItem);
  const nextNotes = new Map<string, string>(params.notes);
  const conflictFiles = new Map<string, string>();
  const conflicts: PatchConflict[] = [];
  const markerOwner = new Map<string, string>();
  const reservedMarkerIds = new Set<string>();
  for (const [itemId, markers] of params.markersByItem.entries()) {
    for (const marker of markers) {
      reservedMarkerIds.add(marker.id);
      if (!markerOwner.has(marker.id)) markerOwner.set(marker.id, itemId);
    }
  }
  const patchOriginalMarkerIds = new Set<string>();
  for (const change of params.patch.items) {
    for (const marker of change.markers ?? []) {
      patchOriginalMarkerIds.add(marker.id);
    }
  }
  const assignedPatchMarkerIds = new Set<string>();
  const collisionFreeMarkerId = (
    baseId: string,
    itemId: string,
    created: string,
    existingMarkers: readonly Marker[],
  ): string => {
    const rescuePrefix = patchRescueMarkerPrefix(itemId, baseId, created);
    const priorRescues = existingMarkers
      .filter((marker) => marker.created === created)
      .map((marker) => ({
        id: marker.id,
        attempt: patchRescueMarkerAttempt(marker.id, rescuePrefix),
      }))
      .filter(
        (entry): entry is { id: string; attempt: number } =>
          entry.attempt !== null &&
          !patchOriginalMarkerIds.has(entry.id) &&
          !assignedPatchMarkerIds.has(entry.id),
      )
      .sort((a, b) => a.attempt - b.attempt);
    const priorRescue = priorRescues[0];
    if (priorRescue) return priorRescue.id;
    if (!assignedPatchMarkerIds.has(baseId) && !markerOwner.has(baseId)) return baseId;

    for (let attempt = 0; ; attempt += 1) {
      const candidate = buildPatchRescueMarkerId(itemId, baseId, created, attempt);
      if (patchOriginalMarkerIds.has(candidate) || assignedPatchMarkerIds.has(candidate)) continue;
      const owner = markerOwner.get(candidate);
      if (owner) continue;
      if (reservedMarkerIds.has(candidate)) continue;
      reservedMarkerIds.add(candidate);
      return candidate;
    }
  };

  let appliedItems = 0;
  let skippedItems = 0;
  let updatedMarkers = 0;
  let updatedNotes = 0;

  for (const change of params.patch.items) {
    const idx = nextItems.findIndex((it) => it.id === change.itemId);
    if (idx < 0) {
      skippedItems += 1;
      continue;
    }
    const current = nextItems[idx];
    if (!current) {
      skippedItems += 1;
      continue;
    }

    let nextTags = [...current.tags];
    if (change.tagsAdd) {
      for (const tag of change.tagsAdd) {
        if (!nextTags.includes(tag)) nextTags.push(tag);
      }
    }
    if (change.tagsRemove) {
      const drop = new Set(change.tagsRemove);
      nextTags = nextTags.filter((t) => !drop.has(t));
    }

    const { trashedAt: _oldTrashed, trashedBy: _oldBy, ...restItem } = current;
    const resolvedTrash =
      change.trashedAt === undefined
        ? current.trashedAt
          ? {
              trashedAt: current.trashedAt,
              ...(current.trashedBy ? { trashedBy: current.trashedBy } : {}),
            }
          : {}
        : change.trashedAt === null
          ? {}
          : { trashedAt: change.trashedAt, trashedBy: 'patch' };

    nextItems[idx] = {
      ...restItem,
      ...resolvedTrash,
      fav: change.fav ?? current.fav,
      unread: change.unread ?? current.unread,
      collection: change.collection ?? current.collection,
      tags: nextTags,
      updated: change.updatedAt.slice(0, 10) || current.updated,
    };

    if (change.markers !== undefined) {
      const existing = nextMarkers.get(current.id) ?? [];
      const mergedById = new Map<string, Marker>(existing.map((m) => [m.id, m]));
      for (const incoming of change.markers) {
        const normalizedIncoming: Marker = {
          ...incoming,
          itemId: current.id,
          color: normalizeMarkerColor(incoming.color),
        };
        const owner = markerOwner.get(incoming.id);
        const canReuseOwnedBaseId =
          !assignedPatchMarkerIds.has(incoming.id) && owner === current.id;
        const id = canReuseOwnedBaseId
          ? incoming.id
          : collisionFreeMarkerId(incoming.id, current.id, incoming.created, [
              ...mergedById.values(),
            ]);
        if (!markerOwner.has(id)) markerOwner.set(id, current.id);
        reservedMarkerIds.add(id);
        assignedPatchMarkerIds.add(id);
        mergedById.set(id, {
          ...normalizedIncoming,
          id,
        });
      }
      const mergedList = [...mergedById.values()].sort(
        (a, b) => a.order - b.order || a.id.localeCompare(b.id),
      );
      nextMarkers.set(current.id, mergedList);
      updatedMarkers += change.markers.length;
    }

    if (change.note !== undefined) {
      const localNote = (nextNotes.get(current.id) ?? '').trim();
      const incomingNote = change.note.trim();
      const localHash = hashTextDeterministic(localNote);
      const canFastForward =
        localNote === incomingNote ||
        localNote.length === 0 ||
        (change.baseNoteHash !== undefined && change.baseNoteHash === localHash);

      if (canFastForward) {
        if (incomingNote) nextNotes.set(current.id, incomingNote);
        else nextNotes.delete(current.id);
        updatedNotes += 1;
      } else {
        const stem = current.fileStem || current.id;
        const conflictFile = `${stem}_note.conflict-${stamp}.md`;
        conflictFiles.set(conflictFile, incomingNote);
        conflicts.push({
          itemId: current.id,
          field: 'note',
          conflictFile,
          reason: 'ローカルメモがスナップショット以降に更新されているため退避しました',
        });
      }
    }

    appliedItems += 1;
  }

  return {
    items: nextItems,
    markersByItem: nextMarkers,
    notes: nextNotes,
    conflictFiles,
    report: {
      appliedItems,
      skippedItems,
      updatedMarkers,
      updatedNotes,
      conflicts,
    },
  };
}
