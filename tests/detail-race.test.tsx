import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import type { Marker } from '../src/core/types/clip';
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

const ITEM_A = 'wc-20261031-0142';
const ITEM_B = 'wc-20261030-0911';

interface PendingNoteCall {
  readonly itemId: string;
  readonly resolve: (value: string) => void;
  readonly reject: (err: Error) => void;
}

function deferredNoteBackend(base: MemoryBackend) {
  const pending: PendingNoteCall[] = [];
  const backend = backendWithOverrides(base, {
    getNote: (itemId: string) =>
      new Promise<string>((resolve, reject) => {
        pending.push({ itemId, resolve, reject });
      }),
  });
  return { backend, pending };
}

async function flushMicrotasks(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe('Slice 1E: detail request sequencing (REQ-DOC-01)', () => {
  it('discards a stale first-load response when the user navigates A -> B -> A', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { backend, pending } = deferredNoteBackend(base);
    const { result } = renderHook(() => useViewerController(backend));

    // Initial selection is A; its first detail load stays pending.
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_A)).toBe(true);
    });
    expect(result.current.state.selectedId).toBe(ITEM_A);

    // Navigate A -> B -> A before the first A load resolves.
    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_B)).toBe(true);
    });
    act(() => {
      result.current.actions.selectItem(ITEM_A);
    });
    await waitFor(() => {
      expect(pending.filter((c) => c.itemId === ITEM_A).length).toBe(2);
    });

    // The SECOND (fresh) A load resolves first.
    const aCalls = pending.filter((c) => c.itemId === ITEM_A);
    await act(async () => {
      aCalls[1]?.resolve('fresh-note-A');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toBe('fresh-note-A');
    });

    // The FIRST (stale) A load resolves late — it must NOT overwrite the fresh state.
    await act(async () => {
      aCalls[0]?.resolve('stale-note-A');
      await flushMicrotasks();
    });
    await flushMicrotasks();
    expect(result.current.state.selectedNote).toBe('fresh-note-A');
    expect(result.current.state.detailErrorMessage).toBeNull();
  });

  it('discards a late failure of the first load when the user navigates A -> B -> A', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { backend, pending } = deferredNoteBackend(base);
    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_A)).toBe(true);
    });
    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_B)).toBe(true);
    });
    act(() => {
      result.current.actions.selectItem(ITEM_A);
    });
    await waitFor(() => {
      expect(pending.filter((c) => c.itemId === ITEM_A).length).toBe(2);
    });

    const aCalls = pending.filter((c) => c.itemId === ITEM_A);
    await act(async () => {
      aCalls[1]?.resolve('fresh-note-A');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toBe('fresh-note-A');
    });

    // The stale first load FAILS late — it must not clear the fresh detail or show an error.
    await act(async () => {
      aCalls[0]?.reject(new Error('stale first-load failure'));
      await flushMicrotasks();
    });
    await flushMicrotasks();
    expect(result.current.state.detailErrorMessage).toBeNull();
    expect(result.current.state.selectedNote).toBe('fresh-note-A');
    expect(result.current.state.selectedItem?.id).toBe(ITEM_A);
  });
});

describe('Slice 1E: stale detail is cleared at selection change time (REQ-DOC-01)', () => {
  it('clears markers/note/links/html immediately when switching items, before the load resolves', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { backend, pending } = deferredNoteBackend(base);
    const rendered = renderHook(() => useViewerController(backend));
    // Finish A's initial load under the gated backend.
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_A)).toBe(true);
    });
    const initialA = pending.find((c) => c.itemId === ITEM_A);
    await act(async () => {
      initialA?.resolve('memo-of-A');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(rendered.result.current.state.selectedNote).toBe('memo-of-A');
    });
    expect(rendered.result.current.state.selectedMarkers.length).toBeGreaterThan(0);
    expect(rendered.result.current.state.selectedLinks.outgoing.length).toBeGreaterThan(0);
    expect(rendered.result.current.state.selectedOriginalHtml).toBeTruthy();

    // Switch to B. BEFORE B's load resolves, the previous item's annotations must be gone.
    act(() => {
      rendered.result.current.actions.selectItem(ITEM_B);
    });
    await flushMicrotasks();
    expect(rendered.result.current.state.selectedMarkers).toEqual([]);
    expect(rendered.result.current.state.selectedNote).toBe('');
    expect(rendered.result.current.state.selectedLinks).toEqual({ outgoing: [], backlinks: [] });
    expect(rendered.result.current.state.selectedOriginalHtml).toBeNull();
    expect(rendered.result.current.state.activeBundleChildId).toBeNull();
  });

  it('does not leak another items annotations into a failed detail load', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { backend, pending } = deferredNoteBackend(base);
    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_A)).toBe(true);
    });
    const initialA = pending.find((c) => c.itemId === ITEM_A);
    await act(async () => {
      initialA?.resolve('memo-of-A');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toBe('memo-of-A');
    });

    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_B)).toBe(true);
    });
    const bCall = pending.find((c) => c.itemId === ITEM_B);
    await act(async () => {
      bCall?.reject(new Error('forced B detail failure'));
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.detailErrorMessage).toBe('forced B detail failure');
    });
    // Failure must surface the error WITHOUT resurrecting A's content.
    expect(result.current.state.selectedNote).toBe('');
    expect(result.current.state.selectedMarkers).toEqual([]);
    expect(result.current.state.selectedLinks).toEqual({ outgoing: [], backlinks: [] });
  });
});

describe('Slice 1E: retrying a failed detail load (REQ-DOC-01)', () => {
  it('reloads the detail and clears the error when the retry succeeds', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    let failB = true;
    const backend = backendWithOverrides(base, {
      getNote: async (itemId) => {
        if (itemId === ITEM_B && failB) throw new Error('forced B note failure');
        return base.getNote(itemId);
      },
    });
    const { result } = renderHook(() => useViewerController(backend));
    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(ITEM_A);
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(ITEM_A);
    });

    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(result.current.state.detailErrorMessage).toBe('forced B note failure');
    });

    failB = false;
    await act(async () => {
      await result.current.actions.retryDetail();
    });
    await waitFor(() => {
      expect(result.current.state.detailErrorMessage).toBeNull();
      expect(result.current.state.selectedItem?.id).toBe(ITEM_B);
    });
  });
});

describe('Slice 1E: drafts stay bound to their original item (REQ-KBD-03)', () => {
  it('saving a note for item A while B is selected does not touch the displayed detail of B', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { result } = renderHook(() => useViewerController(base));
    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(ITEM_A);
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toContain('実装メモ');
    });

    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(ITEM_B);
    });
    const noteOfB = result.current.state.selectedNote;
    const hashOfB = result.current.state.selectedNoteBaseHash;

    // A late save for A arrives while B is selected (e.g. the unmount flush of the editor).
    await act(async () => {
      await result.current.actions.saveNote(ITEM_A, 'late draft of A');
    });

    expect(result.current.state.selectedItem?.id).toBe(ITEM_B);
    expect(result.current.state.selectedNote).toBe(noteOfB);
    expect(result.current.state.selectedNoteBaseHash).toBe(hashOfB);
    expect(await base.getNote(ITEM_A)).toBe('late draft of A');
  });
});

describe('PR #7 final round: bundle child selection and stale reload invalidation', () => {
  it('keeps the directly clicked child page when selecting a child row of another bundle', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const { result } = renderHook(() => useViewerController(base));
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(ITEM_A);
    });

    // Directly click the SECOND child row of a bundle that is not currently selected.
    act(() => {
      result.current.actions.selectBundleChild('wc-20261029-1530', 'wc-20261029-1530-p2');
    });

    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe('wc-20261029-1530');
    });
    await flushMicrotasks();
    // The clicked child must survive the parent switch — not reset to the first child.
    expect(result.current.state.activeBundleChildId).toBe('wc-20261029-1530-p2');
  });

  it('does not invalidate the in-flight detail load when a stale reload fires for a non-selected item', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const pendingUpserts: Array<{
      resolve: (value: Marker) => void;
      marker: Marker;
    }> = [];
    const { backend, pending } = deferredNoteBackend(
      backendWithOverrides(base, {
        upsertMarker: (marker: Marker) =>
          new Promise<Marker>((resolve) => {
            pendingUpserts.push({ resolve, marker });
          }),
      }) as MemoryBackend,
    );
    const { result } = renderHook(() => useViewerController(backend));

    // A finishes its initial load (note + markers available).
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_A)).toBe(true);
    });
    const initialA = pending.find((c) => c.itemId === ITEM_A);
    await act(async () => {
      initialA?.resolve('note-A');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(ITEM_A);
    });

    // Start a marker edit on A — it pauses inside the deferred upsertMarker.
    let editPromise: Promise<boolean> | undefined;
    act(() => {
      editPromise = result.current.actions.updateMarkerNote(ITEM_A, 'mk-0912', 'edited note');
    });
    await waitFor(() => {
      expect(pendingUpserts.length).toBe(1);
    });

    // The user navigates to B before the edit completes; B's detail load is issued.
    act(() => {
      result.current.actions.selectItem(ITEM_B);
    });
    await waitFor(() => {
      expect(pending.some((c) => c.itemId === ITEM_B)).toBe(true);
    });

    // NOW the edit of A completes — its completion fires a delayed reloadSelectedDetail(A).
    await act(async () => {
      const pendingUpsert = pendingUpserts[0];
      if (pendingUpsert) pendingUpsert.resolve(pendingUpsert.marker);
      await flushMicrotasks();
      await editPromise;
    });

    // B's response must still commit — the stale reload for A must not invalidate it.
    const bCall = pending.find((c) => c.itemId === ITEM_B);
    await act(async () => {
      bCall?.resolve('note-B');
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(ITEM_B);
    });
    expect(result.current.state.selectedNote).toBe('note-B');
    expect(result.current.state.detailErrorMessage).toBeNull();
  });
});
