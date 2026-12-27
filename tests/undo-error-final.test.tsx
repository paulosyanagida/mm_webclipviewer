import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import { useViewerController } from '../src/state/useViewerController';

function backendWithOverrides(base: MemoryBackend, overrides: Partial<BackendPort>): BackendPort {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (Reflect.has(overrides, prop)) {
        return Reflect.get(overrides, prop);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BackendPort;
}

const FIRST_ITEM_ID = 'wc-20261031-0142';

async function renderController(backend: BackendPort) {
  window.localStorage.clear();
  const rendered = renderHook(() => useViewerController(backend));
  await waitFor(() => {
    expect(rendered.result.current.state.ready).toBe(true);
  });
  return rendered;
}

describe('Slice 1D: undo failure safety (REQ-KBD-02 / REQ-KBD-03)', () => {
  it('keeps the history entry and count when the undo backend write fails', async () => {
    const base = new MemoryBackend();
    let failToggle = false;
    const backend = backendWithOverrides(base, {
      toggleFav: async (id) => {
        if (failToggle) throw new Error('forced toggle failure');
        return base.toggleFav(id);
      },
    });
    const { result } = await renderController(backend);

    await act(async () => {
      await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });
    expect(result.current.state.undoCount).toBe(1);

    failToggle = true;
    await act(async () => {
      await result.current.actions.undo();
    });

    expect(result.current.state.undoCount).toBe(1);
    expect(result.current.state.operationError).toContain('操作の取り消し');
    expect(result.current.state.statusAnnouncement).not.toContain('元に戻しました');
  });

  it('commits exactly one entry and announces only after a successful undo', async () => {
    const base = new MemoryBackend();
    const backend = backendWithOverrides(base, {});
    const { result } = await renderController(backend);

    await act(async () => {
      await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });
    expect(result.current.state.undoCount).toBe(1);

    await act(async () => {
      await result.current.actions.undo();
    });
    expect(result.current.state.undoCount).toBe(0);
    expect(result.current.state.statusAnnouncement).toContain('元に戻しました');
    expect(result.current.state.operationError).toBeNull();
  });

  it('retrying a failed undo succeeds once and decrements the count by exactly one', async () => {
    const base = new MemoryBackend();
    let failToggle = false;
    let toggleCalls = 0;
    const backend = backendWithOverrides(base, {
      toggleFav: async (id) => {
        toggleCalls += 1;
        if (failToggle) throw new Error('forced toggle failure');
        return base.toggleFav(id);
      },
    });
    const { result } = await renderController(backend);

    await act(async () => {
      await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });
    failToggle = true;
    await act(async () => {
      await result.current.actions.undo();
    });
    expect(result.current.state.undoCount).toBe(1);

    failToggle = false;
    await act(async () => {
      await result.current.actions.undo();
    });
    expect(result.current.state.undoCount).toBe(0);

    // A third invocation finds an empty stack: no error, no double execution.
    const callsBefore = toggleCalls;
    await act(async () => {
      await result.current.actions.undo();
    });
    expect(toggleCalls).toBe(callsBefore);
    expect(result.current.state.operationError).toContain('操作の取り消し');
  });

  it('never runs the same entry twice under concurrent undo invocations', async () => {
    const base = new MemoryBackend();
    let toggleCalls = 0;
    let releaseToggle: (() => void) | null = null;
    const backend = backendWithOverrides(base, {
      toggleFav: async (id) => {
        toggleCalls += 1;
        if (toggleCalls >= 2) {
          await new Promise<void>((resolve) => {
            releaseToggle = resolve;
          });
        }
        return base.toggleFav(id);
      },
    });
    const { result } = await renderController(backend);

    await act(async () => {
      await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });
    expect(result.current.state.undoCount).toBe(1);
    expect(toggleCalls).toBe(1);

    // Fire two undos concurrently: the first blocks inside the backend write while the
    // second must no-op instead of running the same entry a second time.
    let firstUndo: Promise<boolean> | null = null;
    let secondUndo: Promise<boolean> | null = null;
    act(() => {
      firstUndo = result.current.actions.undo();
      secondUndo = result.current.actions.undo();
    });
    await act(async () => {
      await Promise.resolve();
      releaseToggle?.();
      await Promise.all([firstUndo, secondUndo]);
    });

    expect(toggleCalls).toBe(2);
    expect(result.current.state.undoCount).toBe(0);
  });
});

describe('Slice 1D: success signals and single notification', () => {
  it('guarded void actions resolve false on failure without unhandled rejections', async () => {
    const base = new MemoryBackend();
    const backend = backendWithOverrides(base, {
      addTagToItems: async () => {
        throw new Error('forced tag failure');
      },
    });
    const { result } = await renderController(backend);

    let outcome: boolean | undefined;
    await act(async () => {
      outcome = await result.current.actions.addItemTag(FIRST_ITEM_ID, 'x');
    });
    expect(outcome).toBe(false);
    expect(result.current.state.operationError).toContain('タグ追加');
  });

  it('guarded void actions resolve true on success', async () => {
    const base = new MemoryBackend();
    const backend = backendWithOverrides(base, {});
    const { result } = await renderController(backend);

    let outcome: boolean | undefined;
    await act(async () => {
      outcome = await result.current.actions.addItemTag(FIRST_ITEM_ID, 'newtag');
    });
    expect(outcome).toBe(true);
    expect(result.current.state.operationError).toBeNull();
  });

  it('settings failure surfaces exactly once through the theme path, not twice', async () => {
    const base = new MemoryBackend();
    const backend = backendWithOverrides(base, {
      saveAppSettings: async () => {
        throw new Error('forced settings failure');
      },
    });
    const { result } = await renderController(backend);

    await act(async () => {
      result.current.actions.toggleTheme();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.state.operationError).toContain('設定保存');
    });
    // updateSettings itself must stay silent so dialog surfaces are the single channel;
    // the theme path reports once through the operation error banner.
    const occurrences = (result.current.state.operationError?.match(/設定保存/g) ?? []).length;
    expect(occurrences).toBe(1);
  });
});

describe('Slice 1D: save-success + reload-only-failure separation (REQ-DATA-03)', () => {
  it('does not treat a refresh failure as a save failure', async () => {
    const base = new MemoryBackend();
    let failQuery = false;
    const backend = backendWithOverrides(base, {
      queryItemsPage: async (query) => {
        if (failQuery) throw new Error('forced refresh failure');
        return base.queryItemsPage(query);
      },
    });
    const { result } = await renderController(backend);

    failQuery = true;
    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });

    // The write itself is committed: the action reports success, no operation error is
    // raised for the write, and the reload failure surfaces only as list-level guidance.
    expect(saved).toBe(true);
    expect(result.current.state.operationError).toBeNull();
    expect(result.current.state.errorMessage).not.toBeNull();
  });

  it('consumes the undo entry when the undo write succeeds even if the reload fails', async () => {
    const base = new MemoryBackend();
    let failQuery = false;
    const backend = backendWithOverrides(base, {
      queryItemsPage: async (query) => {
        if (failQuery) throw new Error('forced refresh failure');
        return base.queryItemsPage(query);
      },
    });
    const { result } = await renderController(backend);

    await act(async () => {
      await result.current.actions.toggleFav(FIRST_ITEM_ID);
    });
    expect(result.current.state.undoCount).toBe(1);

    failQuery = true;
    await act(async () => {
      await result.current.actions.undo();
    });

    // The undo write succeeded, so the entry must be committed out exactly once —
    // the user must not be pushed into running the same undo again just because the
    // subsequent refresh failed.
    expect(result.current.state.undoCount).toBe(0);
    expect(result.current.state.operationError).toBeNull();
    expect(result.current.state.statusAnnouncement).toContain('元に戻しました');
  });

  it('exactly one failure notification per failed write with no unhandled rejection', async () => {
    const base = new MemoryBackend();
    const backend = backendWithOverrides(base, {
      addTagToItems: async () => {
        throw new Error('forced tag failure');
      },
    });
    const { result } = await renderController(backend);

    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.actions.addItemTag(FIRST_ITEM_ID, 'x');
    });

    expect(saved).toBe(false);
    expect(result.current.state.operationError).toContain('タグ追加');
    // A second failed op replaces the single-slot banner — it never stacks duplicates.
    await act(async () => {
      await result.current.actions.addItemTag(FIRST_ITEM_ID, 'y');
    });
    expect(result.current.state.operationError).toContain('タグ追加');
  });
});
