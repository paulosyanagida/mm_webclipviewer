/**
 * Pure, immutable 20-step Undo stack implementing REQ-KBD-02.
 *
 * Undoable operations: fav/read toggle, tags/collection move, trash/restore, bundle ops,
 * marker create/color/note/delete/delete-all, independent note edit/clear, links, URL edit.
 * Non-undoable operations (permanent delete) MUST call `clearUndoStack()`.
 */

export const MAX_UNDO_DEPTH = 20;

export interface UndoEntry {
  readonly id: string;
  readonly label: string;
  readonly undo: () => Promise<void> | void;
}

export interface UndoStackState {
  readonly entries: readonly UndoEntry[];
}

export function createUndoStack(): UndoStackState {
  return { entries: [] };
}

export function pushUndoEntry(
  stack: UndoStackState,
  entry: UndoEntry,
  maxDepth: number = MAX_UNDO_DEPTH,
): UndoStackState {
  const next = [...stack.entries, entry];
  if (next.length > maxDepth) {
    return { entries: next.slice(next.length - maxDepth) };
  }
  return { entries: next };
}

export function popUndoEntry(stack: UndoStackState): {
  readonly entry: UndoEntry | null;
  readonly stack: UndoStackState;
} {
  if (stack.entries.length === 0) {
    return { entry: null, stack };
  }
  const entry = stack.entries[stack.entries.length - 1] ?? null;
  return {
    entry,
    stack: { entries: stack.entries.slice(0, -1) },
  };
}

export function clearUndoStack(): UndoStackState {
  return { entries: [] };
}
