import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { hashTextDeterministic } from '../src/core/patch/patchMerge';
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

describe('useViewerController detail failure safety (REQ-LIST-06 / REQ-INGEST-05)', () => {
  it('clears stale per-item detail state when loading the newly selected item fails', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const firstItemId = 'wc-20261031-0142';
    const failingItemId = 'wc-20261030-0911';
    const backend = backendWithOverrides(base, {
      getNote: async (itemId) => {
        if (itemId === failingItemId) {
          throw new Error('forced note read failure');
        }
        return base.getNote(itemId);
      },
    });
    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(firstItemId);
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toContain('実装メモ');
    });
    expect(result.current.state.selectedItem?.id).toBe(firstItemId);
    expect(result.current.state.selectedMarkers.length).toBeGreaterThan(0);
    expect(result.current.state.selectedLinks.outgoing.length).toBeGreaterThan(0);
    expect(result.current.state.selectedOriginalHtml).toContain('SQLite FTS5');
    expect(result.current.state.detailErrorMessage).toBeNull();

    act(() => {
      result.current.actions.selectItem(failingItemId);
    });

    await waitFor(() => {
      expect(result.current.state.detailErrorMessage).toBe('forced note read failure');
    });
    expect(result.current.state.selectedItem).toBeNull();
    expect(result.current.state.selectedMarkers).toEqual([]);
    expect(result.current.state.selectedNote).toBe('');
    expect(result.current.state.selectedNoteBaseHash).toBe(hashTextDeterministic(''));
    expect(result.current.state.selectedLinks).toEqual({ outgoing: [], backlinks: [] });
    expect(result.current.state.selectedOriginalHtml).toBeNull();
    expect(result.current.state.activeBundleChildId).toBeNull();
    expect(result.current.state.externalNoteConflict).toBeNull();
  });

  it('preserves same-item detail and conflict state when refreshing the current item fails', async () => {
    window.localStorage.clear();
    const base = new MemoryBackend();
    const firstItemId = 'wc-20261031-0142';
    const bundleItemId = 'wc-20261029-1530';
    const seededMarkerId = 'mk-stale-bundle';
    let failBundleNote = false;
    const backend = backendWithOverrides(base, {
      getNote: async (itemId) => {
        if (itemId === bundleItemId && failBundleNote) {
          throw new Error('forced current-item note failure');
        }
        return base.getNote(itemId);
      },
    });
    await base.saveNote(bundleItemId, 'bundle stale note');
    await base.upsertMarker({
      id: seededMarkerId,
      itemId: bundleItemId,
      order: 10,
      color: 'yellow',
      quote: 'bundle stale quote',
      anchor: 'bundle quote',
      created: '2026-12-16',
      manual: true,
    });
    await base.addItemLink(bundleItemId, firstItemId);
    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(firstItemId);
    });
    act(() => {
      result.current.actions.selectItem(bundleItemId);
    });
    await waitFor(() => {
      expect(result.current.state.selectedNote).toBe('bundle stale note');
    });
    expect(result.current.state.selectedItem?.id).toBe(bundleItemId);
    expect(result.current.state.selectedMarkers).toHaveLength(1);
    expect(result.current.state.selectedLinks.outgoing).toHaveLength(1);
    expect(result.current.state.selectedOriginalHtml).toContain('和文組版の行間と字間の基準');
    expect(result.current.state.activeBundleChildId).not.toBeNull();

    await act(async () => {
      await base.saveNote(bundleItemId, 'externally changed bundle note');
      await result.current.actions.checkExternalNoteChange(bundleItemId, 'viewer draft', true);
    });
    expect(result.current.state.externalNoteConflict?.itemId).toBe(bundleItemId);

    failBundleNote = true;
    await act(async () => {
      await result.current.actions.updateMarkerColor(bundleItemId, seededMarkerId, 'teal');
    });

    await waitFor(() => {
      expect(result.current.state.detailErrorMessage).toBe('forced current-item note failure');
    });
    expect(result.current.state.selectedItem?.id).toBe(bundleItemId);
    expect(result.current.state.selectedMarkers).toHaveLength(1);
    expect(result.current.state.selectedNote).toBe('bundle stale note');
    expect(result.current.state.selectedNoteBaseHash).toBe(
      hashTextDeterministic('bundle stale note'),
    );
    expect(result.current.state.selectedLinks.outgoing).toHaveLength(1);
    expect(result.current.state.selectedOriginalHtml).toContain('和文組版の行間と字間の基準');
    expect(result.current.state.activeBundleChildId).not.toBeNull();
    expect(result.current.state.externalNoteConflict).toEqual({
      itemId: bundleItemId,
      externalNote: 'externally changed bundle note',
      viewerDraft: 'viewer draft',
    });
  });
});
