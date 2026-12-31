/**
 * PR20 review hardening (Fix 4): backend-switch session reset, switch-race exclusion,
 * and unmount disposal. Red-first coverage for the independent review findings —
 * connecting or disconnecting a workspace folder must leave zero residue of the previous
 * backend's session (filters, detail, bundle expansion, index-rebuild status), in-flight
 * switches that lose the race must be disposed without touching state, and unmounting
 * must dispose a connected FsWorkspaceBackend.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { useViewerController } from '../src/state/useViewerController';
import { createVirtualFsRoot, type VirtualFsDir } from './helpers/virtualFs';

function workspaceTree(): VirtualFsDir {
  const catalog = [
    JSON.stringify({
      schema: 1,
      id: 'wc-sw00001',
      title: 'スイッチテスト記事',
      url: 'https://sw.example/a',
      host: 'sw.example',
      format: 'html',
      path: 'clips/2026/10/31/wc-sw00001-sw/',
      file_stem: 'sw',
      saved_at: '2026-10-31T00:00:00Z',
      updated_at: '2026-10-31T00:00:00Z',
      size_bytes: 10,
      excerpt: 'x',
    }),
  ].join('\n');
  return {
    'catalog.jsonl': catalog,
    clips: {
      '2026': {
        '10': {
          '31': {
            'wc-sw00001-sw': {
              'article.md': '## スイッチ\n\n本文。',
            },
          },
        },
      },
    },
  };
}

function stubPicker(root: unknown): void {
  vi.stubGlobal('showDirectoryPicker', undefined);
  Object.defineProperty(window, 'showDirectoryPicker', {
    configurable: true,
    writable: true,
    value: () => Promise.resolve(root),
  });
}

describe('backend-switch session reset (Fix 4)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('connecting a folder resets detail, filters, bundle expansion and list session state', async () => {
    const memory = new MemoryBackend();
    const { result } = renderHook(() => useViewerController(memory));
    await waitFor(() => {
      expect(result.current.state.totalCount).toBeGreaterThan(0);
    });

    // Build up dirty session state: selection + detail, tag filter, bundle expansion.
    const firstId = result.current.state.entries[0]?.item.id;
    expect(firstId).toBeDefined();
    act(() => {
      result.current.actions.selectItem(firstId ?? '');
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(firstId);
    });
    const tag = result.current.state.knownTags[0];
    if (tag) {
      act(() => {
        result.current.actions.toggleTagFilter(tag);
      });
    }
    expect(result.current.state.filterTags.length).toBeGreaterThan(0);
    const bundleEntry = result.current.state.entries.find((e) => e.item.format === 'bundle');
    if (bundleEntry) {
      await act(async () => {
        await result.current.actions.toggleBundleExpand(bundleEntry.item.id);
      });
    }

    // Connect the workspace folder.
    stubPicker(createVirtualFsRoot(workspaceTree(), 'スイッチWS'));
    await act(async () => {
      await result.current.actions.openLocalFolder();
    });
    await waitFor(() => {
      expect(result.current.state.workspaceFolderName).toBe('スイッチWS');
    });

    // Zero residue from the portable session. (Auto-selecting the NEW corpus's first
    // entry is correct startup behavior — the residue check is about the OLD session.)
    if (result.current.state.selectedId !== null) {
      expect(result.current.state.selectedId).toBe('wc-sw00001');
    }
    if (result.current.state.selectedItem !== null) {
      expect(result.current.state.selectedItem.id).toBe('wc-sw00001');
    }
    expect(result.current.state.selectedOriginalHtml).not.toBe('portable-html');
    expect(result.current.state.externalNoteConflict).toBeNull();
    expect(result.current.state.focusedMarkerId).toBeNull();
    expect(result.current.state.filterTags).toEqual([]);
    expect(result.current.state.filterFormats).toEqual([]);
    expect(result.current.state.filterColors).toEqual([]);
    expect(result.current.state.expandedBundleIds).toEqual([]);
    expect(result.current.state.activeBundleChildId).toBeNull();
    expect(result.current.state.bundleChildrenById).toEqual({});
    expect(result.current.state.checkedIds).toEqual([]);
    expect(result.current.state.indexRebuildStatus).not.toBeNull(); // fs reports ready/progress
    expect(result.current.state.committedSearch).toBe('');
    expect(result.current.state.undoCount).toBe(0);
  });

  it('closeLocalFolder restores a clean portable session with no workspace residue', async () => {
    const memory = new MemoryBackend();
    const { result } = renderHook(() => useViewerController(memory));
    await waitFor(() => {
      expect(result.current.state.totalCount).toBeGreaterThan(0);
    });
    stubPicker(createVirtualFsRoot(workspaceTree(), 'スイッチWS'));
    await act(async () => {
      await result.current.actions.openLocalFolder();
    });
    await waitFor(() => {
      expect(result.current.state.workspaceFolderName).toBe('スイッチWS');
    });

    // Dirty the workspace session.
    await waitFor(() => {
      expect(result.current.state.entries.length).toBeGreaterThan(0);
    });
    const wsFirst = result.current.state.entries[0]?.item.id;
    act(() => {
      result.current.actions.selectItem(wsFirst ?? '');
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(wsFirst);
    });

    await act(async () => {
      await result.current.actions.closeLocalFolder();
    });
    await waitFor(() => {
      expect(result.current.state.workspaceFolderName).toBeNull();
    });
    // The restored portable session may auto-select its own first entry — but nothing
    // from the workspace session may survive: the workspace item id must be gone.
    expect(result.current.state.selectedId).not.toBe('wc-sw00001');
    expect(result.current.state.expandedBundleIds).toEqual([]);
    expect(result.current.state.filterTags).toEqual([]);
    expect(result.current.state.capabilities?.runtime).toBe('singlehtml-memory');
  });

  it('disposes the loser of an open/close race without applying its state', async () => {
    const memory = new MemoryBackend();
    const { result } = renderHook(() => useViewerController(memory));
    await waitFor(() => {
      expect(result.current.state.totalCount).toBeGreaterThan(0);
    });
    const disposeSpy = vi.spyOn(FsWorkspaceBackend.prototype, 'dispose');

    // The picker promise stays pending so close can overtake the open.
    let resolvePicker: (root: unknown) => void = () => undefined;
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      writable: true,
      value: () =>
        new Promise((resolve) => {
          resolvePicker = resolve;
        }),
    });

    let openPromise: Promise<boolean> = Promise.resolve(false);
    act(() => {
      openPromise = result.current.actions.openLocalFolder();
    });
    // Close before the picker resolves — the eventual backend is a loser.
    await act(async () => {
      await result.current.actions.closeLocalFolder();
    });
    const root = createVirtualFsRoot(workspaceTree(), 'レースWS');
    await act(async () => {
      resolvePicker(root);
      await openPromise;
    });

    expect(result.current.state.workspaceFolderName).toBeNull();
    expect(disposeSpy).toHaveBeenCalled();
  });

  it('disposes a connected workspace backend on unmount', async () => {
    const memory = new MemoryBackend();
    const { result, unmount } = renderHook(() => useViewerController(memory));
    await waitFor(() => {
      expect(result.current.state.totalCount).toBeGreaterThan(0);
    });
    stubPicker(createVirtualFsRoot(workspaceTree(), 'アンマウントWS'));
    await act(async () => {
      await result.current.actions.openLocalFolder();
    });
    await waitFor(() => {
      expect(result.current.state.workspaceFolderName).toBe('アンマウントWS');
    });
    const disposeSpy = vi.spyOn(FsWorkspaceBackend.prototype, 'dispose');
    disposeSpy.mockClear();
    unmount();
    expect(disposeSpy).toHaveBeenCalled();
  });
});
