import { describe, expect, it } from 'vitest';
import {
  clearUndoStack,
  createUndoStack,
  MAX_UNDO_DEPTH,
  popUndoEntry,
  pushUndoEntry,
} from '../src/core/undo/undoStack';

describe('REQ-KBD-02: 20-step Undo Stack', () => {
  it('enforces LIFO order, caps depth at 20 steps, and supports full clear', () => {
    let stack = createUndoStack();
    for (let i = 1; i <= 25; i += 1) {
      stack = pushUndoEntry(stack, {
        id: `u-${i}`,
        label: `op-${i}`,
        undo: () => {},
      });
    }

    expect(MAX_UNDO_DEPTH).toBe(20);
    expect(stack.entries).toHaveLength(20);
    expect(stack.entries[0]?.label).toBe('op-6');
    expect(stack.entries[19]?.label).toBe('op-25');

    const firstPop = popUndoEntry(stack);
    expect(firstPop.entry?.label).toBe('op-25');
    expect(firstPop.stack.entries).toHaveLength(19);

    const cleared = clearUndoStack();
    expect(cleared.entries).toHaveLength(0);
    expect(popUndoEntry(cleared).entry).toBeNull();
  });
});
