import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import { normalizeSearchText, sortClipItems } from '../src/core/query/search';
import type { ClipItem } from '../src/core/types/clip';
import { App } from '../src/ui/App';

function spyBackend(base: MemoryBackend) {
  const listCollections = vi.fn(() => base.listCollections());
  const listKnownTags = vi.fn(() => base.listKnownTags());
  const getNavCounts = vi.fn(() => base.getNavCounts());
  const queryItemsPage = vi.fn((q: Parameters<BackendPort['queryItemsPage']>[0]) =>
    base.queryItemsPage(q),
  );

  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'listCollections') return listCollections;
      if (prop === 'listKnownTags') return listKnownTags;
      if (prop === 'getNavCounts') return getNavCounts;
      if (prop === 'queryItemsPage') return queryItemsPage;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BackendPort;

  return { proxy, listCollections, listKnownTags, getNavCounts, queryItemsPage };
}

describe('Slice 2E (TD-07 / TD-11 / REQ-NFR-01): 30k query path & cache contracts', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
  });

  it('skips redundant listCollections/listKnownTags/getNavCounts calls on read-only search, nav, filter, and sort changes while refreshing on mutations', async () => {
    const base = new MemoryBackend();
    const { proxy, listCollections, listKnownTags, getNavCounts, queryItemsPage } =
      spyBackend(base);

    render(<App backend={proxy} />);

    // Initial boot loads metadata + page 0 exactly once.
    await waitFor(() => {
      expect(getNavCounts).toHaveBeenCalledTimes(1);
      expect(listCollections).toHaveBeenCalledTimes(1);
      expect(listKnownTags).toHaveBeenCalledTimes(1);
      expect(queryItemsPage).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByRole('status', { name: '件数' })).toHaveTextContent('6');

    // 1. Free-text search change -> calls ONLY queryItemsPage (zero metadata re-scans).
    const searchBox = screen.getByRole('searchbox', { name: '検索' });
    fireEvent.change(searchBox, { target: { value: 'trigram' } });
    fireEvent.keyDown(searchBox, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('1');
    });
    expect(getNavCounts).toHaveBeenCalledTimes(1);
    expect(listCollections).toHaveBeenCalledTimes(1);
    expect(listKnownTags).toHaveBeenCalledTimes(1);

    // 2. Clear search + switch nav (`未読`) + change sort -> still zero extra metadata scans.
    fireEvent.change(searchBox, { target: { value: '' } });
    fireEvent.keyDown(searchBox, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });
    fireEvent.click(screen.getByRole('button', { name: /未読/ }));
    await waitFor(() => {
      expect(queryItemsPage.mock.calls.length).toBeGreaterThanOrEqual(4);
    });
    fireEvent.click(screen.getByRole('button', { name: '並び替え' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'タイトル A→Z' }));
    await waitFor(() => {
      expect(queryItemsPage.mock.calls.length).toBeGreaterThanOrEqual(5);
    });
    expect(getNavCounts).toHaveBeenCalledTimes(1);
    expect(listCollections).toHaveBeenCalledTimes(1);
    expect(listKnownTags).toHaveBeenCalledTimes(1);

    // 3. Mutation (favorite toggle) MUST still refresh metadata/nav counts!
    const favButton = screen.getByRole('button', { name: 'お気に入り' });
    fireEvent.click(favButton);
    await waitFor(() => {
      expect(getNavCounts).toHaveBeenCalledTimes(2);
      expect(listCollections).toHaveBeenCalledTimes(2);
      expect(listKnownTags).toHaveBeenCalledTimes(2);
    });
  });

  it('invalidates MemoryBackend query and normalized search caches cleanly across every mutation type', async () => {
    const base = new MemoryBackend();
    const baseQuery = { nav: 'all' as const, search: '', sort: 'saved-desc' as const };

    // Warm query cache and search-field cache
    const page0 = await base.queryItemsPage({ ...baseQuery, offset: 0, limit: 2 });
    const page1 = await base.queryItemsPage({ ...baseQuery, offset: 2, limit: 2 });
    expect(page0.totalCount).toBe(6);
    expect(page1.items.length).toBe(2);
    const targetId = page0.items[0]?.item.id;
    expect(targetId).toBeDefined();
    if (!targetId) return;

    // Warm searchFieldsCache for all items
    const beforeNote = await base.queryItemsPage({
      ...baseQuery,
      search: 'slice2e_unique_note_token',
      offset: 0,
      limit: 50,
    });
    expect(beforeNote.totalCount).toBe(0);

    // Save note -> must invalidate searchFieldsCache + queryCache
    await base.saveNote(targetId, 'slice2e_unique_note_token 内容');
    const afterNote = await base.queryItemsPage({
      ...baseQuery,
      search: 'slice2e_unique_note_token',
      offset: 0,
      limit: 50,
    });
    expect(afterNote.totalCount).toBe(1);
    expect(afterNote.items[0]?.item.id).toBe(targetId);

    // Add & remove tag -> must invalidate caches
    await base.addTagToItems([targetId], 'slice2e-tag');
    const afterTag = await base.queryItemsPage({
      ...baseQuery,
      search: 'tag:slice2e-tag',
      offset: 0,
      limit: 50,
    });
    expect(afterTag.totalCount).toBe(1);
    await base.removeTagFromItems([targetId], 'slice2e-tag');
    const afterUntag = await base.queryItemsPage({
      ...baseQuery,
      search: 'tag:slice2e-tag',
      offset: 0,
      limit: 50,
    });
    expect(afterUntag.totalCount).toBe(0);

    // Update URL -> must invalidate searchFieldsCache for host/URL
    await base.updateItemUrl(targetId, 'https://slice2e-host.example.test/updated');
    const afterUrl = await base.queryItemsPage({
      ...baseQuery,
      search: 'slice2e-host.example.test',
      offset: 0,
      limit: 50,
    });
    expect(afterUrl.totalCount).toBe(1);

    // Trash -> restore -> purge
    await base.trashItems([targetId]);
    expect((await base.queryItemsPage({ ...baseQuery, offset: 0, limit: 50 })).totalCount).toBe(5);
    await base.restoreItems([targetId]);
    expect((await base.queryItemsPage({ ...baseQuery, offset: 0, limit: 50 })).totalCount).toBe(6);

    // Ingest new clip
    const created = await base.ingestClip({
      title: 'Slice 2E New Clip',
      url: 'https://slice2e-new.example.test/doc',
      format: 'html',
      body: 'slice2e_fresh_body_token',
      duplicatePolicy: 'create_new',
    });
    expect(
      (
        await base.queryItemsPage({
          ...baseQuery,
          search: 'slice2e_fresh_body_token',
          offset: 0,
          limit: 50,
        })
      ).totalCount,
    ).toBe(1);
    await base.purgeItems([created.item.id]);
    expect(
      (
        await base.queryItemsPage({
          ...baseQuery,
          search: 'slice2e_fresh_body_token',
          offset: 0,
          limit: 50,
        })
      ).totalCount,
    ).toBe(0);
  });

  it('preserves exact NFKC+lowercase parity on ASCII fast path and natural Japanese title sort order', () => {
    const samples = [
      'SQLite FTS5 trigram',
      'https://EXAMPLE.DEV/Path_123?q=ABC',
      'ＦＴＳ５ 全角テキスト',
      'ｶﾀｶﾅ 半角カナ',
      'BÜCHER.de',
      'abς abσ abſ',
    ];
    for (const s of samples) {
      expect(normalizeSearchText(s)).toBe(s.normalize('NFKC').toLowerCase());
    }

    const mk = (id: string, title: string): { item: ClipItem } => ({
      item: {
        id,
        title,
        host: 'example.test',
        url: `https://example.test/${id}`,
        format: 'html',
        saved: '2026-10-01',
        updated: '2026-10-01',
        collection: '未分類',
        tags: [],
        unread: false,
        fav: false,
        path: '',
        excerpt: '',
        size: '1 KB',
        body: '',
      },
    });
    const sorted = sortClipItems(
      [mk('a', '記事 10'), mk('b', '記事 2'), mk('c', '記事 1')],
      'title-asc',
    );
    expect(sorted.map((x) => x.item.title)).toEqual(['記事 1', '記事 2', '記事 10']);
  });
});
