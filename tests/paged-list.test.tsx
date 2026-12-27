import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import {
  type ClipItem,
  DEFAULT_LIST_PAGE_SIZE,
  type ListPage,
  type ListQuery,
  type PortableSnapshot,
} from '../src/core/types/clip';
import { useViewerController } from '../src/state/useViewerController';
import { App } from '../src/ui/App';

function buildSnapshot(count: number): PortableSnapshot {
  const items: ClipItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const day = String(1 + (i % 28)).padStart(2, '0');
    const month = String(1 + (Math.floor(i / 28) % 12)).padStart(2, '0');
    const seq = String(i).padStart(4, '0');
    const id = `wc-2026${month}${day}-${seq}`;
    items.push({
      id,
      title: `Paged Article #${seq}`,
      url: `https://paged.example.dev/article/${seq}`,
      host: 'paged.example.dev',
      format: 'html',
      collection: '未分類',
      tags: [`tag-${i % 10}`],
      unread: i % 2 === 0,
      fav: false,
      saved: `2026-${month}-${day}`,
      updated: `2026-${month}-${day}`,
      size: '4 KB',
      excerpt: `Paged excerpt for article #${seq}.`,
      body: `# Paged Article #${seq}\n\nBody text for #${seq}.`,
      path: `clips/${id}/`,
      fileStem: id,
    });
  }
  return {
    schema: 1,
    exportedAt: '2026-12-20T00:00:00Z',
    collections: [{ id: 'unsorted', name: '未分類', isSystem: true, children: [] }],
    items,
    markers: [],
    notes: {},
    bundleChildren: {},
    links: [],
  };
}

function wrapBackend(base: MemoryBackend, overrides: Partial<BackendPort>): BackendPort {
  return {
    capabilities: () => base.capabilities(),
    listCollections: () => base.listCollections(),
    createCollection: (name, parentId) => base.createCollection(name, parentId),
    listKnownTags: () => base.listKnownTags(),
    getNavCounts: () => base.getNavCounts(),
    queryItemsPage: (q) => base.queryItemsPage(q),
    queryItemIds: (q) => base.queryItemIds(q),
    findItemPositionsInQuery: (q, ids) => base.findItemPositionsInQuery(q, ids),
    getItemsByIds: (ids) => base.getItemsByIds(ids),
    searchLinkCandidates: (id, text) => base.searchLinkCandidates(id, text),
    getItem: (id) => base.getItem(id),
    getOriginalHtml: (id) => base.getOriginalHtml(id),
    getMarkers: (id) => base.getMarkers(id),
    getNote: (id) => base.getNote(id),
    getItemLinks: (id) => base.getItemLinks(id),
    addItemLink: (src, dst) => base.addItemLink(src, dst),
    removeItemLink: (src, dst) => base.removeItemLink(src, dst),
    updateItemUrl: (id, url) => base.updateItemUrl(id, url),
    ingestClip: (input) => base.ingestClip(input),
    checkDuplicateClip: (url) => base.checkDuplicateClip(url),
    stageClipAsset: (data) => base.stageClipAsset(data),
    discardClipAsset: (token) => base.discardClipAsset(token),
    getBundleChildren: (id) => base.getBundleChildren(id),
    reorderBundleChildren: (id, ids) => base.reorderBundleChildren(id, ids),
    createBundle: (ids, title) => base.createBundle(ids, title),
    toggleRead: (id) => base.toggleRead(id),
    toggleFav: (id) => base.toggleFav(id),
    setItemsRead: (ids, unread) => base.setItemsRead(ids, unread),
    addTagToItems: (ids, tag) => base.addTagToItems(ids, tag),
    removeTagFromItems: (ids, tag) => base.removeTagFromItems(ids, tag),
    moveItemsToCollection: (ids, col) => base.moveItemsToCollection(ids, col),
    trashItems: (ids) => base.trashItems(ids),
    restoreItems: (ids) => base.restoreItems(ids),
    purgeItems: (ids) => base.purgeItems(ids),
    saveNote: (itemId, content) => base.saveNote(itemId, content),
    checkExternalNoteChange: (id, h) => base.checkExternalNoteChange(id, h),
    resolveNoteConflict: (id, note, res) => base.resolveNoteConflict(id, note, res),
    upsertMarker: (m) => base.upsertMarker(m),
    deleteMarker: (itemId, markerId) => base.deleteMarker(itemId, markerId),
    replaceMarkers: (itemId, ms) => base.replaceMarkers(itemId, ms),
    exportPatch: () => base.exportPatch(),
    applyPatch: (patch) => base.applyPatch(patch),
    getAppSettings: () => base.getAppSettings(),
    saveAppSettings: (s) => base.saveAppSettings(s),
    exportBackup: () => base.exportBackup(),
    clearCache: () => base.clearCache(),
    getIndexRebuildStatus: () => base.getIndexRebuildStatus(),
    startIndexRebuild: () => base.startIndexRebuild(),
    openInExternalEditor: (id, kind) => base.openInExternalEditor(id, kind),
    revealInFileManager: (id) => base.revealInFileManager(id),
    ...overrides,
  };
}

describe('REQ-LIST-05: selection across sparse pages', () => {
  async function setup(count = 120) {
    const base = new MemoryBackend(buildSnapshot(count));
    const { result } = renderHook(() => useViewerController(base));
    await waitFor(() => expect(result.current.state.totalCount).toBe(count));
    function idAt(index: number) {
      const entry = result.current.state.entriesByIndex.get(index);
      if (!entry) throw new Error(`Expected loaded row ${index}`);
      return entry.item.id;
    }
    return { result, base, idAt };
  }

  it('excludes already read items when trashing another unread item', async () => {
    const { result, base, idAt } = await setup();
    act(() => result.current.actions.setNav('unread'));
    await waitFor(() => expect(result.current.state.totalCount).toBe(60));
    const a = idAt(0);
    await act(() => result.current.actions.toggleCheckItem(a));
    await act(async () => {
      await result.current.actions.bulkToggleRead();
    });
    await waitFor(() => expect(result.current.state.totalCount).toBe(59));
    expect(result.current.state.entries.some((e) => e.item.id === a)).toBe(false);
    const b = idAt(0);
    await act(() => result.current.actions.toggleCheckItem(b));
    await act(async () => {
      await result.current.actions.trashItems(result.current.state.checkedIds);
    });
    expect((await base.getItem(b))?.trashedAt).toBeTruthy();
    expect((await base.getItem(a))?.trashedAt).toBeFalsy();
  });
  it('evaluates a broad free-text query once for select-all and once for revalidation', async () => {
    const { result, base } = await setup(601);
    act(() => result.current.actions.commitSearch('Body text'));
    await waitFor(() => expect(result.current.state.entries[0]?.matchReason).toBeTruthy());
    const query = vi.spyOn(base, 'queryItemIds');
    const positions = vi.spyOn(base, 'findItemPositionsInQuery');
    await act(() => result.current.actions.selectAllChecked());
    expect(result.current.state.checkedIds).toHaveLength(601);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockClear();
    await act(() => result.current.actions.bulkAddTag('bulk'));
    expect(result.current.state.checkedIds).toHaveLength(601);
    expect(query.mock.calls.length + positions.mock.calls.length).toBe(1);
  });
  it('checks all results and prepares a complete purge dialog (REQ-MGMT-02)', async () => {
    const { result, base } = await setup(221);
    const ids = buildSnapshot(221).items.map((i) => i.id);
    await base.trashItems(ids);
    act(() => result.current.actions.setNav('trash'));
    await waitFor(() => expect(result.current.state.entries[0]?.item.trashedAt).toBeTruthy());
    await act(async () => {
      await result.current.actions.selectAllChecked();
    });
    expect(new Set(result.current.state.checkedIds)).toEqual(new Set(ids));
    await act(async () => {
      await result.current.actions.requestPurgeItems(result.current.state.checkedIds);
    });
    expect(result.current.state.purgeDialogItems?.map((i) => i.id)).toEqual(
      result.current.state.checkedIds,
    );
    expect(result.current.state.entriesByIndex.size).toBe(50);
  });
  it('creates bundle pages in list order after checking a later page first', async () => {
    const { result, base, idAt } = await setup();
    act(() => result.current.actions.ensureRangeLoaded(115, 119));
    await waitFor(() => expect(result.current.state.entriesByIndex.has(119)).toBe(true));
    const first = idAt(0),
      last = idAt(119);
    await act(() => result.current.actions.toggleCheckItem(last));
    act(() => result.current.actions.ensureRangeLoaded(0, 20));
    await act(() => result.current.actions.toggleCheckItem(first));
    await act(() => result.current.actions.toggleFav(first));
    expect(result.current.state.entriesByIndex.has(119)).toBe(false);
    const create = vi.spyOn(base, 'createBundle');
    await act(() => result.current.actions.bulkCreateBundle());
    expect(create).toHaveBeenCalledWith([first, last], undefined);
  });
  it('includes skipped pages in a Shift range', async () => {
    const { result, idAt } = await setup();
    await act(() => result.current.actions.toggleCheckItem(idAt(0)));
    act(() => result.current.actions.ensureRangeLoaded(115, 119));
    await waitFor(() => expect(result.current.state.entriesByIndex.has(119)).toBe(true));
    await act(async () => {
      await result.current.actions.toggleCheckItem(idAt(119), { shift: true });
    });
    expect(result.current.state.checkedIds.length).toBe(120);
    expect(result.current.state.entriesByIndex.has(55)).toBe(false);
  });
  it('does not trash the old selection during a pending select-all or accept a stale result', async () => {
    const { base, result, idAt } = await setup();
    const a = idAt(0);
    await act(() => result.current.actions.toggleCheckItem(a));
    const original = await base.queryItemIds({
      nav: 'all',
      sort: 'saved-desc',
      search: '',
      limit: 120,
    });
    let release = () => {};
    vi.spyOn(base, 'queryItemIds').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([...original]);
        }),
    );
    let pending: Promise<boolean> | undefined;
    act(() => {
      pending = result.current.actions.selectAllChecked();
    });
    await act(async () => {
      await result.current.actions.trashItems(result.current.state.checkedIds);
    });
    expect((await base.getItem(a))?.trashedAt).toBeFalsy();
    act(() => result.current.actions.setNav('unread'));
    await waitFor(() => expect(result.current.state.totalCount).toBe(60));
    await act(async () => {
      release();
      await pending;
    });
    expect(result.current.state.checkedIds).toEqual([]);
  });
  it('undo after changing filters refreshes the current query, not the original one', async () => {
    const { result, idAt } = await setup();
    await act(() => result.current.actions.toggleCheckItem(idAt(0)));
    await act(() => result.current.actions.bulkAddTag('test-bulk'));
    act(() => result.current.actions.setNav('unread'));
    await waitFor(() => expect(result.current.state.totalCount).toBe(60));
    await act(() => result.current.actions.undo());
    expect(result.current.state.totalCount).toBe(60);
    expect(result.current.state.entries.every((entry) => entry.item.unread)).toBe(true);
  });
  it('undo removes added tag from both pages after cache eviction (REQ-KBD-02)', async () => {
    const { result, base, idAt } = await setup();
    const a = idAt(0);
    act(() => result.current.actions.ensureRangeLoaded(50, 60));
    await waitFor(() => expect(result.current.state.entriesByIndex.has(55)).toBe(true));
    const b = idAt(55);
    act(() => {
      result.current.actions.toggleCheckItem(b);
      result.current.actions.ensureRangeLoaded(0, 20);
      result.current.actions.toggleCheckItem(a);
    });
    await act(async () => {
      await result.current.actions.toggleFav(a);
    });
    expect(result.current.state.entriesByIndex.has(55)).toBe(false);
    await act(async () => {
      await result.current.actions.bulkAddTag('test-bulk');
    });
    expect((await base.getItem(b))?.tags).toContain('test-bulk');
    await act(async () => {
      await result.current.actions.undo();
    });
    expect((await base.getItem(a))?.tags).not.toContain('test-bulk');
    expect((await base.getItem(b))?.tags).not.toContain('test-bulk');
  });
  it('keeps original tag spelling through a case-variant bulk add and undo', async () => {
    const { base, result, idAt } = await setup();
    const first = idAt(0);
    await act(() => result.current.actions.selectAllChecked());
    await act(() => result.current.actions.bulkAddTag('TAG-9'));
    await act(() => result.current.actions.undo());
    expect((await base.getItem(first))?.tags).toEqual(['tag-9']);
  });
  it('uses SQLite NOCASE for Desktop bulk tag additions', async () => {
    const { result, base, idAt } = await setup();
    const first = idAt(0);
    const capabilities = base.capabilities();
    vi.spyOn(base, 'capabilities').mockReturnValue({ ...capabilities, runtime: 'tauri' });
    await base.addTagToItems([first], 'École');
    await act(() => result.current.actions.toggleCheckItem(first));
    await act(() => result.current.actions.bulkAddTag('école'));
    expect((await base.getItem(first))?.tags).toEqual(['tag-9', 'École', 'école']);
  });
  it('keeps the current article open when its new body stops matching (REQ-INGEST-02)', async () => {
    const { result } = await setup();
    const item = buildSnapshot(120).items[119];
    if (!item) throw new Error('Missing fixture');
    act(() => result.current.actions.commitSearch('Body text'));
    await waitFor(() => expect(result.current.state.entries[0]?.matchReason).toBeTruthy());
    expect(result.current.state.selectedId).toBe(item.id);
    await act(async () => {
      await result.current.actions.ingestClip({
        url: item.url,
        title: item.title,
        format: 'html',
        body: 'replaced',
        duplicatePolicy: 'update',
      });
    });
    expect(result.current.state.ingestNotice?.itemId).toBe(item.id);
    expect(result.current.state.selectedId).toBe(item.id);
    expect(result.current.state.selectedItem?.body).toBe('replaced');
  });
  it('waits for the target page before selecting a filtered-out import from its notice', async () => {
    const { result } = await setup();
    act(() => {
      result.current.actions.setSort('title-asc');
      result.current.actions.setNav('unread');
    });
    await waitFor(() => expect(result.current.state.totalCount).toBe(60));
    const item = buildSnapshot(120).items[119];
    if (!item) throw new Error('Missing fixture');
    await act(async () => {
      await result.current.actions.ingestClip({
        url: item.url,
        title: item.title,
        format: 'html',
        body: 'updated',
        duplicatePolicy: 'update',
      });
    });
    expect(result.current.state.ingestNotice?.itemId).toBe(item.id);
    act(() => result.current.actions.openIngestedItem());
    expect(result.current.state.selectedId).not.toBe(item.id);
    await waitFor(() => expect(result.current.state.selectedId).toBe(item.id));
    expect(result.current.state.entriesByIndex.get(119)?.item.id).toBe(item.id);
  });
  it.each(['all', 'unread'] as const)(
    'reveals matching off-page update in %s (REQ-INGEST-02)',
    async (nav) => {
      const { result } = await setup();
      act(() => {
        result.current.actions.setSort('title-asc');
        result.current.actions.setNav(nav);
      });
      await waitFor(() =>
        expect(result.current.state.entries[0]?.item.title).toBe('Paged Article #0000'),
      );
      const item = buildSnapshot(120).items[118];
      if (!item) throw new Error('Missing fixture');
      await act(async () => {
        await result.current.actions.ingestClip({
          url: item.url,
          title: item.title,
          format: 'html',
          body: 'updated',
          duplicatePolicy: 'update',
        });
      });
      expect(result.current.state.selectedId).toBe(item.id);
      expect(result.current.state.entriesByIndex.get(nav === 'all' ? 118 : 59)?.item.id).toBe(
        item.id,
      );
      expect(result.current.state.ingestNotice).toBeNull();
    },
  );
  it('finds a link candidate from an unloaded page (REQ-INSP-05)', async () => {
    render(<App backend={new MemoryBackend(buildSnapshot(120))} />);
    fireEvent.click(await screen.findByRole('button', { name: 'リンクタブ' }));
    fireEvent.click(await screen.findByRole('button', { name: 'リンクを追加' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'リンク先を検索' }), {
      target: { value: 'Article #0000' },
    });
    expect(await screen.findByRole('option', { name: /Paged Article #0000/ })).toBeInTheDocument();
  });
  it('reloads the same visible range after sorting (REQ-LIST-01a)', async () => {
    const base = new MemoryBackend(buildSnapshot(180));
    const query = vi.spyOn(base, 'queryItemsPage');
    render(<App backend={base} />);
    await screen.findByRole('option', { name: /Paged Article #0179/ });
    const list = screen.getByRole('listbox', { name: 'アイテム一覧' });
    fireEvent.scroll(list, { target: { scrollTop: 76 * 75 } });
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ offset: 50 })),
    );
    fireEvent.click(screen.getByRole('button', { name: '並び替え' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'タイトル A→Z' }));
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({ offset: 50, sort: 'title-asc' }),
      ),
    );
    expect(await screen.findByRole('option', { name: /Paged Article #0075/ })).toBeInTheDocument();
  });
});

describe('Slice 2C: Paged list fetch, sparse virtual cache, and provisional contract (TD-07)', () => {
  it('fetches only the initial 50-item page while displaying exact totalCount (120)', async () => {
    const base = new MemoryBackend(buildSnapshot(120));
    const queries: ListQuery[] = [];
    const backend = wrapBackend(base, {
      queryItemsPage: vi.fn(async (q: ListQuery) => {
        queries.push(q);
        return base.queryItemsPage(q);
      }),
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('120');
    });

    expect(queries.length).toBeGreaterThanOrEqual(1);
    for (const q of queries) {
      expect(q.limit).toBe(DEFAULT_LIST_PAGE_SIZE);
      expect(q.offset).toBe(0);
    }
  });

  it('loads page 1 on demand across index 49 -> 50 with zero duplicates and preserves page-1 selection on mutation', async () => {
    const base = new MemoryBackend(buildSnapshot(120));
    const queries: ListQuery[] = [];
    const backend = wrapBackend(base, {
      queryItemsPage: vi.fn(async (q: ListQuery) => {
        queries.push(q);
        return base.queryItemsPage(q);
      }),
    });

    // Ground truth order for indices 49, 50, 55
    const expectedPage0 = await base.queryItemsPage({
      nav: 'all',
      search: '',
      sort: 'saved-desc',
      offset: 0,
      limit: 50,
    });
    const expectedPage1 = await base.queryItemsPage({
      nav: 'all',
      search: '',
      sort: 'saved-desc',
      offset: 50,
      limit: 50,
    });
    const item49 = expectedPage0.items[49]?.item;
    const item50 = expectedPage1.items[0]?.item;
    const item55 = expectedPage1.items[5]?.item;
    if (!item49 || !item50 || !item55) {
      throw new Error('Expected ground-truth items at indices 49, 50, and 55');
    }

    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(result.current.state.ready).toBe(true);
      expect(result.current.state.totalCount).toBe(120);
      expect(result.current.state.entriesByIndex.size).toBe(50);
    });

    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ offset: 0, limit: 50 });

    // Select the last item of page 0 (index 49), then step down across the page boundary
    act(() => {
      result.current.actions.selectItem(item49.id);
    });
    expect(result.current.state.selectedId).toBe(item49.id);

    act(() => {
      result.current.actions.selectRelative(1);
    });

    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(item50.id);
      expect(result.current.state.entriesByIndex.size).toBe(100);
    });

    expect(queries).toHaveLength(2);
    expect(queries[1]).toMatchObject({ offset: 50, limit: 50 });

    // Zero duplicate item IDs across cached pages
    const ids = [...result.current.state.entriesByIndex.values()].map((e) => e.item.id);
    expect(new Set(ids).size).toBe(100);

    // Stepping back up to index 49 uses cached page 0 without extra backend calls
    act(() => {
      result.current.actions.selectRelative(-1);
    });
    expect(result.current.state.selectedId).toBe(item49.id);
    expect(queries).toHaveLength(2);

    // Select item 55 on page 1 and toggle favorite: selection must stay on item 55 (no jump to #0)
    act(() => {
      result.current.actions.selectItem(item55.id);
    });
    await waitFor(() => {
      expect(result.current.state.selectedItem?.id).toBe(item55.id);
    });
    await act(async () => {
      await result.current.actions.toggleFav(item55.id);
    });

    await waitFor(() => {
      expect(result.current.state.selectedId).toBe(item55.id);
      expect(result.current.state.entriesByIndex.get(55)?.item.id).toBe(item55.id);
      expect(result.current.state.entriesByIndex.get(55)?.item.fav).toBe(true);
    });
  });

  it('supports sparse direct mid-library jump without fetching skipped intermediate pages', async () => {
    const base = new MemoryBackend(buildSnapshot(120));
    const queries: ListQuery[] = [];
    const backend = wrapBackend(base, {
      queryItemsPage: vi.fn(async (q: ListQuery) => {
        queries.push(q);
        return base.queryItemsPage(q);
      }),
    });

    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(result.current.state.totalCount).toBe(120);
      expect(result.current.state.entriesByIndex.size).toBe(50);
    });

    // Jump straight to tail range [100..119] (page 2), skipping page 1 completely
    act(() => {
      result.current.actions.ensureRangeLoaded(100, 119);
    });

    await waitFor(() => {
      expect(result.current.state.entriesByIndex.has(100)).toBe(true);
      expect(result.current.state.entriesByIndex.has(119)).toBe(true);
    });

    const offsets = queries.map((q) => q.offset);
    expect(offsets).toEqual([0, 100]);
    expect(result.current.state.entriesByIndex.has(50)).toBe(false);
    expect(result.current.state.entriesByIndex.size).toBe(70);
  });

  it('discards stale in-flight page responses after the active search query changes', async () => {
    const base = new MemoryBackend(buildSnapshot(120));
    let resolveStalePage1: ((page: ListPage) => void) | null = null;
    const stalePage1Data = await base.queryItemsPage({
      nav: 'all',
      search: '',
      sort: 'saved-desc',
      offset: 50,
      limit: 50,
    });

    const backend = wrapBackend(base, {
      queryItemsPage: vi.fn(async (q: ListQuery) => {
        if (q.search === '' && (q.offset ?? 0) === 50) {
          return new Promise<ListPage>((resolve) => {
            resolveStalePage1 = resolve;
          });
        }
        return base.queryItemsPage(q);
      }),
    });

    const { result } = renderHook(() => useViewerController(backend));

    await waitFor(() => {
      expect(result.current.state.totalCount).toBe(120);
      expect(result.current.state.entriesByIndex.size).toBe(50);
    });

    // Kick off page 1 for the unfiltered query (stays pending)
    act(() => {
      result.current.actions.ensureRangeLoaded(50, 60);
    });
    await waitFor(() => {
      expect(resolveStalePage1).not.toBeNull();
    });

    // Switch to a narrow search query while old page 1 is still in flight
    act(() => {
      result.current.actions.commitSearch('#0001');
    });
    await waitFor(() => {
      expect(result.current.state.totalCount).toBe(1);
      expect(result.current.state.entriesByIndex.size).toBe(1);
      expect(result.current.state.entriesByIndex.get(0)?.item.title).toContain('#0001');
    });

    // Late resolution of old query's page 1 must be completely discarded
    await act(async () => {
      resolveStalePage1?.(stalePage1Data);
      await Promise.resolve();
    });

    expect(result.current.state.totalCount).toBe(1);
    expect(result.current.state.entriesByIndex.size).toBe(1);
    expect(result.current.state.entriesByIndex.has(50)).toBe(false);
    expect(result.current.state.entriesByIndex.get(0)?.item.title).toContain('#0001');
  });

  it('renders provisional badge when backend reports completeness=provisional and avoids definitive empty text', async () => {
    const base = new MemoryBackend(buildSnapshot(5));
    const provisionalNonEmpty = wrapBackend(base, {
      queryItemsPage: async (q) => {
        const page = await base.queryItemsPage(q);
        return {
          ...page,
          completeness: 'provisional',
          provisionalReason: 'body-index-pending',
        };
      },
    });

    const { unmount } = render(<App backend={provisionalNonEmpty} />);
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('5');
      expect(screen.getByText('暫定')).toBeInTheDocument();
    });
    unmount();

    const provisionalEmpty = wrapBackend(base, {
      queryItemsPage: async (q) => ({
        items: [],
        totalCount: 0,
        offset: q.offset ?? 0,
        limit: q.limit ?? DEFAULT_LIST_PAGE_SIZE,
        hasMore: false,
        completeness: 'provisional',
        provisionalReason: 'index-rebuilding',
      }),
    });

    render(<App backend={provisionalEmpty} />);
    await waitFor(() => {
      expect(screen.getByText('暫定')).toBeInTheDocument();
      expect(
        screen.getByText('検索索引を再構築しているため暫定結果を表示しています'),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('該当なし')).not.toBeInTheDocument();
  });
});
